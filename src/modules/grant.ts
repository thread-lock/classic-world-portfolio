import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { withTx, type Pool, type Tx } from '../db.ts';
import { AppError, badRequest } from '../errors.ts';
import { isEquip, ITEMS } from '../gamedata.ts';
import { addExp } from './exp.ts';
import { updateLevelRanking, type LevelRow } from './ranking.ts';
import { addItem, lockExistingCharacters, MAX_ITEM_QUANTITY, MAX_MESO } from './wallet.ts';

export interface Grant {
  characterId: number;
  meso?: number;
  /** 얻은 경험치. 지금 값이 아니라 늘어난 양이다. */
  exp?: number;
  itemCode?: number;
  quantity?: number;
  /** 월드에서 쓴 개수(포션). 가진 것보다 많으면 있는 만큼만 뺀다. */
  used?: number;
}

/**
 * 한 묶음에 담을 수 있는 최대 건수와, 한 건으로 줄 수 있는 최대치. 조작된 보고에 대한 상한선.
 * 월드 서버는 합친 양이 이 값을 넘지 않게 나눠 보낸다(world/logic/grant_batcher.lua 의 같은 상수, 테스트가 비교한다).
 */
export const MAX_BATCH = 200;
export const MAX_MESO_PER_GRANT = 10_000_000;
export const MAX_QUANTITY_PER_GRANT = 10_000;
export const MAX_EXP_PER_GRANT = 10_000_000;
/** 한 묶음으로 레벨이 이보다 많이 오르면 저장하되 의심 목록(suspicious)에 넣는다. */
const SUSPICIOUS_LEVEL_JUMP = 5;
const MAX_ITEM_CODE = 2_147_483_647; // item_code 는 INT

/** 묶음의 번호. 시작값(bootId)은 월드 서버가 시작할 때 백엔드에서 받고, 순번(seq)은 1부터 하나씩 커진다. */
export interface BatchRef {
  instanceId: string;
  bootId: number;
  seq: number;
}

export interface GrantResult {
  applied: number;
  /** 없는 캐릭터. 이 캐릭터의 보상은 반영되지 않았다. */
  skipped: number[];
  /** 메소가 상한에 닿아 메소를 받지 못한 캐릭터. 아이템은 반영되었다. */
  mesoCapped: number[];
  /** 아이템 수량이 상한에 닿아 그 아이템을 받지 못한 캐릭터. 나머지는 반영되었다. */
  itemCapped: { characterId: number; itemCode: number }[];
  /** 반영한 뒤의 레벨과 경험치. 월드 서버가 화면의 값을 저장된 값에 맞추는 데 쓴다. */
  progress: { characterId: number; level: number; exp: number }[];
  /** 저장했지만 레벨이 한 번에 많이 오른 캐릭터. 운영자가 확인할 대상이다. */
  suspicious: number[];
}

/**
 * 같은 묶음은 한 번만 실행한다. 월드 서버의 시작 기록에 마지막으로 반영한 순번을 적어 두고, 더 큰 순번만 받는다.
 *
 * 거래소처럼 요청마다 멱등 키를 남기면 몇 초마다 한 줄씩 영원히 쌓인다. 묶음은 보내는 쪽이 하나이고
 * 앞 묶음의 답을 받아야 다음을 보내므로, 순번 하나면 충분하고 아무리 늦게 온 재전송도 걸러진다.
 * 순번 기록과 지급이 한 트랜잭션이라, 지급이 실패하면 순번도 되돌아가 같은 번호로 다시 보낼 수 있다.
 */
