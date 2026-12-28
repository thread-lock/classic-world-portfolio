import { randomUUID } from 'node:crypto';
import { withTx, type Pool } from '../db.ts';
import { idempotent } from '../idempotency.ts';
import { redisOr, type GameRedis } from '../redis.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { addItem, addMeso, checkAttachment, lockCharacters, MAX_MESO } from './wallet.ts';

const MAX_KEEP_DAYS = 365;

export interface MailInput {
  characterId: number;
  title: string;
  meso?: number;
  itemCode?: number;
  quantity?: number;
  /** 보관 기한(일). 지나면 수령할 수 없다. */
  keepDays?: number;
}

/** 우편 발송. 응답을 못 받아 같은 키로 다시 보내도 한 통만 간다. */
export async function sendMail(pool: Pool, idemKey: string, m: MailInput): Promise<number> {
  const meso = m.meso ?? 0;
  const quantity = m.quantity ?? 0;
  const keepDays = m.keepDays ?? 30;
  if (meso < 0 || meso > MAX_MESO) throw badRequest('INVALID_MESO');
  checkAttachment(m.itemCode, quantity);
  if (keepDays < 1 || keepDays > MAX_KEEP_DAYS) throw badRequest('INVALID_KEEP_DAYS');
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'mail.send', { ...m, meso, quantity, keepDays }, async () => {
    const res = await tx.query(
      `INSERT INTO mails (character_id, title, meso, item_code, quantity, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id`,
      [m.characterId, m.title, meso, m.itemCode ?? null, quantity, keepDays],
    );
    return res.rows[0].id as number;
  }));
}

/** 받을 수 있는 우편을 번호순으로 limit 통까지. afterId 보다 큰 번호부터 읽는다(이어 받기). */
// 만료 시각은 날짜 문자열이 아니라 숫자(초 단위 시각, 남은 일수)로 준다.
// MSW 의 JSONDecode 는 응답에 날짜 형식 문자열이 있으면 해석에 실패한다(Maker 에서 확인: UnknownToken(…/Date)).
export async function listMails(pool: Pool, characterId: number, limit = 50, afterId = 0) {
  const res = await pool.query(
    `SELECT id, title, meso, item_code, quantity, status,
            floor(extract(epoch FROM expires_at))::float8 AS expires_at_unix,
            ceil(extract(epoch FROM expires_at - now()) / 86400)::int AS days_left
     FROM mails
     WHERE character_id = $1 AND status = 'unread' AND id > $2 AND expires_at > now() ORDER BY id LIMIT $3`,
    [characterId, afterId, Math.min(Math.max(limit, 1), 100)],
  );
  return res.rows;
}

/**
 * 우편 첨부 수령. 수령 버튼을 연타하거나 패킷을 여러 번 보내도 한 번만 지급된다.
 *
 * 방어를 두 겹으로 둔다.
 * 1. Redis 문지기: 같은 우편을 처리 중인 요청이 있으면 DB 에 가기 전에 거절한다. 연타로 DB 에 부하가 몰리는 것을 막는 용도.
 * 2. PostgreSQL 조건부 UPDATE: status = 'unread' 인 행만 'claimed' 로 바꾼다. 바뀐 행이 없으면 이미 수령된 것이다.
 *    Redis 가 죽거나 문지기가 만료되어도 이 조건 때문에 중복 지급은 일어나지 않는다. 실제 보장은 이쪽이 한다.
 */
export async function claimMail(pool: Pool, redis: GameRedis, mailId: number, characterId: number) {
  const guardKey = `mail:claim:${mailId}`;
  const owner = randomUUID();
  // Redis 가 죽어 있으면 문지기 없이 통과시킨다. 중복 지급은 아래 조건부 UPDATE 가 막는다.
  if ((await redisOr(() => redis.claimGuard(guardKey, owner, 10), 1)) === 0) throw conflict('MAIL_CLAIM_IN_PROGRESS');
  try {
    return await withTx(pool, async (tx) => {
      await lockCharacters(tx, [characterId]);
      const res = await tx.query(
        `UPDATE mails SET status = 'claimed', claimed_at = now()
         WHERE id = $1 AND character_id = $2 AND status = 'unread' AND expires_at > now()
         RETURNING meso, item_code, quantity`,
        [mailId, characterId],
      );
      const mail = res.rows[0];
      if (!mail) {
        const exists = await tx.query('SELECT status FROM mails WHERE id = $1 AND character_id = $2', [mailId, characterId]);
        if (exists.rowCount === 0) throw notFound('mail');
        throw conflict(exists.rows[0].status === 'claimed' ? 'MAIL_ALREADY_CLAIMED' : 'MAIL_EXPIRED');
      }
      await addMeso(tx, characterId, mail.meso, 'mail_claim', mailId);
      if (mail.item_code !== null) await addItem(tx, characterId, mail.item_code, mail.quantity, 'mail_claim', mailId);
      return { mailId, meso: mail.meso as number, itemCode: mail.item_code as number | null, quantity: mail.quantity as number };
    });
  } finally {
    await redisOr(() => redis.releaseGuard(guardKey, owner), 0);
  }
}
