import type { Redis } from 'ioredis';
import { redisOr, type GameRedis } from '../redis.ts';
import { withTx, type Pool } from '../db.ts';
import { AppError, badRequest, conflict, notFound } from '../errors.ts';
import { idempotent } from '../idempotency.ts';
import { addItem, addMeso, lockCharacters, MAX_MESO } from './wallet.ts';

/** 판매 수수료 5%. 판매자가 받는 금액에서 뗀다(메소 회수 장치). */
export const FEE_PERCENT = 5;
/** 한 캐릭터가 동시에 열어 둘 수 있는 매물 수. 매물을 창고처럼 쓰거나 목록을 도배하는 것을 막는다. */
export const MAX_OPEN_LISTINGS = 50;
const PRICE_CACHE_TTL_SEC = 5;
/** 변경 번호를 기억하는 시간. 최저가를 읽는 쿼리의 최대 시간(10초)보다 길어야 한다. */
const PRICE_VERSION_TTL_SEC = 60;

const priceKey = (region: string, itemCode: number) => `market:price:${region}:${itemCode}`;
const priceVersionKey = (region: string, itemCode: number) => `${priceKey(region, itemCode)}:version`;

/** 수수료는 정수로만 계산한다(내림). 실수 곱셈은 큰 금액에서 1메소씩 어긋날 수 있다. */
export const feeOf = (total: number): number => Number((BigInt(total) * BigInt(FEE_PERCENT)) / 100n);

/**
 * 최저가 캐시를 지우고 변경 번호를 올린다. 번호는 지금 DB 를 읽고 있는 조회가 옛 값을 뒤늦게 넣지 못하게 한다.
 * 실패해도 된다. 캐시는 5초 뒤 스스로 만료되므로 지우지 못해도 금방 바로잡힌다.
 */
const dropPriceCache = (redis: Redis, region: string, itemCode: number) => {
  const version = priceVersionKey(region, itemCode);
  return redisOr(() => redis.multi().del(priceKey(region, itemCode)).incr(version).expire(version, PRICE_VERSION_TTL_SEC).exec(), null);
};

export interface Listing {
  id: number;
  region: string;
  sellerId: number;
  sellerName?: string;
  itemCode: number;
  quantity: number;
  unitPrice: number;
  status: string;
}

/**
 * 매물 등록. 등록하는 순간 아이템을 인벤토리에서 빼서 매물에 묶어 둔다.
 * 그래서 등록해 놓은 아이템을 다른 곳에 또 쓰는 일이 생기지 않는다.
 */