async function once(tx: Tx, ref: BatchRef, grants: Grant[], fn: () => Promise<GrantResult>): Promise<GrantResult> {
  const res = await tx.query(
    'SELECT last_seq, last_hash, last_response FROM instance_boots WHERE id = $1 AND instance_id = $2 FOR UPDATE',
    [ref.bootId, ref.instanceId],
  );
  const boot = res.rows[0];
  // DB 를 백업으로 되돌린 경우 등. 월드 서버는 이 답을 받으면 묶음을 버리지 않고 시작값을 새로 받아 다시 보낸다.
  if (!boot) throw badRequest('UNKNOWN_BOOT');
  // 내용만 비교한다. 월드 서버가 묶음을 임시 저장했다가 다시 읽어 보내면 항목 안의 이름 순서나
  // 비어 있는 값의 표기(0, 없음)가 처음 보낸 것과 달라질 수 있다.
  const hash = createHash('sha256')
    .update(JSON.stringify(grants.map((g) => [g.characterId, g.meso ?? 0, g.exp ?? 0, g.itemCode ?? null, g.itemCode === undefined ? 0 : g.quantity ?? 0, ...(g.used ? [g.used] : [])])))
    .digest('hex');
  if (ref.seq === boot.last_seq) {
    if (hash !== boot.last_hash) throw badRequest('BATCH_CHANGED');
    return boot.last_response as GrantResult;
  }
  // 이미 다음 묶음까지 반영했다. 뒤늦게 도착한 재전송이라 이 답을 기다리는 곳은 없다.
  if (ref.seq < boot.last_seq) return { applied: 0, skipped: [], mesoCapped: [], itemCapped: [], progress: [], suspicious: [] };
  const result = await fn();
  await tx.query('UPDATE instance_boots SET last_seq = $2, last_hash = $3, last_response = $4 WHERE id = $1', [ref.bootId, ref.seq, hash, JSON.stringify(result)]);
  return result;
}

/**
 * 사냥 보상(메소, 아이템, 경험치) 일괄 반영.
 *
 * MSW 월드 서버는 외부 HTTP 요청이 인스턴스당 분당 120회로 제한된다.
 * 몬스터를 잡을 때마다 요청을 보내면 금방 한도를 넘기 때문에, 월드 서버가 몇 초 동안 모은 보상을 한 번에 보낸다.
 *
 * - 경험치도 '지금 값'이 아니라 '늘어난 양'으로 받는다. 채널을 옮기는 동안 두 채널의 보고가 겹치거나
 *   순서가 바뀌어도 모두 더해지므로 어느 쪽도 사라지지 않는다.
 * - 묶음 전체가 한 트랜잭션이다.
 * - 묶음마다 번호(시작값과 순번)가 있어, 응답을 못 받아 다시 보내도 두 번 지급되지 않는다(once).
 * - 같은 캐릭터가 여러 번 나오면 합쳐서 한 번만 갱신한다.
 * - 없는 캐릭터의 보상은 건너뛰고 skipped 로 알려 준다. 묶음 전체를 거절하면 월드 서버가 같은 묶음을
 *   끝없이 다시 보내고, 그 뒤에 쌓인 다른 유저의 보상까지 전부 막히기 때문이다.
 * - 메소나 아이템이 상한에 닿은 캐릭터는 그것만 건너뛰고 mesoCapped, itemCapped 로 알려 준다. 같은 이유로 묶음을 실패시키지 않는다.
 * - 형식이 잘못된 묶음(음수, 상한 초과, 크기 초과)은 400 으로 거절한다. 다시 보내도 결과가 같으므로
 *   월드 서버는 이 묶음을 버려야 한다.
 */
