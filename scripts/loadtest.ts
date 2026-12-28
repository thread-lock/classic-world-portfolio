// 거래소 경합 부하 테스트.
// 매물 2,000개에 구매자 1,000명이 매물당 3명씩 몰려 총 6,000건의 구매 요청을 실제 HTTP 로 보낸다.
// 확인하는 것: 매물당 정확히 1건만 성공하는가, 메소 총량이 맞는가, 원장과 잔액이 일치하는가, 응답 시간.
import { buildApp } from '../src/app.ts';
import { createPool, migrate } from '../src/db.ts';
import { startLocalInfra } from '../src/localinfra.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';
import { findMesoMismatch } from '../src/modules/audit.ts';

const LISTINGS = 2000, BUYERS = 1000, CONTENDERS = 3, CONCURRENCY = 64;
const PRICE = 100, START_MESO = 1_000_000, ITEM = 2000000, KEY = 'load-key';

const infra = await startLocalInfra(54332);
const pool = createPool(infra.databaseUrl, 40);
const redis = createRedis(infra.redisUrl);
await waitForRedis(redis);
await migrate(pool);
const app = buildApp({ pool, redis, serverKey: KEY });
const base = await app.listen({ port: 0, host: '127.0.0.1' });

// --- 준비: 판매자 1명당 매물 20개, 구매자 1,000명. 초기 지급도 원장에 남긴다. ---
await pool.query(`INSERT INTO accounts (region, external_id) SELECT 'kr', 'load-' || g FROM generate_series(1, $1) g`, [BUYERS + 100]);
await pool.query(`INSERT INTO characters (account_id, region, name, meso)
                  SELECT id, 'kr', 'load' || id, CASE WHEN id <= 100 THEN 0 ELSE $1 END FROM accounts`, [START_MESO]);
await pool.query(`INSERT INTO ledger (character_id, delta_meso, reason) SELECT id, meso, 'grant' FROM characters WHERE meso > 0`);
await pool.query(`INSERT INTO market_listings (region, seller_id, item_code, quantity, unit_price)
                  SELECT 'kr', (g % 100) + 1, $1, 1, $2 FROM generate_series(1, $3) g`, [ITEM, PRICE, LISTINGS]);

const jobs: { listing: number; buyer: number }[] = [];
for (let l = 1; l <= LISTINGS; l++) {
  for (let c = 0; c < CONTENDERS; c++) jobs.push({ listing: l, buyer: 101 + ((l * CONTENDERS + c) % BUYERS) });
}
jobs.sort(() => Math.random() - 0.5);

// --- 실행 ---
const latencies: number[] = [];
const statuses = new Map<number, number>();
let next = 0;
const worker = async () => {
  while (next < jobs.length) {
    const i = next++;
    const job = jobs[i]!;
    const t = performance.now();
    const res = await fetch(`${base}/v1/market/listings/${job.listing}/buy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-server-key': KEY, 'idempotency-key': `load-${i}` },
      body: JSON.stringify({ buyerId: job.buyer }),
    });
    await res.arrayBuffer();
    latencies.push(performance.now() - t);
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  }
};
const started = performance.now();
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
const elapsed = (performance.now() - started) / 1000;

// --- 검증 ---
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.floor(latencies.length * p)]!.toFixed(1);
const sold = (await pool.query(`SELECT count(*)::int AS n, COALESCE(sum(fee), 0)::bigint AS fee FROM market_listings WHERE status = 'sold'`)).rows[0];
const totalMeso = (await pool.query('SELECT sum(meso)::bigint AS s FROM characters')).rows[0].s as number;
const items = (await pool.query('SELECT COALESCE(sum(quantity), 0)::int AS n FROM inventory_items')).rows[0].n as number;
const mismatch = await findMesoMismatch(pool);

console.log(JSON.stringify({
  requests: jobs.length,
  seconds: Number(elapsed.toFixed(2)),
  requestsPerSecond: Math.round(jobs.length / elapsed),
  latencyMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) },
  httpStatus: Object.fromEntries(statuses),
  soldListings: sold.n,
  itemsDelivered: items,
  mesoBefore: BUYERS * START_MESO,
  mesoAfterPlusFees: totalMeso + sold.fee,
  ledgerMismatch: mismatch.length,
}, null, 2));

const ok = sold.n === statuses.get(200) && items === sold.n && totalMeso + sold.fee === BUYERS * START_MESO && mismatch.length === 0;
console.log(ok ? 'RESULT: OK' : 'RESULT: FAILED');

await app.close();
await pool.end();
redis.disconnect();
await infra.stop();
process.exit(ok ? 0 : 1);