export async function createListing(
  pool: Pool, redis: Redis, idemKey: string,
  input: { sellerId: number; itemCode: number; quantity: number; unitPrice: number },
): Promise<Listing> {
  if (input.quantity <= 0 || input.unitPrice <= 0) throw badRequest('INVALID_AMOUNT');
  // 총액이 메소 상한을 넘는 매물은 아무도 살 수 없고, 계산이 정확한 범위도 벗어난다.
  if (BigInt(input.unitPrice) * BigInt(input.quantity) > BigInt(MAX_MESO)) throw badRequest('PRICE_TOO_HIGH');
  const listing = await withTx(pool, (tx) => idempotent(tx, idemKey, 'market.create', input, async () => {
    const chars = await lockCharacters(tx, [input.sellerId]);
    const seller = chars.get(input.sellerId)!;
    if (seller.restricted) throw new AppError(403, 'MARKET_RESTRICTED');
    // 판매자 행을 잠근 뒤에 세므로, 동시에 여러 건을 등록해도 제한을 넘지 못한다.
    const open = await tx.query(`SELECT count(*)::int AS n FROM market_listings WHERE seller_id = $1 AND status = 'open'`, [seller.id]);
    if (open.rows[0].n >= MAX_OPEN_LISTINGS) throw conflict('TOO_MANY_LISTINGS');
    const res = await tx.query(
      `INSERT INTO market_listings (region, seller_id, item_code, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [seller.region, seller.id, input.itemCode, input.quantity, input.unitPrice],
    );
    const id = res.rows[0].id as number;
    await addItem(tx, seller.id, input.itemCode, -input.quantity, 'market_escrow', id);
    return { id, region: seller.region, sellerId: seller.id, itemCode: input.itemCode, quantity: input.quantity, unitPrice: input.unitPrice, status: 'open' };
  }));
  await dropPriceCache(redis, listing.region, listing.itemCode);
  return listing;
}

export interface BuyResult {
  listingId: number;
  itemCode: number;
  quantity: number;
  paid: number;
  fee: number;
}

/**
 * 매물 구매. 같은 매물에 구매 요청이 동시에 여러 개 와도 한 명만 성공한다.
 *
 * 잠금 순서는 항상 [매물 → 캐릭터(id 오름차순)] 이다.
 * 1. 매물 행을 FOR UPDATE 로 잠근다. 늦게 온 요청은 여기서 기다렸다가 status = 'sold' 를 보고 실패한다.
 * 2. 구매자와 판매자를 함께 잠그고 메소를 옮긴다.
 * 3. 메소 차감, 아이템 지급, 매물 상태 변경, 원장 기록이 한 트랜잭션이라 중간에 죽어도 절반만 반영되지 않는다.
 */
export async function buyListing(pool: Pool, redis: Redis, idemKey: string, listingId: number, buyerId: number): Promise<BuyResult> {
  let region = '';
  const result = await withTx(pool, (tx) => idempotent(tx, idemKey, 'market.buy', { listingId, buyerId }, async () => {
    const res = await tx.query('SELECT * FROM market_listings WHERE id = $1 FOR UPDATE', [listingId]);
    const l = res.rows[0];
    if (!l) throw notFound('listing');
    if (l.status !== 'open') throw conflict('LISTING_CLOSED');
    if (l.seller_id === buyerId) throw badRequest('CANNOT_BUY_OWN_LISTING');

    const chars = await lockCharacters(tx, [buyerId, l.seller_id]);
    const buyer = chars.get(buyerId)!;
    if (buyer.region !== l.region) throw badRequest('REGION_MISMATCH');
    if (buyer.restricted) throw new AppError(403, 'MARKET_RESTRICTED');
    // 제한되기 전에 올려 둔 매물도 팔리면 안 된다. 판매자가 취소해 아이템을 돌려받는 것은 된다.
    if (chars.get(l.seller_id)!.restricted) throw new AppError(403, 'SELLER_RESTRICTED');

    const total = l.unit_price * l.quantity;
    const fee = feeOf(total);
    await addMeso(tx, buyerId, -total, 'market_buy', l.id);
    await addMeso(tx, l.seller_id, total - fee, 'market_sell', l.id);
    await addItem(tx, buyerId, l.item_code, l.quantity, 'market_buy', l.id);
    await tx.query(
      `UPDATE market_listings SET status = 'sold', buyer_id = $2, fee = $3, closed_at = now() WHERE id = $1`,
      [l.id, buyerId, fee],
    );
    region = l.region;
    return { listingId: l.id, itemCode: l.item_code, quantity: l.quantity, paid: total, fee };
  }));
  if (region) await dropPriceCache(redis, region, result.itemCode);
  return result;
}

/**
 * 등록 취소. 묶어 둔 아이템을 판매자에게 돌려준다.
 * 이미 취소된 매물을 다시 취소하면 아무것도 하지 않고 성공으로 답한다(응답을 못 받아 다시 보낸 경우).
 */
export async function cancelListing(pool: Pool, redis: Redis, listingId: number, sellerId: number): Promise<void> {
  const l = await withTx(pool, async (tx) => {
    const res = await tx.query('SELECT * FROM market_listings WHERE id = $1 FOR UPDATE', [listingId]);
    const row = res.rows[0];
    if (!row) throw notFound('listing');
    if (row.seller_id !== sellerId) throw new AppError(403, 'NOT_OWNER');
    if (row.status === 'cancelled') return row;
    if (row.status !== 'open') throw conflict('LISTING_CLOSED');
    await lockCharacters(tx, [sellerId]);
    await addItem(tx, sellerId, row.item_code, row.quantity, 'market_cancel', row.id);
    await tx.query(`UPDATE market_listings SET status = 'cancelled', closed_at = now() WHERE id = $1`, [listingId]);
    return row;
  });
  await dropPriceCache(redis, l.region, l.item_code);
}

/** 가격순 매물 목록. 거래가 제한된 판매자의 매물은 살 수 없으므로 보여 주지 않는다. */
export async function searchListings(pool: Pool, region: string, itemCode: number, limit = 20): Promise<Listing[]> {
  const res = await pool.query(
    `SELECT m.id, m.region, m.seller_id, COALESCE(c.display_name, c.name) AS seller_name, m.item_code, m.quantity, m.unit_price, m.status
     FROM market_listings m JOIN characters c ON c.id = m.seller_id
     WHERE m.region = $1 AND m.item_code = $2 AND m.status = 'open' AND NOT c.restricted
     ORDER BY m.unit_price, m.id LIMIT $3`,
    [region, itemCode, Math.min(limit, 100)],
  );
  return res.rows.map((r) => ({
    id: r.id, region: r.region, sellerId: r.seller_id, sellerName: r.seller_name, itemCode: r.item_code,
    quantity: r.quantity, unitPrice: r.unit_price, status: r.status,
  }));
}

/**
 * 최저가 조회. 사냥 중 아이템 툴팁처럼 자주 불리는 조회라 Redis 에 5초간 캐싱한다.
 * 매물이 등록/판매/취소되면 캐시를 지우고, 그 전에 읽기 시작한 조회의 값은 캐시에 넣지 않는다(price_cache_set.lua).
 * 그래서 캐시가 틀릴 수 있는 시간은 커밋과 삭제 사이의 짧은 순간뿐이다.
 * 실제 구매는 항상 PostgreSQL 의 매물 행을 보고 처리하므로 캐시가 틀려도 돈은 틀리지 않는다.
 */
export async function lowestPrice(pool: Pool, redis: GameRedis, region: string, itemCode: number): Promise<{ price: number | null; cached: boolean }> {
  const key = priceKey(region, itemCode);
  // Redis 가 죽어 있으면 캐시 없이 PostgreSQL 에서 바로 읽는다.
  const versionKey = priceVersionKey(region, itemCode);
  const [hit = null, version = null] = await redisOr(() => redis.mget(key, versionKey), []);
  if (hit !== null) return { price: hit === 'none' ? null : Number(hit), cached: true };
  const res = await pool.query(
    `SELECT m.unit_price AS price FROM market_listings m JOIN characters c ON c.id = m.seller_id
     WHERE m.region = $1 AND m.item_code = $2 AND m.status = 'open' AND NOT c.restricted
     ORDER BY m.unit_price LIMIT 1`,
    [region, itemCode],
  );
  const price = (res.rows[0]?.price ?? null) as number | null;
  await redisOr(() => redis.priceCacheSet(key, versionKey, version ?? '0', price === null ? 'none' : String(price), PRICE_CACHE_TTL_SEC), 0);
  return { price, cached: false };
}

/** 시세 요약에 넣는 최근 거래 수. 기간이 아니라 건수로 끊어, 거래가 많은 아이템도 읽는 양이 같다. */
const PRICE_SAMPLE = 50;

export interface PriceHistory {
  /** 최근 거래 50건의 개당 가격. 거래가 없으면 null. 평균은 팔린 개수를 반영하고 내림한다. */
  average: number | null;
  low: number | null;
  high: number | null;
  trades: { quantity: number; unitPrice: number; minutesAgo: number }[];
}

/**
 * 한 아이템의 최근 거래와 가격 요약. 누가 사고팔았는지는 담지 않는다.
 * 시각은 몇 분 전인지로 준다. MSW 의 JSON 해석이 날짜 문자열에서 실패하기 때문이다(docs/adr/0015).
 */
export async function priceHistory(pool: Pool, region: string, itemCode: number, limit = 12): Promise<PriceHistory> {
  const res = await pool.query(
    `SELECT quantity, unit_price, floor(extract(epoch FROM now() - closed_at) / 60)::int AS minutes_ago
     FROM market_listings WHERE region = $1 AND item_code = $2 AND status = 'sold'
     ORDER BY closed_at DESC LIMIT ${PRICE_SAMPLE}`,
    [region, itemCode],
  );
  const all = res.rows.map((r) => ({ quantity: r.quantity as number, unitPrice: r.unit_price as number, minutesAgo: Math.max(0, r.minutes_ago as number) }));
  if (all.length === 0) return { average: null, low: null, high: null, trades: [] };
  // 가격과 수량을 곱해 더하면 정확한 범위를 넘을 수 있어 정수(BigInt)로 계산한다.
  const total = all.reduce((sum, t) => sum + BigInt(t.unitPrice) * BigInt(t.quantity), 0n);
  const count = all.reduce((sum, t) => sum + BigInt(t.quantity), 0n);
  const prices = all.map((t) => t.unitPrice);
  return { average: Number(total / count), low: Math.min(...prices), high: Math.max(...prices), trades: all.slice(0, limit) };
}

export interface MyTrades {
  open: { id: number; itemCode: number; quantity: number; unitPrice: number }[];
  /** amount 는 실제로 오간 메소다. 판매는 수수료를 뺀 금액, 구매는 낸 금액. */
  done: { id: number; kind: 'sold' | 'bought'; itemCode: number; quantity: number; unitPrice: number; amount: number; minutesAgo: number }[];
}

/** 내가 올려 둔 매물과 최근에 끝난 거래(판 것과 산 것). */
export async function myTrades(pool: Pool, characterId: number, max = 8): Promise<MyTrades> {
  const limit = Math.min(max, 100);
  // 판 것과 산 것은 서로 다른 인덱스로 읽으므로 따로 limit 건씩 가져와 합친다.
  const done = (column: 'seller_id' | 'buyer_id', kind: string) =>
    `(SELECT id, '${kind}' AS kind, item_code, quantity, unit_price, fee, closed_at
      FROM market_listings WHERE ${column} = $1 AND status = 'sold' ORDER BY closed_at DESC LIMIT $2)`;
  const [open, closed] = await Promise.all([
    pool.query(
      `SELECT id, item_code, quantity, unit_price FROM market_listings
       WHERE seller_id = $1 AND status = 'open' ORDER BY id DESC LIMIT $2`,
      [characterId, limit],
    ),
    pool.query(
      `SELECT *, floor(extract(epoch FROM now() - closed_at) / 60)::int AS minutes_ago
       FROM (${done('seller_id', 'sold')} UNION ALL ${done('buyer_id', 'bought')}) t
       ORDER BY closed_at DESC, id DESC LIMIT $2`,
      [characterId, limit],
    ),
  ]);
  return {
    open: open.rows.map((r) => ({ id: r.id, itemCode: r.item_code, quantity: r.quantity, unitPrice: r.unit_price })),
    done: closed.rows.map((r) => {
      const total = r.unit_price * r.quantity;
      return {
        id: r.id, kind: r.kind, itemCode: r.item_code, quantity: r.quantity, unitPrice: r.unit_price,
        amount: r.kind === 'sold' ? total - r.fee : total, minutesAgo: Math.max(0, r.minutes_ago),
      };
    }),
  };
}