export async function applyGrantBatch(pool: Pool, redis: Redis, ref: BatchRef, grants: Grant[]): Promise<GrantResult> {
  if (ref.seq <= 0) throw badRequest('INVALID_SEQ');
  if (grants.length === 0 || grants.length > MAX_BATCH) throw badRequest('INVALID_BATCH_SIZE');
  const meso = new Map<number, number>();
  const exp = new Map<number, number>();
  const items = new Map<string, number>();
  const uses = new Map<string, number>();
  for (const g of grants) {
    const m = g.meso ?? 0;
    const q = g.quantity ?? 0;
    const e = g.exp ?? 0;
    if (m < 0 || m > MAX_MESO_PER_GRANT || q < 0 || q > MAX_QUANTITY_PER_GRANT) throw badRequest('INVALID_GRANT');
    if (e < 0 || e > MAX_EXP_PER_GRANT) throw badRequest('INVALID_GRANT');
    if (g.itemCode !== undefined && (g.itemCode < 0 || g.itemCode > MAX_ITEM_CODE)) throw badRequest('INVALID_GRANT');
    const u = g.used ?? 0;
    if (u < 0 || u > MAX_QUANTITY_PER_GRANT || (u > 0 && g.itemCode === undefined)) throw badRequest('INVALID_GRANT');
    if (u > 0) uses.set(`${g.characterId}:${g.itemCode}`, (uses.get(`${g.characterId}:${g.itemCode}`) ?? 0) + u);
    if (e > 0) exp.set(g.characterId, (exp.get(g.characterId) ?? 0) + e);
    if (m > 0) meso.set(g.characterId, (meso.get(g.characterId) ?? 0) + m);
    if (g.itemCode !== undefined && q > 0) {
      const k = `${g.characterId}:${g.itemCode}`;
      items.set(k, (items.get(k) ?? 0) + q);
    }
  }
  let ranked: LevelRow[] = [];
  const result = await withTx(pool, (tx) => once(tx, ref, grants, async () => {
    const existing = await lockExistingCharacters(tx, grants.map((g) => g.characterId));
    const mesoCapped: number[] = [];
    const itemCapped: GrantResult['itemCapped'] = [];
    // 캐릭터마다 쿼리를 따로 보내지 않고 종류별로 한 번에 처리한다. 200건 묶음에서 왕복이 수백 번에서 다섯 번 안팎으로 줄고,
    // 그만큼 캐릭터 행을 잠그고 있는 시간도 짧아진다.
    const paid = new Map<number, number>(); // 실제로 지급하는 메소
    for (const [characterId, amount] of meso) {
      const c = existing.get(characterId); // 행을 잠근 뒤 읽은 값이라 아래 판정이 뒤집히지 않는다
      if (c === undefined) continue;
      if (c.meso + amount > MAX_MESO) mesoCapped.push(characterId);
      else paid.set(characterId, amount);
    }
    ranked = []; // 교착으로 다시 실행될 때를 위해
    const suspicious: number[] = [];
    for (const [id, amount] of exp) {
      const c = existing.get(id);
      if (c === undefined) continue;
      const next = addExp(c.level, c.exp, amount);
      if (next.level > c.level + SUSPICIOUS_LEVEL_JUMP) suspicious.push(id);
      c.level = next.level;
      c.exp = next.exp;
      ranked.push({ id, region: c.region, level: next.level, exp: next.exp });
    }
    // 메소, 레벨, 경험치는 같은 행이므로 한 번에 바꾼다. 번호 순으로 정렬해 잠금 순서와 맞춘다.
    const changed = [...new Set([...paid.keys(), ...ranked.map((r) => r.id)])].sort((x, y) => x - y).map((id) => existing.get(id)!);
    if (changed.length > 0) {
      await tx.query(
        `UPDATE characters c SET meso = c.meso + v.meso, level = v.level, exp = v.exp
         FROM unnest($1::bigint[], $2::bigint[], $3::int[], $4::bigint[]) AS v(id, meso, level, exp) WHERE c.id = v.id`,
        [changed.map((c) => c.id), changed.map((c) => paid.get(c.id) ?? 0), changed.map((c) => c.level), changed.map((c) => c.exp)],
      );
    }
    if (paid.size > 0) {
      await tx.query(
        `INSERT INTO ledger (character_id, delta_meso, reason)
         SELECT v.id, v.meso, 'grant' FROM unnest($1::bigint[], $2::bigint[]) AS v(id, meso)`,
        [[...paid.keys()], [...paid.values()]],
      );
    }
    const rowsOf = (m: Map<string, number>) => [...m].map(([k, qty]) => {
      const [characterId, itemCode] = k.split(':').map(Number) as [number, number];
      return { characterId, itemCode, qty };
    }).filter((w) => existing.has(w.characterId)).sort((x, y) => x.characterId - y.characterId || x.itemCode - y.itemCode);
    const gained = rowsOf(items);
    // 장비는 한 개가 한 행이다. 드물게 나오므로 하나씩 넣는다. 가방이 찼거나 모르는 장비면 그것만 건너뛴다.
    for (const w of gained.filter((x) => isEquip(x.itemCode))) {
      try {
        await addItem(tx, w.characterId, w.itemCode, w.qty, 'grant', null);
      } catch (err) {
        if (!(err instanceof AppError)) throw err; // 개수 제한과 종류는 INSERT 전에 검사하므로 트랜잭션은 멀쩡하다
        itemCapped.push({ characterId: w.characterId, itemCode: w.itemCode });
      }
    }
    const wanted = gained.filter((w) => !isEquip(w.itemCode));
    if (wanted.length > 0) {
      // 상한을 넘는 행은 바뀌지 않고 결과에도 나오지 않는다. 그 아이템만 건너뛴다.
      const saved = await tx.query(
        `INSERT INTO inventory_items (character_id, item_code, quantity)
         SELECT v.id, v.code, v.qty FROM unnest($1::bigint[], $2::int[], $3::int[]) AS v(id, code, qty) ORDER BY v.id, v.code
         ON CONFLICT (character_id, item_code) DO UPDATE SET quantity = inventory_items.quantity + EXCLUDED.quantity
           WHERE inventory_items.quantity::bigint + EXCLUDED.quantity <= $4
         RETURNING character_id, item_code`,
        [wanted.map((w) => w.characterId), wanted.map((w) => w.itemCode), wanted.map((w) => w.qty), MAX_ITEM_QUANTITY],
      );
      const done = new Set(saved.rows.map((r) => `${r.character_id}:${r.item_code}`));
      const given = wanted.filter((w) => done.has(`${w.characterId}:${w.itemCode}`));
      for (const w of wanted) if (!done.has(`${w.characterId}:${w.itemCode}`)) itemCapped.push({ characterId: w.characterId, itemCode: w.itemCode });
      if (given.length > 0) {
        await tx.query(
          `INSERT INTO ledger (character_id, item_code, delta_qty, reason)
           SELECT v.id, v.code, v.qty, 'grant' FROM unnest($1::bigint[], $2::int[], $3::int[]) AS v(id, code, qty)`,
          [given.map((w) => w.characterId), given.map((w) => w.itemCode), given.map((w) => w.qty)],
        );
      }
    }
    // 쓴 것은 얻은 것을 넣은 뒤에 뺀다. 같은 묶음에서 주워 바로 쓴 포션도 맞게 빠진다.
    // 월드에서 쓴 뒤 저장되기 전에 거래소에 올렸다면 모자랄 수 있다. 이미 일어난 일이라 되돌릴 수 없으므로 있는 만큼만 뺀다.
    const used = rowsOf(uses);
    if (used.length > 0) {
      const keys = [used.map((w) => w.characterId), used.map((w) => w.itemCode)];
      await tx.query(
        `WITH v AS (SELECT * FROM unnest($1::bigint[], $2::int[], $3::int[]) AS v(id, code, qty)),
              old AS (SELECT i.character_id, i.item_code, LEAST(i.quantity, v.qty) AS taken FROM inventory_items i JOIN v ON i.character_id = v.id AND i.item_code = v.code),
              cut AS (UPDATE inventory_items i SET quantity = i.quantity - old.taken FROM old WHERE i.character_id = old.character_id AND i.item_code = old.item_code)
         INSERT INTO ledger (character_id, item_code, delta_qty, reason) SELECT character_id, item_code, -taken, 'use' FROM old WHERE taken > 0`,
        [...keys, used.map((w) => w.qty)],
      );
      await tx.query('DELETE FROM inventory_items i USING unnest($1::bigint[], $2::int[]) AS v(id, code) WHERE i.character_id = v.id AND i.item_code = v.code AND i.quantity = 0', keys);
    }
    const progress = [...existing.values()].map((c) => ({ characterId: c.id, level: c.level, exp: c.exp }));
    const skipped = [...new Set(grants.map((g) => g.characterId))].filter((id) => !existing.has(id));
    return { applied: grants.filter((g) => existing.has(g.characterId)).length, skipped, mesoCapped, itemCapped, progress, suspicious };
  }));
  // 이미 처리한 묶음이 다시 온 것이면 비어 있다.
  await updateLevelRanking(redis, ranked);
  return result;
}
