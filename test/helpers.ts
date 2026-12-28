import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { createPool, migrate, type Pool } from '../src/db.ts';
import { startLocalInfra } from '../src/localinfra.ts';
import { createRedis, waitForRedis, type GameRedis } from '../src/redis.ts';
import { applyGrantBatch as applyBatch, type BatchRef, type Grant } from '../src/modules/grant.ts';
import { requiredExp } from '../src/modules/exp.ts';

export const SERVER_KEY = 'test-key';

export interface Ctx {
  pool: Pool;
  redis: GameRedis;
  app: FastifyInstance;
  stop(): Promise<void>;
}

export async function setup(pgPort: number): Promise<Ctx> {
  const infra = await startLocalInfra(pgPort);
  const pool = createPool(infra.databaseUrl, 40);
  const redis = createRedis(infra.redisUrl);
  try {
    await waitForRedis(redis);
    await migrate(pool);
  } catch (err) {
    // 준비하다 실패하면 띄운 서버를 끈다. 남겨 두면 테스트가 실패하고도 끝나지 않는다.
    await pool.end();
    redis.disconnect();
    await infra.stop();
    throw err;
  }
  // 연결을 미리 열어 둔다. 컴퓨터가 바쁠 때 첫 테스트가 연결 수십 개를 한꺼번에 열다가 연결 대기 시간(5초)을 넘기는 일을 막는다.
  const warm = [];
  for (let i = 0; i < 40; i++) warm.push(await pool.connect());
  for (const client of warm) client.release();
  const app = buildApp({ pool, redis, serverKey: SERVER_KEY, channelCount: 3 });
  await app.ready();
  return {
    pool, redis, app,
    async stop() {
      await app.close();
      await pool.end();
      redis.disconnect();
      await infra.stop();
    },
  };
}

const refs = new Map<string, Promise<BatchRef>>();
/** 묶음 번호를 만든다. 같은 이름이면 같은 번호이므로 재전송이 된다. */
export function batchRef(pool: Pool, name: string): Promise<BatchRef> {
  if (!refs.has(name)) {
    refs.set(name, pool.query('INSERT INTO instance_boots (instance_id) VALUES ($1) RETURNING id', [name])
      .then((r) => ({ instanceId: name, bootId: r.rows[0].id as number, seq: 1 })));
  }
  return refs.get(name)!;
}
export const applyGrantBatch = async (pool: Pool, redis: GameRedis, name: string, grants: Grant[]) =>
  applyBatch(pool, redis, await batchRef(pool, name), grants);

let seq = 0;

/** 테스트용 캐릭터를 만든다. 초기 메소와 아이템도 원장을 거쳐 지급한다. */
export async function makeCharacter(ctx: Ctx, opts: { region?: string; meso?: number; items?: Record<number, number> } = {}): Promise<number> {
  const region = opts.region ?? 'kr';
  const n = ++seq;
  const acc = await ctx.pool.query('INSERT INTO accounts (region, external_id) VALUES ($1, $2) RETURNING id', [region, `u${n}`]);
  const ch = await ctx.pool.query('INSERT INTO characters (account_id, region, name) VALUES ($1, $2, $3) RETURNING id', [acc.rows[0].id, region, `char${n}`]);
  const id = ch.rows[0].id as number;
  const grants = [];
  if (opts.meso) grants.push({ characterId: id, meso: opts.meso });
  for (const [code, qty] of Object.entries(opts.items ?? {})) grants.push({ characterId: id, itemCode: Number(code), quantity: qty });
  if (grants.length > 0) await applyGrantBatch(ctx.pool, ctx.redis, `seed-${n}`, grants);
  return id;
}

/** 1레벨부터 이 레벨과 경험치까지 얻은 경험치의 합. */
export function totalExp(level: number, exp: number): number {
  let sum = exp;
  for (let l = 1; l < level; l++) sum += requiredExp(l);
  return sum;
}

export async function progressOf(ctx: Ctx, id: number): Promise<{ level: number; exp: number }> {
  return (await ctx.pool.query('SELECT level, exp FROM characters WHERE id = $1', [id])).rows[0];
}

export async function mesoOf(ctx: Ctx, id: number): Promise<number> {
  return (await ctx.pool.query('SELECT meso FROM characters WHERE id = $1', [id])).rows[0].meso;
}

export async function itemOf(ctx: Ctx, id: number, itemCode: number): Promise<number> {
  const r = await ctx.pool.query('SELECT quantity FROM inventory_items WHERE character_id = $1 AND item_code = $2', [id, itemCode]);
  return r.rows[0]?.quantity ?? 0;
}

export const headers = (idem?: string) => ({ 'x-server-key': SERVER_KEY, ...(idem ? { 'idempotency-key': idem } : {}) });
