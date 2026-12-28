import { withTx, type Pool, type Tx } from '../db.ts';
import { badRequest, conflict } from '../errors.ts';
import { checkAttachment, MAX_MESO } from './wallet.ts';

export interface BossDamageEntry {
  characterId: number;
  damage: number;
}

export interface BossReport {
  region: string;
  bossId: number;
  season: string;
  /** 보낸 쪽. 채널과 시작값을 합친 값이라, 채널이 재시작하면 달라진다. */
  source: string;
  /** 보낸 쪽이 1부터 하나씩 올리는 번호. */
  seq: number;
  entries: BossDamageEntry[];
}

/** 한 보고에 담을 수 있는 최대 건수와, 한 건의 최대 데미지. 조작된 보고에 대한 상한선. */
export const MAX_BOSS_ENTRIES = 200;
export const MAX_DAMAGE_PER_ENTRY = 1_000_000_000_000;
/** 한 캐릭터의 누적 데미지 상한. 넘으면 이 값에 머문다. sql/005_boss_damage.sql 의 CHECK 와 같은 값이다. */
export const MAX_TOTAL_DAMAGE = 9_000_000_000_000_000;
const MAX_BOSS_ID = 2_147_483_647; // boss_id 는 INT

/**
 * 한 보스 · 시즌의 보고와 마감이 겹치지 않게 하는 잠금. 보고끼리는 같이 지나가고(shared), 마감은 혼자 지나간다.
 * 마감 기록이 아직 없을 때는 잠글 행이 없어서 행 잠금 대신 이름으로 잠근다. 트랜잭션이 끝나면 풀린다.
 */
async function lockSeason(tx: Tx, region: string, bossId: number, season: string, exclusive: boolean): Promise<void> {
  const fn = exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
  await tx.query(`SELECT ${fn}(hashtextextended($1, 0))`, [`boss:${region}:${bossId}:${season}`]);
}

async function isSettled(tx: Tx, region: string, bossId: number, season: string): Promise<boolean> {
  const res = await tx.query('SELECT 1 FROM boss_settlements WHERE region = $1 AND boss_id = $2 AND season = $3', [region, bossId, season]);
  return res.rowCount !== 0;
}

/**
 * 월드 보스 데미지 묶음 보고. 월드 서버가 몇 초 동안 쌓인 데미지를 캐릭터별로 합쳐 한 번에 보낸다.
 *
 * 순위에 따라 보상이 나가는 데이터이므로 PostgreSQL 에 바로 저장한다. 묶어서 받기 때문에 채널 20개가
 * 3초마다 보고해도 초당 7건 정도의 트랜잭션이고, Redis 를 거치지 않으므로 Redis 가 죽어도 전투 기록은 남는다.
 *
 * - 순번 확인과 데미지 반영이 한 트랜잭션이다. 보낸 쪽마다 마지막 순번 하나만 기억하고 더 큰 순번만 반영하므로,
 *   응답을 못 받아 다시 보낸 보고나 아무리 늦게 온 보고도 한 번만 더해진다.
 * - 같은 순번의 보고 두 개가 동시에 오면 뒤에 온 쪽이 순번 행의 잠금을 기다렸다가 "이미 받음"으로 끝난다.
 * - 캐릭터 번호 순으로 갱신한다. 여러 채널이 같은 캐릭터들을 다른 순서로 갱신하다 서로 기다리는 일을 막는다.
 * - 없는 캐릭터나 다른 지역의 캐릭터는 건너뛰고 skipped 로 알려 준다. 묶음 전체를 실패시키면 월드 서버가
 *   같은 보고를 끝없이 다시 보내고 그 뒤의 데미지가 전부 막힌다(사냥 보상과 같은 규칙).
 * - 마감된 시즌의 보고는 더하지 않고 closed 로 알려 준다. 오류로 답하면 월드 서버가 계속 다시 보낸다.
 *   마감과 동시에 온 보고는 마감 전에 전부 반영되거나 전부 closed 가 된다. 순위를 정한 뒤에 데미지가 바뀌지 않는다.
 */
