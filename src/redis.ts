import { Redis, type ChainableCommander, type RedisOptions } from 'ioredis';
import { readFileSync } from 'node:fs';

const script = (name: string) => readFileSync(new URL(`./redis-lua/${name}.lua`, import.meta.url), 'utf8');

/** Lua 스크립트를 명령으로 등록한 Redis 클라이언트. 스크립트는 Redis 안에서 한 번에(원자적으로) 실행된다. */
export interface GameRedis extends Redis {
  tokenBucket(key: string, capacity: number, refillPerSec: number, cost: number): Promise<[number, number]>;
  priceCacheSet(priceKey: string, versionKey: string, version: string, value: string, ttlSec: number): Promise<number>;
  claimGuard(key: string, owner: string, ttlSec: number): Promise<number>;
  releaseGuard(key: string, owner: string): Promise<number>;
  sessionAcquire(sessionKey: string, channelPrefix: string, account: string, token: string, channel: string, ttlSec: number, nowMs: number, takeover: 0 | 1): Promise<['kicked' | 'busy', string] | null>;
  sessionRelease(sessionKey: string, channelPrefix: string, account: string, token: string, closedTtlSec: number): Promise<number>;
  /** 키 개수가 호출마다 달라서 첫 인자로 키 개수를 넘긴다. */
  sessionHeartbeat(numKeys: number, ...keysAndArgs: (string | number)[]): Promise<string[]>;
}

export function createRedis(url: string, overrides: RedisOptions = {}): GameRedis {
  const redis = new Redis(url, {
    // Redis 가 죽었을 때 요청이 매달리지 않게 한다. 기본값대로 두면 명령이 재연결을 기다리며 줄을 서서,
    // Redis 없이도 되는 거래소 요청 한 건이 10초 넘게 걸린다.
    enableOfflineQueue: false, // 연결이 없으면 줄 세우지 않고 바로 실패
    maxRetriesPerRequest: 1,
    commandTimeout: 500,       // 연결은 있는데 응답이 없는 경우
    ...overrides,
  });
  redis.on('error', () => {}); // 연결 오류는 각 명령의 실패로 드러난다. 여기서 프로세스가 죽지 않게만 한다.
  redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: script('token_bucket') });
  redis.defineCommand('priceCacheSet', { numberOfKeys: 2, lua: script('price_cache_set') });
  redis.defineCommand('claimGuard', { numberOfKeys: 1, lua: script('claim_guard') });
  redis.defineCommand('releaseGuard', { numberOfKeys: 1, lua: script('release_guard') });
  redis.defineCommand('sessionAcquire', { numberOfKeys: 2, lua: script('session_acquire') });
  redis.defineCommand('sessionRelease', { numberOfKeys: 2, lua: script('session_release') });
  redis.defineCommand('sessionHeartbeat', { lua: script('session_heartbeat') });
  return redis as GameRedis;
}

/**
 * Redis 가 실패해도 요청을 계속 처리해야 하는 곳에서 쓴다.
 *
 * 이 프로젝트에서 Redis 는 두 가지 일을 한다.
 * - 없어도 정합성이 유지되는 일: 요청 제한, 우편 수령 문지기, 최저가 캐시, 랭킹 사본 갱신.
 *   → Redis 가 죽으면 건너뛰고 PostgreSQL 만으로 처리한다(이 함수).
 * - Redis 가 곧 데이터인 일: 세션, 채널 인원, 레벨 랭킹 조회.
 *   → 대체할 수 없으므로 503 으로 응답한다(app.ts 의 오류 처리).
 */
export async function redisOr<T>(fn: () => Promise<T>, fallback: T, onError?: (err: unknown) => void): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    onError?.(err);
    return fallback;
  }
}

/**
 * 여러 명령을 한 번에 보내고 결과를 돌려준다. 하나라도 실패하면 오류를 던진다.
 * ioredis 의 exec() 는 명령이 실패해도 오류를 던지지 않고 결과 배열에 넣어 준다. 확인하지 않으면
 * Redis 가 죽어 있을 때 '채널 인원 0명', '랭킹 재구성 완료' 같은 거짓 성공을 답하게 된다.
 */
export async function execAll(pipe: ChainableCommander): Promise<unknown[]> {
  const results = await pipe.exec();
  if (results === null) throw new Error('Connection is closed.');
  return results.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

export function isRedisDown(err: unknown): boolean {
  const e = err as { name?: string; message?: string };
  return e?.name === 'MaxRetriesPerRequestError'
    || /Connection is closed|Stream isn't writeable|Command timed out/.test(e?.message ?? '');
}

/** 연결될 때까지 최대 ms 만큼 기다린다. 시간 안에 연결되지 않으면 false (서버는 Redis 없이도 시작한다). */
export async function waitForRedis(redis: Redis, ms = 5_000): Promise<boolean> {
  if (redis.status === 'ready') return true;
  return new Promise((resolve) => {
    const done = (ok: boolean) => { clearTimeout(timer); redis.off('ready', onReady); resolve(ok); };
    const onReady = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    redis.once('ready', onReady);
  });
}
