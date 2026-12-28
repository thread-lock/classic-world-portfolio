// 인기 매물 쏠림 부하 테스트.
// 매물 하나를 100·300·500·1,000명이 같은 순간에 산다. 인원마다 매물을 바꿔 가며 여러 번 반복한다.
// 확인하는 것: 정확히 한 명만 사는가, 나머지는 오류가 아니라 "이미 팔림"을 받는가,
// 그 순간 다른 매물을 사는 사람(구경꾼)이 얼마나 느려지는가, 메소와 원장이 맞는가.
import { Agent, request } from 'node:http';
import { buildApp } from '../src/app.ts';
import { createPool, migrate } from '../src/db.ts';
import { startLocalInfra } from '../src/localinfra.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';
import { findMesoMismatch } from '../src/modules/audit.ts';

const CROWDS = [100, 300, 500, 1000], ROUNDS = 10, BYSTANDERS = 20;
const BUYERS = 1000, SELLER = 1, PRICE = 100, START_MESO = 1_000_000, ITEM = 2000000, KEY = 'load-key';

const infra = await startLocalInfra(54332);
const pool = createPool(infra.databaseUrl); // 연결 수는 운영 서버와 같은 기본값
const redis = createRedis(infra.redisUrl);
await waitForRedis(redis);
await migrate(pool);
const app = buildApp({ pool, redis, serverKey: KEY });
const base = await app.listen({ port: 0, host: '127.0.0.1' });

// 연결을 재사용한다. 월드 서버들이 이미 맺어 둔 연결로 요청이 몰리는 상황이다.
const agent = new Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: Infinity });
type Result = { status: number; ms: number };
let key = 0;

let ok = false;
try {
  ok = await run();
} finally {
  // 중간에 실패해도 띄운 DB 와 Redis 를 남기지 않는다.
  agent.destroy();
  await app.close();
  await pool.end();
  redis.disconnect();
  await infra.stop();
}
process.exit(ok ? 0 : 1);

