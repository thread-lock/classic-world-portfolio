import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';

// BIGINT(int8)를 문자열 대신 숫자로 받는다. 메소는 상한(wallet.ts 의 MAX_MESO)이 있어 정확한 범위를 벗어나지 않는다.
pg.types.setTypeParser(20, (v: string) => Number(v));

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(
  connectionString: string, max = 20,
  onError: (err: Error) => void = (err) => console.error('PostgreSQL 연결 오류:', err.message),
): Pool {
  const pool = new pg.Pool({
    connectionString, max,
    connectionTimeoutMillis: 5_000, // 연결을 못 얻으면 끝없이 기다리지 않고 실패한다
    statement_timeout: 10_000,      // 잠금을 오래 기다리는 쿼리가 연결을 전부 붙잡지 못하게 한다
  });
  // 연결이 끊기면 pg 는 'error' 이벤트를 낸다. 받는 곳이 없으면 Node.js 는 프로세스를 종료한다.
  // 즉 이 처리가 없으면 DB 가 재시작할 때 API 서버도 같이 죽는다. 끊긴 연결은 풀이 알아서 버리고 새로 맺는다.
  pool.on('connect', (client) => { client.on('error', onError); }); // 쓰고 있는 연결과 쉬고 있는 연결 모두
  pool.on('error', () => {});                                       // 쉬고 있는 연결은 풀에도 알린다. 기록은 위에서 했다.
  return pool;
}

const MIGRATION_LOCK = 7_310_001; // 여러 서버가 동시에 시작해도 한 서버만 스키마를 바꾸게 하는 잠금 번호

/**
 * sql/ 폴더의 파일을 이름순으로 한 번씩만 실행하고 schema_migrations 에 기록한다.
 * 이미 만들어진 DB 에도 뒤에 추가된 변경이 빠짐없이 적용된다. 실행한 파일은 고치지 말고 새 파일을 추가한다.
 */
export async function migrate(pool: Pool): Promise<string[]> {
  const dir = new URL('../sql/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('SET statement_timeout = 0');
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name as string));
    for (const f of files) {
      if (done.has(f)) continue;
      await client.query('BEGIN');
      await client.query(await readFile(new URL(f, dir), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      applied.push(f);
    }
    return applied;
  } finally {
    // 연결을 버리면 잠금, 설정, 끝나지 않은 트랜잭션이 함께 정리된다.
    client.release(true);
  }
}

const RETRYABLE = new Set(['40P01', '40001']); // deadlock_detected, serialization_failure

/**
 * 트랜잭션 하나를 실행한다. 교착 상태로 실패하면 최대 3번까지 처음부터 다시 실행한다.
 * 잠금 순서를 맞춰 두었기 때문에 교착은 나지 않아야 하지만, 나더라도 요청이 실패하지 않게 하는 안전장치다.
 *
 * fn 은 여러 번 불릴 수 있으므로, 트랜잭션 밖의 변수를 바꾼다면 시작할 때 초기화해야 한다.
 *
 * 연결이 끊긴 경우는 여기서 다시 실행하지 않는다. COMMIT 이 처리됐는지 알 수 없기 때문이다.
 * 호출한 쪽이 같은 멱등 키로 다시 보내면 안전하다.
 */
export async function withTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      const code = (err as { code?: string }).code;
      if (attempt < 3 && code !== undefined && RETRYABLE.has(code)) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * PostgreSQL 에 연결할 수 없거나, 연결이 끊겼거나, 잠금을 기다리다 시간이 초과된 오류인가. 잠시 뒤 다시 시도하면 되는 상태다.
 * 57014 는 statement_timeout 에 걸려 취소된 것이다. 트랜잭션은 롤백되어 아무것도 바뀌지 않았다.
 */
export function isDbDown(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '53300', '57014', '57P01', '57P02', '57P03', '08000', '08003', '08006'].includes(e?.code ?? '')
    || /timeout exceeded when trying to connect|Connection terminated|not queryable/.test(e?.message ?? '');
}
