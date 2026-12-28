import type { Pool } from '../db.ts';

/**
 * 원장 대사: 원장에 기록된 메소 변화의 합이 실제 잔액과 같은지 확인한다.
 * 다르다면 원장을 거치지 않고 잔액이 바뀐 것이므로 버그나 복사를 의심할 수 있다.
 */
export async function findMesoMismatch(pool: Pool): Promise<{ characterId: number; meso: number; ledgerSum: number }[]> {
  // 캐릭터 AUDIT_CHUNK 명씩 나눠 본다. 한 쿼리로 원장 전체를 훑으면 데이터가 커졌을 때 쿼리 제한 시간(10초)을 넘겨 실패한다.
  // 한 묶음 안에서는 잔액과 원장 합을 같은 시점으로 읽으므로, 조회 중에 거래가 일어나도 틀린 불일치가 나오지 않는다.
  const out: { characterId: number; meso: number; ledgerSum: number }[] = [];
  let lastId = 0;
  for (;;) {
    const res = await pool.query(
      `SELECT c.id, c.meso, COALESCE(l.total, 0)::bigint AS ledger_sum
       FROM (SELECT id, meso FROM characters WHERE id > $1 ORDER BY id LIMIT $2) c
       LEFT JOIN LATERAL (SELECT sum(delta_meso) AS total FROM ledger WHERE character_id = c.id) l ON true
       ORDER BY c.id`,
      [lastId, AUDIT_CHUNK],
    );
    for (const r of res.rows) if (r.meso !== r.ledger_sum) out.push({ characterId: r.id, meso: r.meso, ledgerSum: r.ledger_sum });
    if (res.rows.length < AUDIT_CHUNK) return out;
    lastId = res.rows.at(-1).id;
  }
}

const AUDIT_CHUNK = 1_000;

export interface ItemFlow {
  listingId: number;
  from: number;
  to: number;
  quantity: number;
  depth: number;
}

const MAX_TRACE_DEPTH = 5;
const MAX_TRACE_ROWS = 500;

/**
 * 아이템 이동 경로 추적: 특정 캐릭터에서 출발해, 거래소를 통해 그 아이템을 사 간 캐릭터를 단계별로 따라간다.
 * 사기나 비정상 획득 아이템이 누구에게 넘어갔는지 확인해 회수 대상을 찾는 용도.
 *
 * 한 단계씩 넓혀 가며 조회한다(너비 우선).
 * - 거래 하나는 결과에 한 번만 나온다. 서로 사고파는 고리가 있거나 여러 경로가 한 캐릭터로 모여도
 *   결과가 폭발하지 않는다. 재귀 쿼리로 경로를 전부 펼치면 거래가 많은 캐릭터에서 그렇게 된다.
 * - 캐릭터가 아이템을 받은 시점 이후에 판 거래만 따라간다.
 * - 이미 살펴본 캐릭터라도 더 이른 시점에 받은 경로가 나중에 발견되면 다시 살펴본다.
 *   그러지 않으면 두 시점 사이에 판 거래가 빠진다.
 * - 결과가 건수나 단계의 상한을 넘으면 자르고 truncated 로 알린다. 마지막 단계 뒤에 이어지는 거래가 있는지 한 번 더 조회한다.
 */
export async function traceItemFlow(pool: Pool, fromCharacterId: number, itemCode: number, maxDepth = MAX_TRACE_DEPTH): Promise<{ flows: ItemFlow[]; truncated: boolean }> {
  const flows: ItemFlow[] = [];
  const seen = new Set<number>(); // 이미 결과에 넣은 거래
  const acquired = new Map<number, number>([[fromCharacterId, -Infinity]]); // 캐릭터 → 아이템을 처음 받은 시각(ms)
  let frontier = new Set<number>([fromCharacterId]);

  const lastDepth = Math.min(maxDepth, MAX_TRACE_DEPTH);
  for (let depth = 1; frontier.size > 0; depth++) {
    const ids = [...frontier];
    const since = ids.map((id) => { const t = acquired.get(id)!; return t === -Infinity ? '-infinity' : new Date(t).toISOString(); });
    const res = await pool.query(
      `SELECT m.id, m.seller_id, m.buyer_id, m.quantity, m.closed_at
       FROM unnest($1::bigint[], $2::timestamptz[]) AS f(character_id, since)
       JOIN market_listings m ON m.seller_id = f.character_id AND m.closed_at >= f.since
       WHERE m.item_code = $3 AND m.status = 'sold' AND m.id <> ALL($4::bigint[])
       ORDER BY m.closed_at, m.id LIMIT $5`,
      [ids, since, itemCode, [...seen], MAX_TRACE_ROWS + 1],
    );
    if (depth > lastDepth) return { flows, truncated: res.rows.length > 0 };
    const next = new Set<number>();
    for (const r of res.rows) {
      if (flows.length >= MAX_TRACE_ROWS) return { flows, truncated: true };
      seen.add(r.id);
      flows.push({ listingId: r.id, from: r.seller_id, to: r.buyer_id, quantity: r.quantity, depth });
      const at = (r.closed_at as Date).getTime();
      if (at < (acquired.get(r.buyer_id) ?? Infinity)) {
        acquired.set(r.buyer_id, at);
        next.add(r.buyer_id);
      }
    }
    frontier = next;
  }
  return { flows, truncated: false };
}
