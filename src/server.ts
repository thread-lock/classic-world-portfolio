import { buildApp } from './app.ts';
import { createPool, migrate } from './db.ts';
import { createRedis, waitForRedis } from './redis.ts';
import { purgeExpired } from './modules/maintenance.ts';

/** 이미 떠 있는 PostgreSQL / Redis 에 붙어서 실행한다. 로컬에서 한 번에 띄우려면 `npm run dev`. */
export async function start(opts: { databaseUrl: string; redisUrl: string; serverKey: string; previousServerKey?: string; adminKey?: string; port: number; host?: string }) {
  const pool = createPool(opts.databaseUrl);
  const redis = createRedis(opts.redisUrl);
  const applied = await migrate(pool);
  const app = buildApp({ pool, redis, serverKey: opts.serverKey, previousServerKey: opts.previousServerKey, adminKey: opts.adminKey, logger: { level: process.env.LOG_LEVEL ?? 'info' } });
  if (applied.length > 0) app.log.info({ applied }, 'migrations applied');
  // Redis 가 없어도 거래소와 우편은 동작하므로 시작은 한다. 연결되면 나머지 기능도 살아난다.
  if (!(await waitForRedis(redis))) app.log.warn('starting without redis');
  // 재연결을 시도할 때마다가 아니라 상태가 바뀔 때만 기록한다.
  let redisUp = redis.status === 'ready';
  redis.on('ready', () => { if (!redisUp) app.log.info('redis connected'); redisUp = true; });
  redis.on('close', () => { if (redisUp) app.log.warn('redis connection lost'); redisUp = false; });
  // 기본은 이 컴퓨터에서만 접속할 수 있는 주소. 컨테이너나 서버에 올릴 때는 HOST=0.0.0.0 으로 바꾼다.
  await app.listen({ port: opts.port, host: opts.host ?? '127.0.0.1' });
  if (!opts.adminKey) app.log.warn('ADMIN_KEY is not set: admin routes accept the server key');
  // 쌓이기만 하는 데이터를 한 시간마다 지운다. 서버가 여러 대여도 잠금 때문에 한 번에 한 대만 돈다.
  const purge = () => purgeExpired(pool).then(
    (r) => { if (!r.skipped && r.idempotencyKeys + r.mails + r.boots > 0) app.log.info(r, 'expired data purged'); },
    (err: Error) => app.log.warn({ reason: err.message }, 'purge failed'),
  );
  const purgeTimer = setInterval(purge, 3_600_000);
  purgeTimer.unref();
  void purge();
  /** 받고 있던 요청을 끝낸 뒤 연결을 닫는다. 배포로 프로세스가 교체될 때 처리 중인 거래가 끊기지 않게 한다. */
  const stop = async () => {
    clearInterval(purgeTimer);
    await app.close(); // 반드시 먼저. DB 연결을 먼저 닫으면 처리 중인 요청이 실패한다.
    await pool.end();
    redis.disconnect();
  };
  return { app, pool, redis, stop };
}

if (import.meta.main) {
  const env = process.env;
  if (!env.DATABASE_URL || !env.REDIS_URL || !env.SERVER_KEY) {
    console.error('DATABASE_URL, REDIS_URL, SERVER_KEY 환경변수가 필요합니다.');
    process.exit(1);
  }
  const server = await start({ databaseUrl: env.DATABASE_URL, redisUrl: env.REDIS_URL, serverKey: env.SERVER_KEY, previousServerKey: env.SERVER_KEY_PREVIOUS, adminKey: env.ADMIN_KEY, port: Number(env.PORT ?? 3000), host: env.HOST });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => { void server.stop().then(() => process.exit(0)); });
  }
  console.log(`listening on :${env.PORT ?? 3000}`);
}
