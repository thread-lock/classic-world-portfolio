import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { isDbDown, withTx, type Pool } from './db.ts';
import { isRedisDown, redisOr, type GameRedis } from './redis.ts';
import { AppError, badRequest, notFound } from './errors.ts';
import * as session from './modules/session.ts';
import * as market from './modules/market.ts';
import * as mail from './modules/mail.ts';
import * as ranking from './modules/ranking.ts';
import * as boss from './modules/boss.ts';
import * as audit from './modules/audit.ts';
import * as equipment from './modules/equipment.ts';
import * as progression from './modules/progression.ts';
import { characterState } from './modules/character.ts';
import { createCharacter } from './modules/starter.ts';
import { applyGrantBatch, type Grant } from './modules/grant.ts';
import { purgeExpired } from './modules/maintenance.ts';
import { createMetrics } from './metrics.ts';

export interface AppDeps {
  pool: Pool;
  redis: GameRedis;
  /** 월드 서버만 아는 키. 이 API 는 유저 클라이언트가 아니라 월드 서버가 호출한다. */
  serverKey: string;
  /**
   * 교체하기 전의 서버 키. 키를 바꿀 때 월드에 새 키를 넣어 출시하는 동안 두 키를 모두 받는다.
   * 출시가 끝나면 비운다.
   */
  previousServerKey?: string;
  /**
   * 운영 도구만 아는 키. 운영 기능(마감, 삭제, 거래 제한, 대사, 지표)은 이 키로만 받는다.
   * 서버 키는 월드에 들어 있어서 새어 나갈 수 있는 범위가 넓다. 없으면 운영 기능도 서버 키로 받는다(로컬 개발용).
   */
  adminKey?: string;
  channelCount?: number;
  /** 기록 설정. 서버로 실행할 때 켠다. 테스트에서는 끈다. */
  logger?: FastifyServerOptions['logger'];
}

type Obj = Record<string, unknown>;

/** 정수만 받는다. 숫자이거나, 주소에서 온 숫자 문자열이어야 한다. Number(null) 이 0 이 되는 식의 변환을 막는다. */
const int = (v: unknown, name: string): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n)) throw badRequest(`INVALID_${name.toUpperCase()}`);
  return n;
};
const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 64 || v.includes('\0')) throw badRequest(`INVALID_${name.toUpperCase()}`);
  return v;
};
/** 배열의 각 항목이 객체인지 확인한다. */
const objects = (v: unknown, name: string): Obj[] => {
  if (!Array.isArray(v) || v.some((e) => e === null || typeof e !== 'object')) throw badRequest(`INVALID_${name.toUpperCase()}`);
  return v as Obj[];
};
const sessionRefs = (v: unknown): session.SessionRef[] =>
  objects(v, 'sessions').map((s) => ({ accountId: int(s.accountId, 'account_id'), token: str(s.token, 'token') }));
/** 목록 조회 개수. 0 이나 음수를 그대로 넘기면 Redis 는 전체 목록을 돌려주고 PostgreSQL 은 오류를 낸다. */
const limitOf = (v: unknown, fallback: number): number => {
  if (v === undefined) return fallback;
  const n = int(v, 'limit');
  if (n < 1) throw badRequest('INVALID_LIMIT');
  return Math.min(n, 100);
};
const idemKey = (req: FastifyRequest): string => str(req.headers['idempotency-key'], 'idempotency_key');