export async function reportBossDamage(pool: Pool, r: BossReport): Promise<{ applied: boolean; skipped: number[]; closed?: true }> {
  if (r.bossId < 0 || r.bossId > MAX_BOSS_ID) throw badRequest('INVALID_BOSS_ID');
  if (r.seq <= 0) throw badRequest('INVALID_SEQ');
  if (r.entries.length === 0 || r.entries.length > MAX_BOSS_ENTRIES) throw badRequest('INVALID_BATCH_SIZE');
  const sum = new Map<number, number>();
  for (const e of r.entries) {
    if (e.damage <= 0 || e.damage > MAX_DAMAGE_PER_ENTRY) throw badRequest('INVALID_DAMAGE');
    sum.set(e.characterId, (sum.get(e.characterId) ?? 0) + e.damage);
  }
  const ids = [...sum.keys()].sort((a, b) => a - b);
  return withTx(pool, async (tx) => {
    await lockSeason(tx, r.region, r.bossId, r.season, false);
    if (await isSettled(tx, r.region, r.bossId, r.season)) return { applied: false, skipped: [], closed: true as const };
    // 처음 보는 쪽이면 넣고, 아니면 순번이 클 때만 바꾼다. 바뀐 행이 없으면 이미 받은 보고다.
    const fresh = await tx.query(
      `INSERT INTO boss_damage_sources (region, boss_id, season, source, last_seq) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (region, boss_id, season, source) DO UPDATE SET last_seq = EXCLUDED.last_seq
       WHERE boss_damage_sources.last_seq < EXCLUDED.last_seq RETURNING last_seq`,
      [r.region, r.bossId, r.season, r.source, r.seq],
    );
    if (fresh.rowCount === 0) return { applied: false, skipped: [] };
    const saved = await tx.query(
      `INSERT INTO boss_damage (region, boss_id, season, character_id, damage)
       SELECT $1, $2, $3, v.id, v.damage
       FROM unnest($4::bigint[], $5::bigint[]) AS v(id, damage)
       JOIN characters c ON c.id = v.id AND c.region = $1
       ORDER BY v.id
       ON CONFLICT (region, boss_id, season, character_id) DO UPDATE
         SET damage = LEAST(boss_damage.damage + EXCLUDED.damage, $6), updated_at = now()
       RETURNING character_id`,
      [r.region, r.bossId, r.season, ids, ids.map((id) => sum.get(id)!), MAX_TOTAL_DAMAGE],
    );
    const known = new Set(saved.rows.map((row) => row.character_id as number));
    return { applied: true, skipped: ids.filter((id) => !known.has(id)) };
  });
}

/** 데미지 순위. 데미지가 같으면 캐릭터 번호가 작은 쪽이 위다(읽을 때마다 순서가 바뀌지 않게). */
export async function bossRanking(pool: Pool, region: string, bossId: number, season: string, limit = 10) {
  if (bossId < 0 || bossId > MAX_BOSS_ID) throw badRequest('INVALID_BOSS_ID');
  const res = await pool.query(
    `SELECT character_id, damage FROM boss_damage WHERE region = $1 AND boss_id = $2 AND season = $3
     ORDER BY damage DESC, character_id LIMIT $4`,
    [region, bossId, season, Math.min(limit, 100)],
  );
  return res.rows.map((row, i) => ({ rank: i + 1, characterId: row.character_id as number, damage: row.damage as number }));
}

/** 화면에 보여 줄 순위. 순위에 이름(닉네임, 없으면 고정 이름)을 붙인다. */
export async function bossRankingWithNames(pool: Pool, region: string, bossId: number, season: string, limit = 10) {
  const ranks = await bossRanking(pool, region, bossId, season, limit);
  if (ranks.length === 0) return [];
  const res = await pool.query('SELECT id, COALESCE(display_name, name) AS name FROM characters WHERE id = ANY($1::bigint[])', [ranks.map((r) => r.characterId)]);
  const names = new Map(res.rows.map((r) => [r.id as number, r.name as string]));
  return ranks.map((r) => ({ ...r, name: names.get(r.characterId) }));
}

/** 순위 구간별 보상. fromRank 위부터 toRank 위까지 같은 보상을 받는다. */
export interface BossRewardTier {
  fromRank: number;
  toRank: number;
  meso?: number;
  itemCode?: number;
  quantity?: number;
}

export interface BossSettlement {
  region: string;
  bossId: number;
  season: string;
  title: string;
  tiers: BossRewardTier[];
  /** 보상 우편의 보관 기한(일). */
  keepDays?: number;
}

const MAX_TIERS = 50;
const MAX_REWARD_RANK = 1_000_000;

/**
 * 보스 전투를 마감하고 순위별 보상을 우편으로 보낸다.
 *
 * - 마감 기록, 순위 계산, 우편 발송이 한 트랜잭션이다. 우편이 절반만 나간 상태는 남지 않는다.
 * - 한 보스 · 시즌은 한 번만 마감된다. 다시 부르거나 동시에 여러 번 불러도 우편은 한 번만 나가고,
 *   두 번째부터는 처음 결과를 settled: false 와 함께 돌려준다.
 * - 마감하는 동안에는 그 시즌의 데미지 보고가 기다린다. 순위는 마감 시점의 데미지로 정해진다.
 * - 보상은 바로 지급하지 않고 우편으로 보낸다. 메소 상한에 닿은 캐릭터도 우편은 받고, 수령할 때 검사된다.
 */