async function run(): Promise<boolean> {
  // 1번은 판매자, 그다음 1,000명은 몰리는 구매자, 나머지는 구경꾼(회마다 다른 20명).
  const people = 1 + BUYERS + BYSTANDERS * ROUNDS * (1 + CROWDS.length);
  await pool.query(`INSERT INTO accounts (region, external_id) SELECT 'kr', 'hot-' || g FROM generate_series(1, $1) g`, [people]);
  await pool.query(`INSERT INTO characters (account_id, region, name, meso)
                    SELECT id, 'kr', 'hot' || id, CASE WHEN id = 1 THEN 0 ELSE $1 END FROM accounts ORDER BY id`, [START_MESO]);
  await pool.query(`INSERT INTO ledger (character_id, delta_meso, reason) SELECT id, meso, 'grant' FROM characters WHERE meso > 0`);
  const mesoBefore = (people - 1) * START_MESO;

  async function newListings(count: number, seller: number): Promise<number[]> {
    const res = await pool.query(`INSERT INTO market_listings (region, seller_id, item_code, quantity, unit_price)
      SELECT 'kr', $1, $2, 1, $3 FROM generate_series(1, $4) RETURNING id`, [seller, ITEM, PRICE, count]);
    return res.rows.map((r) => r.id as number);
  }

  function buy(listing: number, buyer: number): Promise<Result> {
    const t = performance.now();
    const body = JSON.stringify({ buyerId: buyer });
    return new Promise((resolve, reject) => {
      const req = request(`${base}/v1/market/listings/${listing}/buy`, {
        method: 'POST', agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-server-key': KEY, 'idempotency-key': `hot-${key++}` },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, ms: performance.now() - t }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  const pct = (list: number[], p: number) => {
    const s = [...list].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]!);
  };
  const count = (list: { status: number }[]) => {
    const out: Record<string, number> = {};
    for (const r of list) out[r.status] = (out[r.status] ?? 0) + 1;
    return out;
  };

  // 구경꾼은 옆 사람의 매물을 산다. 몰린 매물과 겹치는 행이 하나도 없게 한다.
  // 매물은 몰리기 전에 올려 두고, 회마다 새 사람을 써서 캐릭터별 요청 제한에 걸리지 않게 한다.
  let nextBystander = 2 + BUYERS;
  async function prepareBystanders(): Promise<() => Promise<Result[]>> {
    const first = nextBystander;
    nextBystander += BYSTANDERS;
    const ids: number[] = [];
    for (let i = 0; i < BYSTANDERS; i++) ids.push((await newListings(1, first + i))[0]!);
    return () => Promise.all(ids.map((id, i) => buy(id, first + ((i + 1) % BYSTANDERS))));
  }

  // 연결을 미리 맺어 첫 회의 연결 비용을 뺀다. 구경꾼만 있을 때의 응답 시간은 비교 기준이 된다.
  // 연결은 100개씩 늘린다. 1,000개를 한꺼번에 새로 맺으면 운영체제의 연결 대기열이 넘쳐 구매까지 가지 못한다.
  const [warm] = await newListings(1, SELLER);
  const warmed: Result[] = [];
  for (let n = 100; n <= BUYERS; n += 100) warmed.push(...await Promise.all(Array.from({ length: n }, (_, i) => buy(warm!, 2 + i))));
  const alone: Result[] = [];
  for (let r = 0; r < ROUNDS; r++) alone.push(...await (await prepareBystanders())());

  let ok = warmed.filter((r) => r.status === 200).length === 1 && alone.every((r) => r.status === 200);
  const rows: Record<string, unknown>[] = [];
  for (const crowd of CROWDS) {
    const all: Result[] = [], others: Result[] = [], settle: number[] = [];
    let oneWinner = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const [hot] = await newListings(1, SELLER);
      const bystanders = await prepareBystanders();
      const started = performance.now();
      const storm = Promise.all(Array.from({ length: crowd }, (_, i) => buy(hot!, 2 + ((i + round * 97) % BUYERS))))
        .then((r) => { settle.push(performance.now() - started); return r; });
      const [results, side] = await Promise.all([storm, bystanders()]);
      if (results.filter((r) => r.status === 200).length === 1) oneWinner++;
      all.push(...results);
      others.push(...side);
    }
    const ms = all.map((r) => r.ms), sideMs = others.map((r) => r.ms);
    if (oneWinner !== ROUNDS || all.some((r) => r.status !== 200 && r.status !== 409) || others.some((r) => r.status !== 200)) ok = false;
    rows.push({
      crowd, oneWinner: `${oneWinner}/${ROUNDS}`, status: JSON.stringify(count(all)),
      p50: pct(ms, 0.5), p99: pct(ms, 0.99), max: pct(ms, 1), settleMax: pct(settle, 1),
      otherStatus: JSON.stringify(count(others)), otherP50: pct(sideMs, 0.5), otherMax: pct(sideMs, 1),
    });
  }

  const sold = (await pool.query(`SELECT count(*)::int AS n, COALESCE(sum(fee), 0)::bigint AS fee FROM market_listings WHERE status = 'sold'`)).rows[0];
  const items = (await pool.query('SELECT COALESCE(sum(quantity), 0)::int AS n FROM inventory_items')).rows[0].n as number;
  const meso = (await pool.query('SELECT sum(meso)::bigint AS s FROM characters')).rows[0].s as number;
  const mismatch = (await findMesoMismatch(pool)).length;
  const expected = 1 + (ROUNDS * BYSTANDERS) * (1 + CROWDS.length) + ROUNDS * CROWDS.length;
  if (sold.n !== expected || items !== expected || meso + sold.fee !== mesoBefore || mismatch !== 0) ok = false;

  console.table(rows);
  console.log(JSON.stringify({
    poolSize: pool.options.max, aloneMs: { p50: pct(alone.map((r) => r.ms), 0.5), max: pct(alone.map((r) => r.ms), 1) },
    expectedSales: expected, soldListings: sold.n, itemsDelivered: items, mesoBefore, mesoAfterPlusFees: meso + sold.fee, ledgerMismatch: mismatch,
  }));
  console.log(ok ? 'RESULT: OK' : 'RESULT: FAILED');
  return ok;
}