/** DB 가 '받을 수 없는 값'이라고 거절한 오류: 제약 위반(23514)과 값 형식·범위 오류(22로 시작하는 코드). */
const isInvalidValue = (err: unknown): boolean => {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && (code === '23514' || /^22[0-9A-Z]{3}$/.test(code));
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const { pool, redis } = deps;
  const channelCount = deps.channelCount ?? 20;
  // 요청마다 남기는 기록은 끄고(양이 많다) 오류와 경고만 남긴다.
  const app = Fastify({ logger: deps.logger ?? false, logController: new LogController({ disableRequestLogging: true }) });
  const channelOf = (v: unknown): number => {
    const ch = int(v, 'channel');
    if (ch < 1 || ch > channelCount) throw badRequest('INVALID_CHANNEL');
    return ch;
  };

  // 종료를 시작한 뒤에 끝나는 요청은 연결도 같이 닫게 한다. 이 표시가 없으면 답을 받은 쪽이 연결을 붙잡고 있는
  // 동안(기본 72초) 서버가 끝나지 않아, 배포 도구가 강제로 종료하게 된다.
  let closing = false;
  app.addHook('preClose', async () => { closing = true; });
  app.addHook('onSend', async (_req, reply) => { if (closing) reply.header('connection', 'close'); });

  // 본문이 없거나 객체가 아닌 요청이 처리 코드까지 가서 500 이 되지 않게 한다.
  app.addHook('preValidation', async (req) => {
    if (req.method !== 'POST') return;
    if (req.body === undefined || req.body === null) req.body = {};
    else if (typeof req.body !== 'object' || Array.isArray(req.body)) throw badRequest('INVALID_BODY');
  });

  // 키 비교에 걸리는 시간이 '몇 글자까지 맞았는지'에 따라 달라지지 않게, 해시끼리 고정 시간으로 비교한다.
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const serverKeys = [deps.serverKey, deps.previousServerKey].filter((k): k is string => typeof k === 'string' && k !== '').map(digest);
  const adminKeys = deps.adminKey ? [digest(deps.adminKey)] : serverKeys;
  // 주소 문자열이 아니라 찾아낸 경로의 모양으로 판단한다. 주소를 비틀어 적어도 다른 쪽 키로 들어올 수 없다.
  const isAdminRoute = (route: string | undefined) =>
    route !== undefined && (route.startsWith('/v1/admin/') || route === '/v1/characters/:id/restriction' || route === '/metrics');

  app.addHook('onRequest', async (req) => {
    if (req.url === '/health') return;
    const given = req.headers['x-server-key'];
    if (typeof given !== 'string') throw new AppError(401, 'UNAUTHORIZED');
    const mine = digest(given);
    // 맞는 키를 찾아도 끝까지 비교한다. 몇 번째 키와 맞았는지가 걸린 시간으로 드러나지 않게 한다.
    let ok = false;
    for (const key of isAdminRoute(req.routeOptions.url) ? adminKeys : serverKeys) if (timingSafeEqual(mine, key)) ok = true;
    if (!ok) throw new AppError(401, 'UNAUTHORIZED');
  });

  const metrics = createMetrics(app, pool);
  app.get('/metrics', async (_req, reply) => reply.type('text/plain; version=0.0.4').send(metrics.render()));

  // MSW 의 HTTP 함수는 상태 코드를 돌려주지 않고, 2xx 가 아니면 본문도 비워서 준다. 그대로면 월드 서버는
  // '잔액 부족'과 '응답 없음'을 구분하지 못해 유저에게 이유를 알려 줄 수 없다. 월드 서버가 x-error-in-body 헤더를 붙여 보내면
  // 업무 오류(4xx)를 200 응답의 { error } 로 준다. 인증 실패(401)와 서버 쪽 장애(5xx)는 그대로 둔다. 다시 시도해야 하는 상태이기 때문이다.
  const refuse = (req: FastifyRequest, reply: FastifyReply, status: number, code: string) =>
    reply.status(req.headers['x-error-in-body'] === '1' && status !== 401 ? 200 : status).send({ error: code });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return refuse(req, reply, err.status, err.code);
    const e = err as { statusCode?: number; code?: string };
    if (e.statusCode && e.statusCode < 500) return refuse(req, reply, e.statusCode, 'BAD_REQUEST');
    if (e.code === '23505') return refuse(req, reply, 409, 'DUPLICATE'); // unique_violation
    if (e.code === '23503') return refuse(req, reply, 404, 'NOT_FOUND'); // foreign_key_violation: 없는 캐릭터 등
    if (isInvalidValue(err)) return refuse(req, reply, 400, 'INVALID_VALUE');
    // 세션, 랭킹처럼 Redis 가 곧 데이터인 기능은 대신할 곳이 없다. 잠시 뒤 다시 시도하라는 뜻으로 503 을 준다.
    if (isRedisDown(err)) {
      app.log.warn({ route: req.routeOptions.url, reason: (err as Error).message }, 'redis unavailable');
      return reply.status(503).send({ error: 'REDIS_UNAVAILABLE' });
    }
    if (isDbDown(err)) {
      app.log.error({ route: req.routeOptions.url, reason: (err as Error).message }, 'postgres unavailable');
      return reply.status(503).send({ error: 'DB_UNAVAILABLE' });
    }
    app.log.error({ err, route: req.routeOptions.url }, 'unhandled error');
    return reply.status(500).send({ error: 'INTERNAL' });
  });

  /** 캐릭터별 거래소 요청 제한: 최대 10회 연속, 초당 2회씩 충전. 매크로성 반복 요청을 걸러낸다. */
  const limitMarket = async (characterId: number) => {
    // Redis 가 죽어 있으면 제한 없이 통과시킨다. 제한은 부하를 줄이는 장치일 뿐이고, 정합성은 PostgreSQL 이 지킨다.
    const [allowed] = await redisOr(() => redis.tokenBucket(`rl:market:${characterId}`, 10, 2, 1), [1, 0] as [number, number]);
    if (allowed === 0) throw new AppError(429, 'RATE_LIMITED');
  };

  app.get('/health', async () => {
    // PostgreSQL 이 없으면 아무 기능도 못 하므로 실패(503)로 답한다.
    // Redis 는 없어도 거래소와 우편이 동작하므로 상태만 알린다. 여기서 실패로 답하면 멀쩡한 서버가 관리 도구에 의해 내려간다.
    await pool.query('SELECT 1');
    return { ok: true, redis: await redisOr(async () => (await redis.ping()) === 'PONG', false) };
  });

  // ---- 세션 / 채널 ----
  app.post('/v1/sessions/login', async (req) => {
    const b = req.body as Obj;
    const login = b.takeover === false ? session.loginIfFree : session.login;
    const result = await login(pool, redis, str(b.region, 'region'), str(b.externalId, 'external_id'), channelOf(b.channel), {
      characterName: b.characterName === undefined ? undefined : str(b.characterName, 'character_name'),
      displayName: b.displayName === undefined ? undefined : str(b.displayName, 'display_name'),
    });
    return result ?? { busy: true };
  });
  app.post('/v1/sessions/heartbeat', async (req) => {
    const b = req.body as Obj;
    return { expired: await session.heartbeat(redis, str(b.region, 'region'), channelOf(b.channel), sessionRefs(b.sessions)) };
  });
  app.post('/v1/sessions/logout', async (req) => {
    const b = req.body as Obj;
    return { released: await session.logout(redis, str(b.region, 'region'), int(b.accountId, 'account_id'), str(b.token, 'token')) };
  });
  app.post('/v1/sessions/logout/batch', async (req) => {
    const b = req.body as Obj;
    return { released: await session.logoutBatch(redis, str(b.region, 'region'), sessionRefs(b.sessions)) };
  });
  app.get('/v1/regions/:region/channels', async (req) => {
    const { region } = req.params as { region: string };
    return session.channelPopulation(redis, str(region, 'region'), channelCount);
  });

  // 월드 서버가 시작할 때 한 번 호출해 시작값을 받는다. 묶음 번호(채널-시작값-순번)에 들어간다.
  // DB 가 번호를 매기므로 같은 채널이 몇 번을 재시작해도, 여러 채널이 동시에 시작해도 겹치지 않는다.
  app.post('/v1/instances/boot', async (req) => {
    const b = req.body as Obj;
    const res = await pool.query('INSERT INTO instance_boots (instance_id) VALUES ($1) RETURNING id', [str(b.instanceId, 'instance_id')]);
    return { bootId: String(res.rows[0].id) };
  });

  // ---- 캐릭터 ----
  app.post('/v1/characters', async (req, reply) => {
    const b = req.body as Obj;
    const accountId = int(b.accountId, 'account_id');
    const name = str(b.name, 'name');
    const created = await withTx(pool, async (tx) => {
      if ((await tx.query('SELECT 1 FROM accounts WHERE id = $1', [accountId])).rowCount === 0) throw notFound('account');
      return createCharacter(tx, accountId, name);
    });
    if (created === null) throw new AppError(409, 'DUPLICATE');
    return reply.status(201).send(created);
  });
  app.get('/v1/characters/:id', async (req) => {
    return characterState(pool, int((req.params as { id: string }).id, 'id'));
  });

  // ---- 성장: 장비, 상점, 퀘스트, 전직, 스킬 ----
  // 모두 바뀐 뒤의 캐릭터 전체를 답으로 준다(character.ts).
  const me = (req: FastifyRequest) => int((req.params as { id: string }).id, 'id');
  const questOf = (req: FastifyRequest) => int((req.params as { questId: string }).questId, 'quest_id');
  app.post('/v1/characters/:id/equip', async (req) => equipment.equip(pool, me(req), int((req.body as Obj).equipId, 'equip_id')));
  app.post('/v1/characters/:id/unequip', async (req) => equipment.unequip(pool, me(req), int((req.body as Obj).equipId, 'equip_id')));
  app.post('/v1/characters/:id/enhance', async (req) => {
    const b = req.body as Obj;
    return equipment.enhance(pool, idemKey(req), me(req), int(b.equipId, 'equip_id'), int(b.scrollCode, 'scroll_code'));
  });
  app.post('/v1/characters/:id/shop/buy', async (req) => {
    const b = req.body as Obj;
    return progression.shopBuy(pool, idemKey(req), me(req), int(b.itemCode, 'item_code'), int(b.quantity, 'quantity'));
  });
  app.post('/v1/characters/:id/shop/sell', async (req) => {
    const b = req.body as Obj;
    if (b.equipId !== undefined) return progression.shopSellEquip(pool, idemKey(req), me(req), int(b.equipId, 'equip_id'));
    return progression.shopSell(pool, idemKey(req), me(req), int(b.itemCode, 'item_code'), int(b.quantity, 'quantity'));
  });
  app.post('/v1/characters/:id/quests/:questId/accept', async (req) => progression.acceptQuest(pool, me(req), questOf(req)));
  app.post('/v1/characters/:id/quests/:questId/complete', async (req) => progression.completeQuest(pool, redis, me(req), questOf(req)));
  app.post('/v1/characters/:id/job', async (req) => progression.advanceJob(pool, me(req), int((req.body as Obj).job, 'job')));
  app.post('/v1/characters/:id/skills', async (req) => progression.raiseSkill(pool, idemKey(req), me(req), int((req.body as Obj).skillCode, 'skill_code')));
  app.post('/v1/characters/:id/restriction', async (req) => {
    const id = int((req.params as { id: string }).id, 'id');
    // 빠졌거나 참/거짓이 아닌 값을 '해제'로 받아들이면 실수 한 번에 제한이 풀린다.
    const { restricted } = req.body as Obj;
    if (typeof restricted !== 'boolean') throw badRequest('INVALID_RESTRICTED');
    const res = await pool.query('UPDATE characters SET restricted = $2 WHERE id = $1', [id, restricted]);
    if (res.rowCount === 0) throw notFound('character');
    return { id, restricted };
  });

  // ---- 사냥 보상(드롭, 경험치) 일괄 반영 ----
  app.post('/v1/grants/batch', async (req) => {
    const b = req.body as Obj;
    try {
      const ref = { instanceId: str(b.instanceId, 'instance_id'), bootId: int(b.bootId, 'boot_id'), seq: int(b.seq, 'seq') };
      const grants: Grant[] = objects(b.grants, 'grants').map((g) => ({
        characterId: int(g.characterId, 'character_id'),
        meso: g.meso === undefined ? undefined : int(g.meso, 'meso'),
        exp: g.exp === undefined ? undefined : int(g.exp, 'exp'),
        itemCode: g.itemCode === undefined ? undefined : int(g.itemCode, 'item_code'),
        quantity: g.quantity === undefined ? undefined : int(g.quantity, 'quantity'),
        used: g.used === undefined ? undefined : int(g.used, 'used'),
      }));
      const result = await applyGrantBatch(pool, redis, ref, grants);
      if (result.skipped.length > 0 || result.mesoCapped.length > 0 || result.itemCapped.length > 0) {
        app.log.warn({ ...ref, skipped: result.skipped, mesoCapped: result.mesoCapped, itemCapped: result.itemCapped }, 'grants partially applied');
      }
      if (result.suspicious.length > 0) app.log.warn({ ...ref, suspicious: result.suspicious }, 'suspicious level jump');
      return result;
    } catch (err) {
      // 내용이 잘못된 묶음은 몇 번을 다시 보내도 결과가 같다. MSW 의 HTTP 함수는 상태 코드를 돌려주지 않아서
      // 월드 서버가 '일시적 실패'와 구분할 수 있도록, 이 경우만 200 응답의 rejected 로 알린다. 월드 서버는 이 묶음을 버린다(UNKNOWN_BOOT 만 예외).
      // 값 검사, 업무 오류, DB 의 값 제약에 걸린 것이 모두 여기에 해당한다. 하나라도 빠지면 그 묶음이 뒤의 보상을 막는다.
      const code = err instanceof AppError ? err.code : isInvalidValue(err) ? 'INVALID_VALUE' : null;
      if (code !== null) {
        app.log.warn({ instanceId: b.instanceId, bootId: b.bootId, seq: b.seq, code, grants: b.grants }, 'grant batch rejected');
        metrics.noteRejected('grants');
        return { applied: 0, skipped: [], mesoCapped: [], rejected: code };
      }
      throw err;
    }
  });

  // ---- 거래소 ----
  app.post('/v1/market/listings', async (req, reply) => {
    const b = req.body as Obj;
    const sellerId = int(b.sellerId, 'seller_id');
    await limitMarket(sellerId);
    const listing = await market.createListing(pool, redis, idemKey(req), {
      sellerId, itemCode: int(b.itemCode, 'item_code'), quantity: int(b.quantity, 'quantity'), unitPrice: int(b.unitPrice, 'unit_price'),
    });
    return reply.status(201).send(listing);
  });
  app.post('/v1/market/listings/:id/buy', async (req) => {
    const id = int((req.params as { id: string }).id, 'id');
    const buyerId = int((req.body as Obj).buyerId, 'buyer_id');
    await limitMarket(buyerId);
    return market.buyListing(pool, redis, idemKey(req), id, buyerId);
  });
  app.post('/v1/market/listings/:id/cancel', async (req) => {
    const id = int((req.params as { id: string }).id, 'id');
    await market.cancelListing(pool, redis, id, int((req.body as Obj).sellerId, 'seller_id'));
    return { ok: true };
  });
  app.get('/v1/market/listings', async (req) => {
    const q = req.query as Record<string, string>;
    return market.searchListings(pool, str(q.region, 'region'), int(q.itemCode, 'item_code'), limitOf(q.limit, 20));
  });
  app.get('/v1/market/price', async (req) => {
    const q = req.query as Record<string, string>;
    return market.lowestPrice(pool, redis, str(q.region, 'region'), int(q.itemCode, 'item_code'));
  });
  app.get('/v1/market/history', async (req) => {
    const q = req.query as Record<string, string>;
    return market.priceHistory(pool, str(q.region, 'region'), int(q.itemCode, 'item_code'), limitOf(q.limit, 12));
  });
  app.get('/v1/characters/:id/trades', async (req) => {
    const q = req.query as Record<string, string>;
    return market.myTrades(pool, int((req.params as { id: string }).id, 'id'), limitOf(q.limit, 8));
  });

  // ---- 우편 ----
  app.post('/v1/mails', async (req, reply) => {
    const b = req.body as Obj;
    const id = await mail.sendMail(pool, idemKey(req), {
      characterId: int(b.characterId, 'character_id'), title: str(b.title, 'title'),
      meso: b.meso === undefined ? 0 : int(b.meso, 'meso'),
      itemCode: b.itemCode === undefined ? undefined : int(b.itemCode, 'item_code'),
      quantity: b.quantity === undefined ? 0 : int(b.quantity, 'quantity'),
      keepDays: b.keepDays === undefined ? undefined : int(b.keepDays, 'keep_days'),
    });
    return reply.status(201).send({ id });
  });
  // 한 번에 limit 통까지. 더 있으면 마지막으로 받은 우편 번호를 afterId 로 넘겨 이어서 받는다.
  app.get('/v1/characters/:id/mails', async (req) => {
    const q = req.query as Record<string, string>;
    const afterId = q.afterId === undefined ? 0 : int(q.afterId, 'after_id');
    return mail.listMails(pool, int((req.params as { id: string }).id, 'id'), limitOf(q.limit, 50), afterId);
  });
  app.post('/v1/mails/:id/claim', async (req) => {
    const id = int((req.params as { id: string }).id, 'id');
    return mail.claimMail(pool, redis, id, int((req.body as Obj).characterId, 'character_id'));
  });

  // ---- 랭킹 ----
  app.get('/v1/rankings/level/:scope', async (req) => {
    const { scope } = req.params as { scope: string };
    const q = req.query as Record<string, string>;
    return ranking.topLevels(pool, redis, str(scope, 'scope'), limitOf(q.limit, 10));
  });
  app.get('/v1/rankings/level/:scope/characters/:id', async (req) => {
    const p = req.params as { scope: string; id: string };
    return { rank: await ranking.myLevelRank(redis, p.scope, int(p.id, 'id')) };
  });
  app.post('/v1/bosses/:bossId/damage', async (req) => {
    const bossId = int((req.params as { bossId: string }).bossId, 'boss_id');
    const b = req.body as Obj;
    try {
      const entries = objects(b.entries, 'entries').map((e) => ({ characterId: int(e.characterId, 'character_id'), damage: int(e.damage, 'damage') }));
      return await boss.reportBossDamage(pool, { region: str(b.region, 'region'), bossId, season: str(b.season, 'season'), source: str(b.source, 'source'), seq: int(b.seq, 'seq'), entries });
    } catch (err) {
      // 사냥 보상과 같은 이유로, 내용이 잘못된 보고만 200 응답의 rejected 로 알린다. 월드 서버는 이 보고를 버린다.
      // 오류 상태 코드로 답하면 월드 서버는 '응답 없음'과 구분하지 못해 같은 보고를 끝없이 다시 보내고, 뒤의 데미지가 전부 막힌다.
      const code = err instanceof AppError ? err.code : isInvalidValue(err) ? 'INVALID_VALUE' : null;
      if (code !== null) {
        app.log.warn({ bossId, source: b.source, seq: b.seq, code }, 'boss damage report rejected');
        metrics.noteRejected('boss');
        return { applied: false, skipped: [], rejected: code };
      }
      throw err;
    }
  });
  app.get('/v1/bosses/:bossId/ranking', async (req) => {
    const bossId = int((req.params as { bossId: string }).bossId, 'boss_id');
    const q = req.query as Record<string, string>;
    return boss.bossRankingWithNames(pool, str(q.region, 'region'), bossId, str(q.season, 'season'), limitOf(q.limit, 10));
  });

  // ---- 운영 / 감사 ----
  app.get('/v1/admin/audit/meso', async () => audit.findMesoMismatch(pool));
  app.get('/v1/admin/audit/item-flow', async (req) => {
    const q = req.query as Record<string, string>;
    return audit.traceItemFlow(pool, int(q.characterId, 'character_id'), int(q.itemCode, 'item_code'));
  });
  app.post('/v1/admin/bosses/:bossId/settle', async (req) => {
    const bossId = int((req.params as { bossId: string }).bossId, 'boss_id');
    const b = req.body as Obj;
    const tiers = objects(b.tiers, 'tiers').map((t) => ({
      fromRank: int(t.fromRank, 'from_rank'), toRank: int(t.toRank, 'to_rank'),
      meso: t.meso === undefined ? 0 : int(t.meso, 'meso'),
      itemCode: t.itemCode === undefined ? undefined : int(t.itemCode, 'item_code'),
      quantity: t.quantity === undefined ? 0 : int(t.quantity, 'quantity'),
    }));
    return boss.settleBoss(pool, {
      region: str(b.region, 'region'), bossId, season: str(b.season, 'season'), title: str(b.title, 'title'), tiers,
      keepDays: b.keepDays === undefined ? undefined : int(b.keepDays, 'keep_days'),
    });
  });
  app.post('/v1/admin/bosses/:bossId/purge', async (req) => {
    const bossId = int((req.params as { bossId: string }).bossId, 'boss_id');
    const b = req.body as Obj;
    return boss.purgeBossSeason(pool, str(b.region, 'region'), bossId, str(b.season, 'season'));
  });
  // 쌓이기만 하는 데이터(오래된 멱등 키, 지난 우편, 지난 시작 기록)를 지운다. 서버가 한 시간마다 스스로도 돌린다.
  app.post('/v1/admin/maintenance/purge', async () => purgeExpired(pool));
  app.post('/v1/admin/rankings/rebuild', async () => ({ rebuilt: await ranking.rebuildLevelRanking(pool, redis) }));

  return app;
}
