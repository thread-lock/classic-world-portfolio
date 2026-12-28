import { createHash } from 'node:crypto';
import type { Tx } from './db.ts';
import { AppError } from './errors.ts';

/**
 * 같은 키의 요청은 한 번만 실행하고, 다시 오면 처음 결과를 그대로 돌려준다.
 *
 * 키 삽입과 실제 처리가 같은 트랜잭션에 있다.
 * - 처리가 실패해 롤백되면 키도 같이 사라지므로, 재시도하면 처음부터 다시 실행된다.
 * - 같은 키의 요청이 동시에 두 개 오면, 나중 것은 먼저 온 트랜잭션이 끝날 때까지
 *   유니크 인덱스에서 기다렸다가 저장된 결과를 읽는다.
 *
 * request 는 요청을 구분하는 내용(누가, 무엇을)이다. 같은 키로 내용이 다른 요청이 오면 거절한다.
 * 비교하지 않으면 다른 유저가 우연히 같은 키를 썼을 때, 사지도 않은 물건의 구매 성공 응답을 받게 된다.
 */
export async function idempotent<T>(
  tx: Tx,
  key: string,
  scope: string,
  request: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const inserted = await tx.query(
    'INSERT INTO idempotency_keys (key, scope, request_hash) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING',
    [key, scope, hash],
  );
  if (inserted.rowCount === 0) {
    const prev = await tx.query('SELECT scope, request_hash, response FROM idempotency_keys WHERE key = $1', [key]);
    const row = prev.rows[0];
    if (!row || row.scope !== scope || (row.request_hash !== null && row.request_hash !== hash)) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED');
    }
    return row.response as T;
  }
  const result = await fn();
  await tx.query('UPDATE idempotency_keys SET response = $2 WHERE key = $1', [key, JSON.stringify(result)]);
  return result;
}
