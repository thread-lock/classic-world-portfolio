import type { Pool } from '../db.ts';

/** 멱등 키를 남겨 두는 기간(일). 이보다 늦게 오는 재전송은 없다고 본다. 거래소와 우편 발송의 재전송은 몇 초에서 몇 분 안에 온다. */
export const IDEMPOTENCY_KEEP_DAYS = 7;
/** 수령했거나 기한이 지난 우편을 남겨 두는 기간(일). 문의 대응에 쓸 시간이다. 지급 기록은 원장에 따로 남는다. */
export const MAIL_KEEP_DAYS = 30;
/** 월드 서버의 지난 시작 기록을 남겨 두는 기간(일). */
export const BOOT_KEEP_DAYS = 30;

const CHUNK = 5_000;
const LOCK = 7_310_002; // 서버가 여러 대여도 한 번에 한 대만 정리하게 하는 잠금 번호

export interface PurgeResult {
  idempotencyKeys: number;
  mails: number;
  boots: number;
  /** 다른 서버가 정리하고 있어서 이번에는 하지 않았다. */
  skipped?: true;
}

/**
 * 쌓이기만 하는 데이터를 지운다. 지우지 않으면 표와 인덱스가 끝없이 커진다.
 *
 * - 한 번에 CHUNK 줄씩 나눠 지운다. 한꺼번에 지우면 그동안 잠금과 쓰기 기록이 몰려 다른 요청이 느려진다.
 * - 멱등 키: 기간이 지난 것. 지운 뒤에 같은 키가 다시 오면 새 요청으로 처리되므로, 기간은 재전송이 올 수 있는 시간보다 훨씬 길게 잡는다.
 * - 우편: 수령한 지, 또는 기한이 지난 지 MAIL_KEEP_DAYS 가 넘은 것. 아직 받을 수 있는 우편은 지우지 않는다.
 * - 시작 기록: 같은 채널에 더 새로운 시작 기록이 있고 기간이 지난 것. 채널마다 가장 최근 기록은 날짜와 관계없이 남긴다.
 *   지금 돌고 있는 월드 서버의 기록을 지우면, 저장은 됐는데 응답을 못 받은 묶음이 새 번호로 다시 와서 두 번 지급될 수 있다.
 *   지워진 기록의 번호로 온 묶음(오래된 임시 기록에서 되살린 것)은 UNKNOWN_BOOT 로 거절되고 월드 서버가 버린다. 두 번 지급되지는 않는다.
 */
export async function purgeExpired(pool: Pool, now = new Date()): Promise<PurgeResult> {
  const client = await pool.connect();
  try {
    const got = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!got.rows[0].ok) return { idempotencyKeys: 0, mails: 0, boots: 0, skipped: true };
    try {
      const loop = async (sql: string, params: unknown[]): Promise<number> => {
        let total = 0;
        for (;;) {
          const n = (await client.query(sql, [...params, CHUNK])).rowCount ?? 0;
          total += n;
          if (n < CHUNK) return total;
        }
      };
      const before = (days: number) => new Date(now.getTime() - days * 86_400_000);
      const idempotencyKeys = await loop(
        'DELETE FROM idempotency_keys WHERE key IN (SELECT key FROM idempotency_keys WHERE created_at < $1 ORDER BY created_at LIMIT $2)',
        [before(IDEMPOTENCY_KEEP_DAYS)],
      );
      const mails = await loop(
        `DELETE FROM mails WHERE id IN (
           SELECT id FROM mails WHERE expires_at < $1 OR (status = 'claimed' AND claimed_at < $1) ORDER BY id LIMIT $2)`,
        [before(MAIL_KEEP_DAYS)],
      );
      const boots = await loop(
        `DELETE FROM instance_boots WHERE id IN (
           SELECT b.id FROM instance_boots b WHERE b.started_at < $1
             AND EXISTS (SELECT 1 FROM instance_boots n WHERE n.instance_id = b.instance_id AND n.id > b.id)
           ORDER BY b.id LIMIT $2)`,
        [before(BOOT_KEEP_DAYS)],
      );
      return { idempotencyKeys, mails, boots };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    client.release();
  }
}
