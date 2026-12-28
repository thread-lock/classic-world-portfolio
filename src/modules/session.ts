import { randomUUID } from 'node:crypto';
import { withTx, type Pool } from '../db.ts';
import { characterState, type CharacterState } from './character.ts';
import { createCharacter } from './starter.ts';
import { execAll, type GameRedis } from '../redis.ts';
import { badRequest } from '../errors.ts';

/** 생존 신호가 이 시간 동안 없으면 접속이 끊긴 것으로 본다. */
export const SESSION_TTL_SEC = 90;
/** 한 번의 생존 신호에 담을 수 있는 최대 계정 수. 채널 정원보다 넉넉하게 잡는다. */
export const MAX_HEARTBEAT_SESSIONS = 500;

const sessionKey = (region: string, accountId: number) => `session:${region}:${accountId}`;
const channelPrefix = (region: string) => `channel:${region}:`;

export interface LoginOptions {
  /** 계정에 캐릭터가 없으면 이 이름으로 만든다. 월드 서버가 생성 요청을 따로 보내지 않아도 된다. */
  characterName?: string;
  /** 화면에 보여 줄 이름(닉네임). 로그인할 때마다 이 값으로 맞춘다. 겹쳐도 된다. */
  displayName?: string;
}

/** 로그인. 같은 계정의 세션은 항상 하나다. 이미 접속 중이면 그 접속을 밀어낸다. */
export async function login(pool: Pool, redis: GameRedis, region: string, externalId: string, channel: number, opts: LoginOptions = {}) {
  return (await acquire(pool, redis, region, externalId, channel, opts, true))!;
}

/**
 * 이미 접속 중이면 밀어내지 않고 null 을 돌려주는 로그인.
 *
 * 채널을 옮기면 새 채널의 로그인이 옛 채널의 "남은 보상 저장 → 로그아웃"보다 먼저 올 수 있다.
 * 그때 바로 밀어내면 저장되기 전의 옛 레벨이 보인다(늦게 저장된 보상도 더해지므로 잃지는 않는다). 월드 서버는 먼저 이쪽으로 시도하고,
 * null 이면 잠시 뒤 다시 한다. 몇 번을 해도 비지 않으면(옛 채널이 죽은 경우) 그때 밀어낸다.
 */
export async function loginIfFree(pool: Pool, redis: GameRedis, region: string, externalId: string, channel: number, opts: LoginOptions = {}) {
  return acquire(pool, redis, region, externalId, channel, opts, false);
}

async function acquire(pool: Pool, redis: GameRedis, region: string, externalId: string, channel: number, opts: LoginOptions, takeover: boolean) {
  const res = await pool.query(
    `INSERT INTO accounts (region, external_id) VALUES ($1, $2)
     ON CONFLICT (region, external_id) DO UPDATE SET external_id = EXCLUDED.external_id
     RETURNING id`,
    [region, externalId],
  );
  const accountId = res.rows[0].id as number;
  const token = randomUUID();
  const previous = await redis.sessionAcquire(
    sessionKey(region, accountId), channelPrefix(region),
    String(accountId), token, String(channel), SESSION_TTL_SEC, Date.now(), takeover ? 1 : 0,
  );
  if (previous?.[0] === 'busy') return null;
  // 월드 서버가 사냥 보상을 붙일 캐릭터를 바로 알 수 있게 같이 돌려준다.
  // 반드시 세션을 얻은 뒤에 읽는다. 그래야 옛 채널이 로그아웃 전에 저장한 값이 보인다.
  const readCharacters = () => pool.query('SELECT id FROM characters WHERE account_id = $1 ORDER BY id', [accountId]);
  let chars = await readCharacters();
  if (chars.rowCount === 0 && opts.characterName !== undefined) {
    // 이름이 이미 쓰이고 있으면 만들지 않고 빈 목록으로 답한다.
    await withTx(pool, (tx) => createCharacter(tx, accountId, opts.characterName!));
    chars = await readCharacters();
  }
  if (opts.displayName !== undefined) {
    const shown = [...opts.displayName.trim()].slice(0, 32).join('');
    if (shown !== '') {
      await pool.query('UPDATE characters SET display_name = $2 WHERE account_id = $1 AND display_name IS DISTINCT FROM $2', [accountId, shown]);
    }
  }
  // 사냥을 시작하는 데 필요한 것(장비, 스킬, 가방)까지 같이 준다. 월드 서버가 입장마다 요청을 한 번 더 쓰지 않게 한다.
  const states: CharacterState[] = [];
  for (const c of chars.rows) states.push(await characterState(pool, c.id));
  // 밀려난 접속은 그 채널의 다음 생존 신호 응답(expired)으로 알게 된다.
  return { accountId, token, kickedChannel: previous ? Number(previous[1]) : null, characters: states };
}

export interface SessionRef {
  accountId: number;
  token: string;
}

/**
 * 채널 단위 생존 신호. 월드 서버가 자기 채널의 접속자 전체를 한 번에 보낸다.
 * 반환값은 다른 곳에서 로그인해 밀려난 계정이다. 월드 서버는 이 유저들을 내보낸다.
 * 세션 기록이 아예 없으면(Redis 재시작, 신호가 오래 끊김) 밀려난 것이 아니므로 보고한 내용으로 되살린다.
 */
export async function heartbeat(redis: GameRedis, region: string, channel: number, sessions: SessionRef[]): Promise<number[]> {
  if (sessions.length > MAX_HEARTBEAT_SESSIONS) throw badRequest('INVALID_BATCH_SIZE');
  if (sessions.length === 0) return [];
  const keys = sessions.map((s) => sessionKey(region, s.accountId));
  const args = sessions.flatMap((s) => [String(s.accountId), s.token]);
  const expired = await redis.sessionHeartbeat(sessions.length + 1, channelPrefix(region), ...keys, SESSION_TTL_SEC, Date.now(), String(channel), ...args);
  return expired.map(Number);
}

export async function logout(redis: GameRedis, region: string, accountId: number, token: string): Promise<boolean> {
  return (await redis.sessionRelease(sessionKey(region, accountId), channelPrefix(region), String(accountId), token, SESSION_TTL_SEC)) === 1;
}

/** 여러 접속을 한 번에 로그아웃한다. 채널이 닫히거나 한꺼번에 나갈 때 유저마다 요청을 보내지 않게 한다. */
export async function logoutBatch(redis: GameRedis, region: string, sessions: SessionRef[]): Promise<number> {
  if (sessions.length === 0 || sessions.length > MAX_HEARTBEAT_SESSIONS) throw badRequest('INVALID_BATCH_SIZE');
  const released = await Promise.all(sessions.map((s) => logout(redis, region, s.accountId, s.token)));
  return released.filter(Boolean).length;
}

/** 채널별 현재 인원. 유저가 한산한 채널을 고르거나, 운영에서 채널 증설을 판단할 때 쓴다. */
export async function channelPopulation(redis: GameRedis, region: string, channelCount: number): Promise<{ channel: number; players: number }[]> {
  const alive = Date.now() - SESSION_TTL_SEC * 1000;
  const pipe = redis.pipeline();
  for (let ch = 1; ch <= channelCount; ch++) {
    pipe.zremrangebyscore(channelPrefix(region) + ch, 0, alive);
    pipe.zcard(channelPrefix(region) + ch);
  }
  const out = await execAll(pipe);
  return Array.from({ length: channelCount }, (_, i) => ({ channel: i + 1, players: Number(out[i * 2 + 1]) }));
}
