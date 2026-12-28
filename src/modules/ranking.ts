import type { Redis } from 'ioredis';
import type { Pool } from '../db.ts';
import { execAll, redisOr } from '../redis.ts';

const EXP_SCALE = 1e10; // 점수 = 레벨 * 1e10 + 경험치. 같은 레벨이면 경험치가 많은 쪽이 위.

const REBUILD_CHUNK = 1_000; // 랭킹을 다시 만들 때 한 번에 처리하는 캐릭터 수

const levelKey = (scope: string) => `rank:level:${scope}`; // scope: 지역 코드 또는 'global'

const score = (level: number, exp: number) => level * EXP_SCALE + Math.min(exp, EXP_SCALE - 1);

export interface LevelRow { id: number; region: string; level: number; exp: number }

/**
 * 저장이 끝난 레벨과 경험치를 랭킹 사본에 반영한다. 기준은 PostgreSQL 이고 Redis 정렬 집합은 조회용 사본이다.
 * - Redis 에 쓰지 못해도 저장은 이미 끝났으므로 실패로 돌리지 않는다. 빠진 사본은 rebuild 로 채운다.
 * - 두 채널이 같은 캐릭터를 거의 동시에 저장하면 사본 갱신의 순서가 저장 순서와 다를 수 있다.
 *   경험치는 줄지 않으므로 점수가 커질 때만 바꾼다(GT).
 */
export async function updateLevelRanking(redis: Redis, rows: LevelRow[]): Promise<void> {
  if (rows.length === 0) return;
  await redisOr(() => {
    const pipe = redis.pipeline();
    for (const c of rows) {
      const s = score(c.level, c.exp);
      pipe.zadd(levelKey(c.region), 'GT', s, String(c.id)).zadd(levelKey('global'), 'GT', s, String(c.id));
    }
    return pipe.exec();
  }, null);
}

export async function topLevels(pool: Pool, redis: Redis, scope: string, limit = 10) {
  const raw = await redis.zrevrange(levelKey(scope), 0, Math.min(limit, 100) - 1, 'WITHSCORES');
  const ids: number[] = [];
  for (let i = 0; i < raw.length; i += 2) ids.push(Number(raw[i]));
  if (ids.length === 0) return [];
  const res = await pool.query('SELECT id, COALESCE(display_name, name) AS name, region, level, job FROM characters WHERE id = ANY($1::bigint[])', [ids]);
  const byId = new Map(res.rows.map((r) => [r.id as number, r]));
  return ids.map((id, i) => ({ rank: i + 1, characterId: id, name: byId.get(id)?.name, region: byId.get(id)?.region, level: byId.get(id)?.level, job: byId.get(id)?.job }));
}

export async function myLevelRank(redis: Redis, scope: string, characterId: number): Promise<number | null> {
  const r = await redis.zrevrank(levelKey(scope), String(characterId));
  return r === null ? null : r + 1;
}

/**
 * Redis 랭킹이 비었을 때(장애, 재시작) PostgreSQL 에서 다시 만든다.
 * 목록을 읽은 뒤 쓰기 전에 새 경험치가 저장될 수 있으므로, 여기서도 점수가 커질 때만 바꾼다(GT).
 * 그래서 DB 에서 경험치를 직접 깎은 경우에는 랭킹 키를 먼저 지우고 실행해야 한다.
 * 나눠서 읽고 쓴다. 한꺼번에 보내면 명령 제한 시간(0.5초)을 넘겨, 다 넣고도 실패로 답하고 다른 요청까지 기다리게 한다.
 */
export async function rebuildLevelRanking(pool: Pool, redis: Redis): Promise<number> {
  let rebuilt = 0;
  let lastId = 0;
  for (;;) {
    const res = await pool.query('SELECT id, region, level, exp FROM characters WHERE id > $1 ORDER BY id LIMIT $2', [lastId, REBUILD_CHUNK]);
    if (res.rows.length === 0) return rebuilt;
    const pipe = redis.pipeline();
    for (const r of res.rows) {
      const s = score(r.level, r.exp);
      pipe.zadd(levelKey(r.region), 'GT', s, String(r.id));
      pipe.zadd(levelKey('global'), 'GT', s, String(r.id));
    }
    await execAll(pipe);
    rebuilt += res.rows.length;
    lastId = res.rows.at(-1).id;
  }
}