export async function settleBoss(pool: Pool, s: BossSettlement): Promise<{ settled: boolean; participants: number; rewarded: number }> {
  if (s.bossId < 0 || s.bossId > MAX_BOSS_ID) throw badRequest('INVALID_BOSS_ID');
  const keepDays = s.keepDays ?? 30;
  if (keepDays < 1 || keepDays > 365) throw badRequest('INVALID_KEEP_DAYS');
  if (s.tiers.length === 0 || s.tiers.length > MAX_TIERS) throw badRequest('INVALID_TIERS');
  const tiers = [...s.tiers].sort((a, b) => a.fromRank - b.fromRank);
  let last = 0;
  for (const t of tiers) {
    const meso = t.meso ?? 0;
    const quantity = t.quantity ?? 0;
    // 구간이 겹치면 한 캐릭터가 우편을 두 통 받는다.
    if (t.fromRank <= last || t.toRank < t.fromRank || t.toRank > MAX_REWARD_RANK) throw badRequest('INVALID_TIERS');
    if (meso < 0 || meso > MAX_MESO) throw badRequest('INVALID_MESO');
    checkAttachment(t.itemCode, quantity);
    if (meso === 0 && quantity === 0) throw badRequest('EMPTY_REWARD');
    last = t.toRank;
  }
  return withTx(pool, async (tx) => {
    await lockSeason(tx, s.region, s.bossId, s.season, true);
    const first = await tx.query(
      'INSERT INTO boss_settlements (region, boss_id, season) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
      [s.region, s.bossId, s.season],
    );
    if (first.rowCount === 0) {
      const old = await tx.query('SELECT participants, rewarded FROM boss_settlements WHERE region = $1 AND boss_id = $2 AND season = $3', [s.region, s.bossId, s.season]);
      return { settled: false, participants: old.rows[0].participants as number, rewarded: old.rows[0].rewarded as number };
    }
    // 우편을 넣으면 외래 키 때문에 받는 캐릭터의 행이 잠긴다. 다른 곳과 같이 캐릭터 번호 순으로 넣어야
    // 같은 캐릭터들의 사냥 보상 저장과 서로 기다리지 않는다.
    const res = await tx.query(
      `WITH ranked AS (
         SELECT character_id, row_number() OVER (ORDER BY damage DESC, character_id) AS rank
         FROM boss_damage WHERE region = $1 AND boss_id = $2 AND season = $3
       ), sent AS (
         INSERT INTO mails (character_id, title, meso, item_code, quantity, expires_at)
         SELECT r.character_id, $4, t.meso, t.item_code, t.quantity, now() + make_interval(days => $5)
         FROM ranked r
         JOIN unnest($6::bigint[], $7::bigint[], $8::bigint[], $9::int[], $10::int[]) AS t(from_rank, to_rank, meso, item_code, quantity)
           ON r.rank BETWEEN t.from_rank AND t.to_rank
         ORDER BY r.character_id
         RETURNING 1
       )
       SELECT (SELECT count(*) FROM ranked)::int AS participants, (SELECT count(*) FROM sent)::int AS rewarded`,
      [s.region, s.bossId, s.season, s.title, keepDays,
        tiers.map((t) => t.fromRank), tiers.map((t) => t.toRank), tiers.map((t) => t.meso ?? 0),
        tiers.map((t) => t.itemCode ?? null), tiers.map((t) => t.quantity ?? 0)],
    );
    const { participants, rewarded } = res.rows[0] as { participants: number; rewarded: number };
    await tx.query('UPDATE boss_settlements SET participants = $4, rewarded = $5 WHERE region = $1 AND boss_id = $2 AND season = $3',
      [s.region, s.bossId, s.season, participants, rewarded]);
    return { settled: true, participants, rewarded };
  });
}

/**
 * 마감된 시즌의 데미지와 순번 기록을 지운다. 마감 기록은 남기므로 늦게 온 보고는 계속 closed 로 답한다.
 * 마감하지 않은 시즌은 지우지 않는다. 보상을 보내기 전에 순위가 사라지면 되돌릴 수 없다.
 */
export async function purgeBossSeason(pool: Pool, region: string, bossId: number, season: string): Promise<{ deleted: number }> {
  if (bossId < 0 || bossId > MAX_BOSS_ID) throw badRequest('INVALID_BOSS_ID');
  return withTx(pool, async (tx) => {
    await lockSeason(tx, region, bossId, season, true);
    if (!(await isSettled(tx, region, bossId, season))) throw conflict('NOT_SETTLED');
    const gone = await tx.query('DELETE FROM boss_damage WHERE region = $1 AND boss_id = $2 AND season = $3', [region, bossId, season]);
    await tx.query('DELETE FROM boss_damage_sources WHERE region = $1 AND boss_id = $2 AND season = $3', [region, bossId, season]);
    return { deleted: gone.rowCount ?? 0 };
  });
}
