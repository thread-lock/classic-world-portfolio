import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { applyGrantBatch, batchRef, headers, itemOf, makeCharacter, mesoOf, progressOf, setup, totalExp, SERVER_KEY, type Ctx } from './helpers.ts';
import { buildApp } from '../src/app.ts';
import { createRedis, waitForRedis } from '../src/redis.ts';
import { createPool, isDbDown, migrate, withTx } from '../src/db.ts';
import { MAX_MESO } from '../src/modules/wallet.ts';
import * as market from '../src/modules/market.ts';
import * as mail from '../src/modules/mail.ts';
import * as session from '../src/modules/session.ts';
import * as ranking from '../src/modules/ranking.ts';
import * as boss from '../src/modules/boss.ts';
import { addExp } from '../src/modules/exp.ts';
import { assertPortFree } from '../src/localinfra.ts';
import { findMesoMismatch, traceItemFlow } from '../src/modules/audit.ts';
import { AppError } from '../src/errors.ts';
import { start } from '../src/server.ts';

const ITEM = 2000000;
let ctx: Ctx;
let key = 0;
const idem = () => `k${++key}`;

const codeOf = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' && r.reason instanceof AppError ? r.reason.code : null);

before(async () => { ctx = await setup(54331); });
after(async () => { await ctx.stop(); });

describe('거래소', () => {
  test('구매하면 메소와 아이템이 옮겨지고 수수료 5%가 빠진다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 10 } });
    const buyer = await makeCharacter(ctx, { meso: 10_000 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 10, unitPrice: 100 });
    assert.equal(await itemOf(ctx, seller, ITEM), 0, '등록하면 아이템이 인벤토리에서 빠진다');

    const r = await market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer);
    assert.deepEqual({ paid: r.paid, fee: r.fee }, { paid: 1000, fee: 50 });
    assert.equal(await mesoOf(ctx, buyer), 9_000);
    assert.equal(await mesoOf(ctx, seller), 950);
    assert.equal(await itemOf(ctx, buyer, ITEM), 10);
  });

  test('한 매물에 50명이 동시에 구매해도 한 명만 성공한다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const buyers = await Promise.all(Array.from({ length: 50 }, () => makeCharacter(ctx, { meso: 1_000 })));
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 1_000 });

    const results = await Promise.allSettled(buyers.map((b) => market.buyListing(ctx.pool, ctx.redis, idem(), l.id, b)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => codeOf(r) === 'LISTING_CLOSED').length, 49);

    const mesos = await Promise.all(buyers.map((b) => mesoOf(ctx, b)));
    assert.equal(mesos.filter((m) => m === 0).length, 1, '돈이 빠진 구매자는 한 명');
    assert.equal(mesos.filter((m) => m === 1_000).length, 49);
    const owned = await Promise.all(buyers.map((b) => itemOf(ctx, b, ITEM)));
    assert.equal(owned.reduce((a, b) => a + b, 0), 1, '아이템은 복사되지 않는다');
  });

  test('같은 요청을 20번 동시에 다시 보내도 한 번만 결제된다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const buyer = await makeCharacter(ctx, { meso: 5_000 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 1_000 });
    const sameKey = idem();

    const results = await Promise.all(Array.from({ length: 20 }, () => market.buyListing(ctx.pool, ctx.redis, sameKey, l.id, buyer)));
    assert.ok(results.every((r) => r.paid === 1_000), '재전송은 처음과 같은 응답을 받는다');
    assert.equal(await mesoOf(ctx, buyer), 4_000);
    assert.equal(await itemOf(ctx, buyer, ITEM), 1);
  });

  test('다른 구매자나 다른 매물에 같은 키를 쓰면 남의 결과를 돌려주지 않고 거절한다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 2 } });
    const [b1, b2] = [await makeCharacter(ctx, { meso: 1_000 }), await makeCharacter(ctx, { meso: 1_000 })];
    const l1 = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 100 });
    const l2 = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 100 });
    const k = idem();
    await market.buyListing(ctx.pool, ctx.redis, k, l1.id, b1);
    await assert.rejects(market.buyListing(ctx.pool, ctx.redis, k, l2.id, b2), { code: 'IDEMPOTENCY_KEY_REUSED' });
    assert.equal(await mesoOf(ctx, b2), 1_000);
  });

  test('메소가 모자라면 아무것도 바뀌지 않는다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const buyer = await makeCharacter(ctx, { meso: 999 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 1_000 });

    await assert.rejects(market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer), { code: 'INSUFFICIENT_MESO' });
    assert.equal(await mesoOf(ctx, buyer), 999);
    assert.equal(await mesoOf(ctx, seller), 0);
    assert.equal((await market.searchListings(ctx.pool, 'kr', ITEM)).some((x) => x.id === l.id), true, '매물은 그대로 열려 있다');
  });

  test('가진 것보다 많이 등록할 수 없다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 3 } });
    await assert.rejects(
      market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 4, unitPrice: 10 }),
      { code: 'INSUFFICIENT_ITEM' },
    );
    assert.equal(await itemOf(ctx, seller, ITEM), 3);
  });

  test('서로의 매물을 동시에 사도 교착 없이 끝나고 메소 총량이 맞는다', async () => {
    const X = 3000001, Y = 3000002;
    const a = await makeCharacter(ctx, { meso: 100_000, items: { [X]: 30 } });
    const b = await makeCharacter(ctx, { meso: 100_000, items: { [Y]: 30 } });
    const la = await Promise.all(Array.from({ length: 30 }, () => market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: a, itemCode: X, quantity: 1, unitPrice: 100 })));
    const lb = await Promise.all(Array.from({ length: 30 }, () => market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: b, itemCode: Y, quantity: 1, unitPrice: 200 })));

    const jobs = [
      ...la.map((l) => market.buyListing(ctx.pool, ctx.redis, idem(), l.id, b)),
      ...lb.map((l) => market.buyListing(ctx.pool, ctx.redis, idem(), l.id, a)),
    ];
    const results = await Promise.allSettled(jobs);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 60);

    const fees = 30 * 5 + 30 * 10;
    assert.equal((await mesoOf(ctx, a)) + (await mesoOf(ctx, b)), 200_000 - fees, '사라진 메소는 수수료뿐이다');
    assert.equal(await itemOf(ctx, a, Y), 30);
    assert.equal(await itemOf(ctx, b, X), 30);
  });

  test('취소하면 아이템이 돌아오고, 취소와 구매가 동시에 오면 하나만 된다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 5 } });
    const buyer = await makeCharacter(ctx, { meso: 10_000 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 5, unitPrice: 100 });

    const [c, b] = await Promise.allSettled([
      market.cancelListing(ctx.pool, ctx.redis, l.id, seller),
      market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer),
    ]);
    assert.equal([c, b].filter((r) => r.status === 'fulfilled').length, 1);
    const total = (await itemOf(ctx, seller, ITEM)) + (await itemOf(ctx, buyer, ITEM));
    assert.equal(total, 5, '아이템은 둘 중 한 명에게만 있다');
  });

  test('거래 제한 캐릭터는 등록도 구매도 할 수 없다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 2 } });
    const bot = await makeCharacter(ctx, { meso: 10_000, items: { [ITEM]: 2 } });
    await ctx.pool.query('UPDATE characters SET restricted = true WHERE id = $1', [bot]);
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 10 });

    await assert.rejects(market.buyListing(ctx.pool, ctx.redis, idem(), l.id, bot), { code: 'MARKET_RESTRICTED' });
    await assert.rejects(market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: bot, itemCode: ITEM, quantity: 1, unitPrice: 10 }), { code: 'MARKET_RESTRICTED' });
    assert.equal(await itemOf(ctx, bot, ITEM), 2);
  });

  test('판매자가 거래 제한되면 이미 올려 둔 매물도 팔리지 않고, 취소해서 돌려받을 수는 있다', async () => {
    const CODE = 2000901;
    const seller = await makeCharacter(ctx, { items: { [CODE]: 2 } });
    const buyer = await makeCharacter(ctx, { meso: 1_000 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: CODE, quantity: 2, unitPrice: 10 });
    const restrict = (payload: object) => ctx.app.inject({ method: 'POST', url: `/v1/characters/${seller}/restriction`, headers: headers(), payload });
    assert.equal((await restrict({ restricted: true })).statusCode, 200);
    // 값이 빠지거나 형식이 틀린 요청은 거절하고, 제한은 그대로다.
    for (const bad of [{}, { restricted: 'true' }, { restricted: null }, { restricted: 1 }]) assert.equal((await restrict(bad)).statusCode, 400);

    await assert.rejects(market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer), { code: 'SELLER_RESTRICTED' });
    assert.equal(await mesoOf(ctx, seller), 0);
    assert.equal(await mesoOf(ctx, buyer), 1_000);
    assert.deepEqual(await market.searchListings(ctx.pool, 'kr', CODE), []);
    assert.equal((await market.lowestPrice(ctx.pool, ctx.redis, 'kr', CODE)).price, null);
    await market.cancelListing(ctx.pool, ctx.redis, l.id, seller);
    assert.equal(await itemOf(ctx, seller, CODE), 2);
  });

  test('최저가는 캐싱되고 매물이 바뀌면 바로 갱신된다', async () => {
    const CODE = 4000001;
    const seller = await makeCharacter(ctx, { items: { [CODE]: 10 } });
    const buyer = await makeCharacter(ctx, { meso: 10_000 });
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', CODE), { price: null, cached: false });

    const cheap = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: CODE, quantity: 1, unitPrice: 300 });
    await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: CODE, quantity: 1, unitPrice: 500 });
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', CODE), { price: 300, cached: false });
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', CODE), { price: 300, cached: true });

    await market.buyListing(ctx.pool, ctx.redis, idem(), cheap.id, buyer);
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', CODE), { price: 500, cached: false });
  });

  test('최저가를 읽는 사이에 매물이 바뀌면 옛 값을 캐시에 남기지 않는다', async () => {
    const code = 2000555;
    const seller = await makeCharacter(ctx, { items: { [code]: 2 } });
    const list = (unitPrice: number) => market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: code, quantity: 1, unitPrice });
    await list(100);
    // DB 를 읽은 직후, 캐시에 넣기 전에 더 싼 매물이 등록되는 순서를 만든다.
    const slow = { query: async (sql: string, args: unknown[]) => { const res = await ctx.pool.query(sql, args); await list(50); return res; } } as unknown as typeof ctx.pool;
    assert.equal((await market.lowestPrice(slow, ctx.redis, 'kr', code)).price, 100);
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', code), { price: 50, cached: false });
    assert.deepEqual(await market.lowestPrice(ctx.pool, ctx.redis, 'kr', code), { price: 50, cached: true });
  });

  test('다른 지역의 매물은 살 수 없다', async () => {
    const seller = await makeCharacter(ctx, { region: 'tw', items: { [ITEM]: 1 } });
    const buyer = await makeCharacter(ctx, { region: 'kr', meso: 1_000 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 10 });
    await assert.rejects(market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer), { code: 'REGION_MISMATCH' });
  });
});

describe('거래소: 한도와 재전송', () => {
  test('수수료는 큰 금액에서도 정수로 정확히 계산된다', () => {
    assert.equal(market.feeOf(19), 0);
    assert.equal(market.feeOf(39), 1);
    assert.equal(market.feeOf(MAX_MESO), 450_000_000_000_000);
    assert.equal(market.feeOf(8_999_999_999_999_999), 449_999_999_999_999);
  });

  test('총액이 메소 상한을 넘는 매물은 등록할 수 없다', async () => {
    const s = await makeCharacter(ctx, { items: { [ITEM]: 10 } });
    await assert.rejects(market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: s, itemCode: ITEM, quantity: 10, unitPrice: MAX_MESO }), { code: 'PRICE_TOO_HIGH' });
    assert.equal(await itemOf(ctx, s, ITEM), 10);
  });

  test('메소가 상한을 넘게 되는 지급은 거절되고 우편은 그대로 남는다', async () => {
    const c = await makeCharacter(ctx);
    const full = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: '상한', meso: MAX_MESO });
    await mail.claimMail(ctx.pool, ctx.redis, full, c);
    const extra = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: '초과', meso: 1 });
    await assert.rejects(mail.claimMail(ctx.pool, ctx.redis, extra, c), { code: 'MESO_LIMIT' });
    assert.equal(await mesoOf(ctx, c), MAX_MESO);
    assert.deepEqual((await mail.listMails(ctx.pool, c)).map((m) => m.id), [extra]);
  });

  test('같은 취소를 다시 보내도 아이템은 한 번만 돌아온다', async () => {
    const s = await makeCharacter(ctx, { items: { [ITEM]: 3 } });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: s, itemCode: ITEM, quantity: 3, unitPrice: 10 });
    await market.cancelListing(ctx.pool, ctx.redis, l.id, s);
    await market.cancelListing(ctx.pool, ctx.redis, l.id, s);
    assert.equal(await itemOf(ctx, s, ITEM), 3);
  });

  test('동시에 등록해도 열린 매물 수 제한을 넘지 못한다', async () => {
    const s = await makeCharacter(ctx, { items: { [ITEM]: 100 } });
    const results = await Promise.allSettled(Array.from({ length: market.MAX_OPEN_LISTINGS + 10 }, () =>
      market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: s, itemCode: ITEM, quantity: 1, unitPrice: 999_999 })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, market.MAX_OPEN_LISTINGS);
    assert.equal(results.filter((r) => codeOf(r) === 'TOO_MANY_LISTINGS').length, 10);
    assert.equal(await itemOf(ctx, s, ITEM), 100 - market.MAX_OPEN_LISTINGS);
  });
});

describe('우편', () => {
  test('같은 발송을 다시 보내도 한 통만 간다', async () => {
    const c = await makeCharacter(ctx);
    const send = (key: string | undefined) => ctx.app.inject({ method: 'POST', url: '/v1/mails', headers: headers(key), payload: { characterId: c, title: '보상', meso: 100 } });
    const k = idem();
    const results = await Promise.all(Array.from({ length: 5 }, () => send(k)));
    assert.equal(new Set(results.map((x) => x.json().id)).size, 1);
    assert.equal((await mail.listMails(ctx.pool, c)).length, 1);
    assert.equal((await send(undefined)).statusCode, 400, '키 없이는 보낼 수 없다');
  });

  test('첨부가 어긋나거나 보관 기한이 범위를 벗어난 우편은 보낼 수 없다', async () => {
    const c = await makeCharacter(ctx);
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', itemCode: ITEM }), { code: 'INVALID_ATTACHMENT' });
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', quantity: 3 }), { code: 'INVALID_ATTACHMENT' });
    // 받을 때 항상 실패하는 우편은 보낼 때 거절한다.
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', itemCode: 1999999, quantity: 1 }), { code: 'UNKNOWN_EQUIPMENT' });
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', itemCode: 1302000, quantity: 65 }), { code: 'INVALID_ATTACHMENT' });
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', itemCode: ITEM, quantity: 3_000_000_000 }), { code: 'INVALID_ATTACHMENT' });
    const sword = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', itemCode: 1302000, quantity: 1 });
    assert.equal((await mail.claimMail(ctx.pool, ctx.redis, sword, c)).itemCode, 1302000);
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', meso: 1, keepDays: 0 }), { code: 'INVALID_KEEP_DAYS' });
    await assert.rejects(mail.sendMail(ctx.pool, idem(), { characterId: c, title: 't', meso: -1 }), { code: 'INVALID_MESO' });
  });

  test('수령을 30번 동시에 눌러도 한 번만 지급된다', async () => {
    const c = await makeCharacter(ctx);
    const id = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: '보상', meso: 5_000, itemCode: ITEM, quantity: 3 });

    const results = await Promise.allSettled(Array.from({ length: 30 }, () => mail.claimMail(ctx.pool, ctx.redis, id, c)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await mesoOf(ctx, c), 5_000);
    assert.equal(await itemOf(ctx, c, ITEM), 3);
  });

  test('Redis 문지기가 없어도 DB 조건만으로 중복 지급이 막힌다', async () => {
    const c = await makeCharacter(ctx);
    const id = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: '보상', meso: 700 });
    await mail.claimMail(ctx.pool, ctx.redis, id, c);
    await ctx.redis.del(`mail:claim:${id}`); // 문지기가 풀린 상황
    await assert.rejects(mail.claimMail(ctx.pool, ctx.redis, id, c), { code: 'MAIL_ALREADY_CLAIMED' });
    assert.equal(await mesoOf(ctx, c), 700);
  });

  test('보관 기한이 지난 우편과 남의 우편은 받을 수 없다', async () => {
    const c = await makeCharacter(ctx);
    const other = await makeCharacter(ctx);
    const id = await mail.sendMail(ctx.pool, idem(), { characterId: c, title: '보상', meso: 100 });
    await assert.rejects(mail.claimMail(ctx.pool, ctx.redis, id, other), { code: 'NOT_FOUND' });
    await ctx.pool.query(`UPDATE mails SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await assert.rejects(mail.claimMail(ctx.pool, ctx.redis, id, c), { code: 'MAIL_EXPIRED' });
    assert.equal(await mesoOf(ctx, c), 0);
    assert.equal((await mail.listMails(ctx.pool, c)).length, 0);
  });
});

describe('드롭 일괄 반영', () => {
  test('묶음 번호는 서버 시작마다 한 줄에만 기억하고, 지난 순번이 아무리 늦게 와도 다시 지급하지 않는다', async () => {
    const a = await makeCharacter(ctx);
    const ref = await batchRef(ctx.pool, 'seq-1');
    const send = async (seq: number, meso: number, more = {}) =>
      (await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...ref, seq, ...more, grants: [{ characterId: a, meso }] } })).json();
    const keys = async () => (await ctx.pool.query('SELECT count(*)::int AS n FROM idempotency_keys')).rows[0].n;
    const before = await keys();
    for (let seq = 1; seq <= 20; seq++) assert.equal((await send(seq, seq)).applied, 1);
    for (const seq of [20, 19, 3, 1]) await send(seq, seq);
    assert.equal(await mesoOf(ctx, a), 210);
    assert.equal(await keys(), before, '묶음마다 줄이 쌓이지 않는다');
    // 거절된 묶음의 번호는 건너뛰고 다음 번호가 올 수 있다.
    assert.equal((await send(21, -1)).rejected, 'INVALID_GRANT');
    assert.equal((await send(22, 1)).applied, 1);
    // 같은 번호로 다른 내용이 오면 앞의 결과를 돌려주지 않는다.
    assert.equal((await send(22, 2)).rejected, 'BATCH_CHANGED');
    // 내용이 같으면 항목 안의 이름 순서나 0 의 표기가 달라도 같은 묶음이다(임시 저장했다가 다시 읽어 보낸 경우).
    const reordered = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...ref, seq: 22, grants: [{ quantity: 0, exp: 0, meso: 1, characterId: a }] } });
    assert.equal(reordered.json().applied, 1);
    assert.equal((await send(0, 1)).rejected, 'INVALID_SEQ');
    // 시작 기록이 없거나 다른 채널의 것이면 받지 않는다.
    assert.equal((await send(23, 1, { bootId: 999_999 })).rejected, 'UNKNOWN_BOOT');
    assert.equal((await send(23, 1, { instanceId: 'other' })).rejected, 'UNKNOWN_BOOT');
    assert.equal(await mesoOf(ctx, a), 211);
  });

  test('거래 요청의 키가 묶음 번호처럼 생겨도 보상이 버려지지 않는다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const buyer = await makeCharacter(ctx, { meso: 100 });
    const ref = await batchRef(ctx.pool, 'ns');
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 50 });
    await market.buyListing(ctx.pool, ctx.redis, `grant:ns-${ref.bootId}-1`, l.id, buyer);
    assert.equal((await applyGrantBatch(ctx.pool, ctx.redis, 'ns', [{ characterId: buyer, meso: 5 }])).applied, 1);
    assert.equal(await mesoOf(ctx, buyer), 55);
  });

  test('같은 묶음을 다시 보내도 한 번만 반영된다', async () => {
    const a = await makeCharacter(ctx);
    const b = await makeCharacter(ctx);
    const grants = [
      { characterId: a, meso: 100 }, { characterId: a, meso: 50, itemCode: ITEM, quantity: 2 },
      { characterId: b, itemCode: ITEM, quantity: 1 },
    ];
    await Promise.all(Array.from({ length: 10 }, () => applyGrantBatch(ctx.pool, ctx.redis, 'ch1-777', grants)));
    assert.equal(await mesoOf(ctx, a), 150);
    assert.equal(await itemOf(ctx, a, ITEM), 2);
    assert.equal(await itemOf(ctx, b, ITEM), 1);
  });

  test('없는 캐릭터의 드롭은 건너뛰고 나머지는 반영한다', async () => {
    const a = await makeCharacter(ctx);
    const batch = [{ characterId: a, meso: 100 }, { characterId: 99999999, meso: 100 }, { characterId: 99999999, itemCode: ITEM, quantity: 1 }];
    assert.deepEqual(await applyGrantBatch(ctx.pool, ctx.redis, 'ch1-778', batch), { applied: 1, skipped: [99999999], mesoCapped: [], itemCapped: [], progress: [{ characterId: a, level: 1, exp: 0 }], suspicious: [] });
    assert.equal(await mesoOf(ctx, a), 100);
    // 다시 보내도 같은 응답이고 두 번 지급되지 않는다.
    assert.deepEqual(await applyGrantBatch(ctx.pool, ctx.redis, 'ch1-778', batch), { applied: 1, skipped: [99999999], mesoCapped: [], itemCapped: [], progress: [{ characterId: a, level: 1, exp: 0 }], suspicious: [] });
    assert.equal(await mesoOf(ctx, a), 100);
  });

  test('메소가 상한인 캐릭터가 섞여 있어도 나머지 드롭은 반영된다', async () => {
    const full = await makeCharacter(ctx);
    const other = await makeCharacter(ctx);
    const m = await mail.sendMail(ctx.pool, idem(), { characterId: full, title: '상한', meso: MAX_MESO });
    await mail.claimMail(ctx.pool, ctx.redis, m, full);
    const res = await applyGrantBatch(ctx.pool, ctx.redis, 'ch1-780', [
      { characterId: full, meso: 1 }, { characterId: full, itemCode: ITEM, quantity: 2 }, { characterId: other, meso: 5 },
    ]);
    assert.deepEqual(res.mesoCapped, [full]);
    assert.equal(await mesoOf(ctx, full), MAX_MESO);
    assert.equal(await itemOf(ctx, full, ITEM), 2);
    assert.equal(await mesoOf(ctx, other), 5);
  });

  test('아이템 수량이 상한인 캐릭터가 섞여 있어도 나머지 드롭은 반영된다', async () => {
    const hoarder = await makeCharacter(ctx);
    const other = await makeCharacter(ctx);
    await ctx.pool.query('INSERT INTO inventory_items VALUES ($1, 777, 2147483646)', [hoarder]);
    const grants = [
      { characterId: hoarder, itemCode: 777, quantity: 2 }, { characterId: hoarder, meso: 3 },
      { characterId: other, itemCode: 777, quantity: 4 }, { characterId: other, meso: 5 },
    ];
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...await batchRef(ctx.pool, 'ch1-781'), grants } });
    assert.equal(res.json().applied, 4);
    assert.deepEqual(res.json().itemCapped, [{ characterId: hoarder, itemCode: 777 }]);
    assert.equal(await itemOf(ctx, hoarder, 777), 2147483646);
    assert.equal(await mesoOf(ctx, hoarder), 3);
    assert.equal(await itemOf(ctx, other, 777), 4);
    assert.equal(await mesoOf(ctx, other), 5);
    // 상한에 걸린 지급은 원장에도 남지 않는다.
    const led = await ctx.pool.query('SELECT count(*)::int AS n FROM ledger WHERE character_id = $1 AND item_code = 777', [hoarder]);
    assert.equal(led.rows[0].n, 0);
  });

  test('받을 수 없는 묶음은 이유가 무엇이든 rejected 로 답한다 (답이 없으면 월드 서버가 끝없이 다시 보낸다)', async () => {
    const a = await makeCharacter(ctx);
    const bad: unknown[] = [
      [{ characterId: a, itemCode: 3_000_000_000, quantity: 1 }],
      [{ characterId: a, meso: 1.5 }],
      [{ characterId: a, meso: null }],
      [null], [], 'x', undefined,
    ];
    for (const [i, grants] of bad.entries()) {
      const res = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...await batchRef(ctx.pool, `bad-${i}`), grants } });
      assert.equal(res.statusCode, 200, `case ${i}: ${res.body}`);
      assert.equal(typeof res.json().rejected, 'string', `case ${i}: ${res.body}`);
    }
  });

  test('내용이 잘못된 묶음은 rejected 로 답하고, 같은 번호로 고쳐 보낼 수 있다', async () => {
    const a = await makeCharacter(ctx);
    const post = async (grants: unknown[]) => ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...await batchRef(ctx.pool, 'ch1-779'), grants } });
    const bad = await post([{ characterId: a, meso: 100 }, { characterId: a, meso: -5 }]);
    assert.equal(bad.statusCode, 200);
    assert.deepEqual(bad.json(), { applied: 0, skipped: [], mesoCapped: [], rejected: 'INVALID_GRANT' });
    assert.equal(await mesoOf(ctx, a), 0);
    assert.deepEqual((await post([{ characterId: a, meso: 100 }])).json(), { applied: 1, skipped: [], mesoCapped: [], itemCapped: [], progress: [{ characterId: a, level: 1, exp: 0 }], suspicious: [] });
    assert.equal(await mesoOf(ctx, a), 100);
  });
});

describe('세션과 채널', () => {
  test('밀어내지 않는 로그인은 기존 접속이 끝날 때까지 기다리고, 여러 접속을 한 번에 로그아웃할 수 있다', async () => {
    const post = async (url: string, payload: object) => (await ctx.app.inject({ method: 'POST', url, headers: headers(), payload })).json();
    const login = (channel: number, takeover: boolean) => post('/v1/sessions/login', { region: 'pl', externalId: 'polite', channel, takeover, characterName: 'polite' });
    const first = await login(1, false);
    assert.equal(first.characters.length, 1, '캐릭터가 없으면 같은 요청에서 만든다');
    assert.deepEqual(await login(2, false), { busy: true });
    // 거절된 시도는 기존 세션을 건드리지 않는다.
    assert.deepEqual(await session.heartbeat(ctx.redis, 'pl', 1, [first]), []);
    const other = await session.login(ctx.pool, ctx.redis, 'pl', 'polite-2', 1);
    const sessions = [first, other, { accountId: first.accountId, token: 'old' }].map(({ accountId, token }) => ({ accountId, token }));
    assert.deepEqual(await post('/v1/sessions/logout/batch', { region: 'pl', sessions }), { released: 2 });
    const second = await login(2, false);
    assert.equal(second.characters[0].id, first.characters[0].id);
    assert.equal((await login(3, true)).kickedChannel, 2);
    await post('/v1/sessions/logout/batch', { region: 'pl', sessions: [{ accountId: first.accountId, token: 'x' }] });
    assert.deepEqual(await login(1, false), { busy: true }, '토큰이 다르면 로그아웃되지 않는다');
  });

  test('같은 계정으로 다시 로그인하면 기존 접속이 밀려난다', async () => {
    const first = await session.login(ctx.pool, ctx.redis, 'kr', 'dup-user', 1);
    const second = await session.login(ctx.pool, ctx.redis, 'kr', 'dup-user', 2);
    assert.equal(second.accountId, first.accountId);
    assert.equal(second.kickedChannel, 1);

    // 채널 1 이 생존 신호를 보내면 밀려난 계정이 expired 로 돌아온다. 채널 1 은 그 유저를 내보낸다.
    assert.deepEqual(await session.heartbeat(ctx.redis, 'kr', 1, [first]), [first.accountId]);
    assert.deepEqual(await session.heartbeat(ctx.redis, 'kr', 2, [second]), []);
    // 새 토큰이라도 다른 채널이 보고하면 그 채널의 세션이 아니다.
    assert.deepEqual(await session.heartbeat(ctx.redis, 'kr', 1, [second]), [second.accountId]);
    // 밀려난 채널의 생존 신호가 옛 채널 인원을 되살리지 않는다.
    assert.deepEqual(await session.channelPopulation(ctx.redis, 'kr', 3), [
      { channel: 1, players: 0 }, { channel: 2, players: 1 }, { channel: 3, players: 0 },
    ]);
    assert.equal(await session.logout(ctx.redis, 'kr', first.accountId, first.token), false, '밀려난 접속의 로그아웃은 새 세션을 지우지 못한다');
    assert.equal(await session.logout(ctx.redis, 'kr', second.accountId, second.token), true);
  });

  test('동시에 10곳에서 로그인해도 세션은 하나만 남는다', async () => {
    const logins = await Promise.all(Array.from({ length: 10 }, (_, i) => session.login(ctx.pool, ctx.redis, 'kr', 'race-user', (i % 3) + 1)));
    const expired = await Promise.all(logins.map((l, i) => session.heartbeat(ctx.redis, 'kr', (i % 3) + 1, [l])));
    assert.equal(expired.filter((e) => e.length === 0).length, 1);
    const pop = await session.channelPopulation(ctx.redis, 'kr', 3);
    // 이 테스트의 계정은 채널 인원에 한 번만 잡힌다 (다른 테스트가 남긴 세션은 로그아웃됨).
    assert.equal(pop.reduce((a, c) => a + c.players, 0), 1);
  });

  test('한 채널의 접속자 전체를 한 번의 생존 신호로 확인한다', async () => {
    const users = await Promise.all(Array.from({ length: 50 }, (_, i) => session.login(ctx.pool, ctx.redis, 'jp', `jp-${i}`, 1)));
    await session.login(ctx.pool, ctx.redis, 'jp', 'jp-7', 2);   // 한 명이 다른 채널로 다시 로그인
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/sessions/heartbeat', headers: headers(), payload: { region: 'jp', channel: 1, sessions: users } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().expired, [users[7]!.accountId]);
    assert.deepEqual(await session.channelPopulation(ctx.redis, 'jp', 3), [
      { channel: 1, players: 49 }, { channel: 2, players: 1 }, { channel: 3, players: 0 },
    ]);
  });

  test('Redis 가 재시작해 세션이 사라져도 접속자를 내보내지 않고 되살린다', async () => {
    const a = await session.login(ctx.pool, ctx.redis, 'sg', 'sg-a', 1);
    const b = await session.login(ctx.pool, ctx.redis, 'sg', 'sg-b', 1);
    const b2 = await session.login(ctx.pool, ctx.redis, 'sg', 'sg-b', 2); // b 는 채널 2 로 옮겨 감
    for (const k of await ctx.redis.keys('*:sg:*')) await ctx.redis.del(k); // sg 지역의 세션과 채널 인원을 모두 지움

    assert.deepEqual(await session.heartbeat(ctx.redis, 'sg', 2, [b2]), []);
    // 채널 1 은 b 의 옛 접속도 보고하지만, 채널 2 가 먼저 되살렸으므로 밀려난 것으로 답한다. 세션은 하나만 남는다.
    assert.deepEqual(await session.heartbeat(ctx.redis, 'sg', 1, [a, b]), [b.accountId]);
    assert.deepEqual(await session.channelPopulation(ctx.redis, 'sg', 2), [{ channel: 1, players: 1 }, { channel: 2, players: 1 }]);
  });

  test('로그아웃보다 늦게 처리된 생존 신호는 끝난 세션을 되살리지 않는다', async () => {
    const a = await session.login(ctx.pool, ctx.redis, 'late', 'gone', 1);
    assert.equal(await session.logout(ctx.redis, 'late', a.accountId, a.token), true);
    assert.deepEqual(await session.heartbeat(ctx.redis, 'late', 1, [a]), []);
    assert.equal((await session.channelPopulation(ctx.redis, 'late', 1))[0]!.players, 0);
    assert.notEqual(await session.loginIfFree(ctx.pool, ctx.redis, 'late', 'gone', 2), null);
  });

  test('채널 인원은 지역별로 따로 센다', async () => {
    await session.login(ctx.pool, ctx.redis, 'tw', 'tw-1', 2);
    await session.login(ctx.pool, ctx.redis, 'tw', 'tw-2', 2);
    await session.login(ctx.pool, ctx.redis, 'tw', 'tw-3', 3);
    assert.deepEqual(await session.channelPopulation(ctx.redis, 'tw', 3), [
      { channel: 1, players: 0 }, { channel: 2, players: 2 }, { channel: 3, players: 1 },
    ]);
  });
});

describe('랭킹', () => {
  /** 새 캐릭터를 이 레벨과 경험치로 만든다. */
  const reach = (id: number, level: number, exp: number) => applyGrantBatch(ctx.pool, ctx.redis, idem(), [{ characterId: id, exp: totalExp(level, exp) }]);

  test('레벨 랭킹은 지역별·통합으로 나오고, 같은 레벨은 경험치로 가른다', async () => {
    const kr1 = await makeCharacter(ctx, { region: 'rk' });
    const kr2 = await makeCharacter(ctx, { region: 'rk' });
    const tw1 = await makeCharacter(ctx, { region: 'rt' });
    await reach(kr1, 5, 100);
    await reach(kr2, 5, 400);
    await reach(tw1, 3, 0);

    assert.deepEqual((await ranking.topLevels(ctx.pool, ctx.redis, 'rk')).map((r) => r.characterId), [kr2, kr1]);
    assert.equal(await ranking.myLevelRank(ctx.redis, 'rt', tw1), 1);
    const global = (await ranking.topLevels(ctx.pool, ctx.redis, 'global', 100)).map((r) => r.characterId);
    assert.ok(global.indexOf(kr2) < global.indexOf(kr1) && global.indexOf(kr1) < global.indexOf(tw1));
  });

  test('두 채널이 같은 캐릭터의 경험치를 동시에, 섞인 순서로, 여러 번 보내도 정확히 한 번씩 모두 더해진다', async () => {
    const c = await makeCharacter(ctx, { region: 'rx' });
    const rival = await makeCharacter(ctx, { region: 'rx' });
    const sends = Array.from({ length: 40 }, (_, i) => ({ batchId: `ch${i % 2}-exp-${i}`, exp: 100 + i }));
    const expected = sends.reduce((sum, b) => sum + b.exp, 0);
    await reach(rival, 1, 1);
    await Promise.all([...sends, ...sends].sort((a, b) => a.exp % 7 - b.exp % 7)
      .map((b) => applyGrantBatch(ctx.pool, ctx.redis, b.batchId, [{ characterId: c, exp: b.exp }])));
    const p = await progressOf(ctx, c);
    assert.equal(totalExp(p.level, p.exp), expected);
    // 랭킹 사본도 마지막 저장 값이다. 갱신 순서가 뒤바뀌어도 낮은 값으로 돌아가지 않는다.
    assert.equal(Number(await ctx.redis.zscore('rank:level:rx', String(c))), p.level * 1e10 + p.exp);
  });

  test('경험치를 더한 결과를 알려 주고, 많이 오른 캐릭터는 저장한 뒤 의심 목록에 넣는다', async () => {
    const [a, b] = [await makeCharacter(ctx), await makeCharacter(ctx)];
    const res = await applyGrantBatch(ctx.pool, ctx.redis, idem(), [
      { characterId: a, exp: 20 }, { characterId: a, exp: totalExp(3, 7) - 20 }, { characterId: b, exp: totalExp(12, 0) }, { characterId: 99999999, exp: 5 },
    ]);
    assert.deepEqual(res.progress, [{ characterId: a, level: 3, exp: 7 }, { characterId: b, level: 12, exp: 0 }]);
    assert.deepEqual([res.suspicious, res.skipped], [[b], [99999999]]);
    assert.deepEqual(await progressOf(ctx, a), { level: 3, exp: 7 });
    assert.notEqual(await ranking.myLevelRank(ctx.redis, 'kr', a), null);
    for (const exp of [-1, 10_000_001]) await assert.rejects(applyGrantBatch(ctx.pool, ctx.redis, idem(), [{ characterId: a, exp }]), { code: 'INVALID_GRANT' });
    assert.deepEqual(addExp(199, 0, 10_000_000), { level: 200, exp: 0 }, '최고 레벨에서는 쌓이지 않는다');
  });

  test('최고 레벨에 닿으면 경험치는 0 으로 멈추고, 더 받아도 그대로다', async () => {
    const c = await makeCharacter(ctx, { region: 'rm' });
    await ctx.pool.query('UPDATE characters SET level = 199, exp = 0 WHERE id = $1', [c]);
    for (let i = 0; i < 2; i++) {
      const res = await applyGrantBatch(ctx.pool, ctx.redis, idem(), [{ characterId: c, exp: 10_000_000 }]);
      assert.deepEqual(res.progress, [{ characterId: c, level: 200, exp: 0 }]);
    }
    assert.equal(Number(await ctx.redis.zscore('rank:level:rm', String(c))), 200 * 1e10);
  });

  test('랭킹 사본의 갱신이 저장과 다른 순서로 도착해도 낮은 점수로 돌아가지 않는다', async () => {
    const row = (level: number) => ({ id: 987654, region: 'ro', level, exp: 0 });
    await ranking.updateLevelRanking(ctx.redis, [row(6)]);
    await ranking.updateLevelRanking(ctx.redis, [row(5)]); // 먼저 저장된 값이 늦게 도착
    for (const scope of ['ro', 'global']) assert.equal(Number(await ctx.redis.zscore(`rank:level:${scope}`, '987654')), 6e10);
    await ctx.redis.zrem('rank:level:global', '987654'); // 없는 캐릭터라 다른 테스트에 남기지 않는다
  });

  test('랭킹을 다시 만드는 동안 저장된 경험치가 옛 값으로 덮이지 않는다', async () => {
    const c = await makeCharacter(ctx, { region: 'rr' });
    await reach(c, 5, 1);
    // 재구성이 목록을 읽은 직후에 새 경험치가 저장되는 순서를 만든다.
    const pool = { query: async (sql: string, args: unknown[]) => { const res = await ctx.pool.query(sql, args); await reach(c, 6, 0); return res; } } as unknown as typeof ctx.pool;
    await ranking.rebuildLevelRanking(pool, ctx.redis);
    const p = await progressOf(ctx, c);
    assert.equal(Number(await ctx.redis.zscore('rank:level:rr', String(c))), p.level * 1e10 + p.exp);
  });

  test('캐릭터가 많아도 랭킹을 끝까지 다시 만들고 성공으로 답한다', async () => {
    const acc = (await ctx.pool.query(`INSERT INTO accounts (region, external_id) VALUES ('bulk', 'bulk') RETURNING id`)).rows[0].id;
    await ctx.pool.query(`INSERT INTO characters (account_id, region, name, level) SELECT $1, 'bulk', 'bulk' || g, 1 + g % 199 FROM generate_series(1, 30000) g`, [acc]);
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/admin/rankings/rebuild', headers: headers(), payload: {} });
    assert.equal(res.statusCode, 200);
    assert.ok(res.json().rebuilt >= 30000);
    // 빠른 컴퓨터에서는 한꺼번에 보내도 제한 시간 안에 끝날 수 있어, 한 번에 보내는 명령 수를 직접 잰다.
    const pipes: { length: number }[] = [];
    const spy = new Proxy(ctx.redis, {
      get(t, k) {
        if (k === 'pipeline') return () => { const p = t.pipeline(); pipes.push(p); return p; };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    await ranking.rebuildLevelRanking(ctx.pool, spy);
    assert.ok(pipes.length >= 30);
    assert.ok(Math.max(...pipes.map((p) => p.length)) <= 2000);
    assert.equal(await ctx.redis.zcard('rank:level:bulk'), 30000);
    // 다른 테스트의 통합 랭킹에 섞이지 않게 치운다. 3만 줄을 지우는 정리라 컴퓨터가 바쁠 때는 운영용 제한 시간(10초)을 넘길 수 있어,
    // 이 정리에만 제한을 푼다. 운영 코드에는 캐릭터를 지우는 경로가 없다.
    const cleaner = await ctx.pool.connect();
    try {
      await cleaner.query('BEGIN');
      await cleaner.query('SET LOCAL statement_timeout = 0');
      await cleaner.query(`DELETE FROM characters WHERE region = 'bulk'`);
      await cleaner.query('COMMIT');
    } finally {
      cleaner.release();
    }
    await ctx.redis.del('rank:level:bulk', 'rank:level:global');
    await ranking.rebuildLevelRanking(ctx.pool, ctx.redis);
  });

  test('Redis 랭킹이 날아가도 PostgreSQL 에서 다시 만든다', async () => {
    const c = await makeCharacter(ctx, { region: 'rb' });
    await reach(c, 5, 1);
    await ctx.redis.del('rank:level:rb');
    assert.equal(await ranking.myLevelRank(ctx.redis, 'rb', c), null);
    await ranking.rebuildLevelRanking(ctx.pool, ctx.redis);
    assert.equal(await ranking.myLevelRank(ctx.redis, 'rb', c), 1);
  });
});

describe('월드 보스 데미지', () => {
  const report = (bossId: number, source: string, seq: number, entries: boss.BossDamageEntry[], region = 'kr') =>
    boss.reportBossDamage(ctx.pool, { region, bossId, season: 's1', source, seq, entries });
  const rankingOf = (bossId: number, limit = 10) => boss.bossRanking(ctx.pool, 'kr', bossId, 's1', limit);

  test('여러 채널에서 동시에 보고해도 합계가 맞고, 서로 기다리다 멈추지 않는다', async () => {
    const a = await makeCharacter(ctx);
    const b = await makeCharacter(ctx);
    // 채널 100개가 동시에 보고한다. 절반은 캐릭터 순서를 뒤집어 보낸다.
    const results = await Promise.all(Array.from({ length: 100 }, (_, ch) => {
      const entries = [{ characterId: a, damage: 10 }, { characterId: b, damage: 7 }];
      return report(1, `ch${ch}-1`, 1, ch % 2 === 0 ? entries : entries.reverse());
    }));
    assert.ok(results.every((r) => r.applied));
    assert.deepEqual(await rankingOf(1), [{ rank: 1, characterId: a, damage: 1000 }, { rank: 2, characterId: b, damage: 700 }]);
  });

  test('같은 보고를 다시 보내도 한 번만 더해진다', async () => {
    const a = await makeCharacter(ctx);
    const entries = [{ characterId: a, damage: 500 }];
    const results = await Promise.all(Array.from({ length: 10 }, () => report(2, 'ch1-7', 1, entries)));
    assert.equal(results.filter((r) => r.applied).length, 1);
    assert.deepEqual(await rankingOf(2), [{ rank: 1, characterId: a, damage: 500 }]);
    // 다음 순번은 정상 반영된다.
    assert.equal((await report(2, 'ch1-7', 2, entries)).applied, true);
    // 한참 뒤에 지난 순번이 다시 와도 반영되지 않는다.
    assert.equal((await report(2, 'ch1-7', 1, entries)).applied, false);
    // 같은 채널이 재시작하면 시작값이 달라지므로 순번 1부터 다시 받는다.
    assert.equal((await report(2, 'ch1-8', 1, entries)).applied, true);
    assert.equal((await rankingOf(2))[0]!.damage, 1500);
    // 다른 보스, 다른 시즌의 순번과는 섞이지 않는다.
    assert.equal((await report(3, 'ch1-7', 1, entries)).applied, true);
    assert.equal((await boss.reportBossDamage(ctx.pool, { region: 'kr', bossId: 2, season: 's2', source: 'ch1-7', seq: 1, entries })).applied, true);
    assert.equal((await rankingOf(2))[0]!.damage, 1500);
  });

  test('Redis 가 죽어 있어도 보고와 순위 조회가 되고, 기록은 PostgreSQL 에 남는다', async () => {
    const deadRedis = createRedis('redis://127.0.0.1:1');
    const app = buildApp({ pool: ctx.pool, redis: deadRedis, serverKey: SERVER_KEY });
    await app.ready();
    try {
      const a = await makeCharacter(ctx);
      const payload = { region: 'kr', season: 's1', source: 'ch1-1', seq: 1, entries: [{ characterId: a, damage: 300 }] };
      const first = await app.inject({ method: 'POST', url: '/v1/bosses/4/damage', headers: headers(), payload });
      assert.deepEqual([first.statusCode, first.json()], [200, { applied: true, skipped: [] }]);
      const again = await app.inject({ method: 'POST', url: '/v1/bosses/4/damage', headers: headers(), payload });
      assert.deepEqual([again.statusCode, again.json()], [200, { applied: false, skipped: [] }]);
      const top = await app.inject({ method: 'GET', url: '/v1/bosses/4/ranking?region=kr&season=s1', headers: headers() });
      assert.deepEqual([top.statusCode, top.json()], [200, [{ rank: 1, characterId: a, damage: 300, name: (await ctx.pool.query('SELECT name FROM characters WHERE id = $1', [a])).rows[0].name }]]);
      const saved = await ctx.pool.query(`SELECT damage FROM boss_damage WHERE region = 'kr' AND boss_id = 4 AND season = 's1' AND character_id = $1`, [a]);
      assert.equal(saved.rows[0].damage, 300);
    } finally {
      await app.close();
      deadRedis.disconnect();
    }
  });

  test('없는 캐릭터와 다른 지역의 캐릭터는 건너뛰고 나머지는 반영한다', async () => {
    const a = await makeCharacter(ctx);
    const other = await makeCharacter(ctx, { region: 'tw' });
    const res = await report(5, 'ch1-1', 1, [{ characterId: 99999999, damage: 50 }, { characterId: a, damage: 40 }, { characterId: other, damage: 30 }]);
    assert.deepEqual(res, { applied: true, skipped: [other, 99999999].sort((x, y) => x - y) });
    assert.deepEqual(await rankingOf(5), [{ rank: 1, characterId: a, damage: 40 }]);
    // 전부 없는 캐릭터여도 실패하지 않는다. 실패로 답하면 월드 서버가 같은 보고를 끝없이 다시 보낸다.
    assert.deepEqual(await report(5, 'ch1-1', 2, [{ characterId: 99999998, damage: 1 }]), { applied: true, skipped: [99999998] });
  });

  test('한 보고에 같은 캐릭터가 여러 번 나오면 합쳐서 반영한다', async () => {
    const a = await makeCharacter(ctx);
    await report(6, 'ch1-1', 1, [{ characterId: a, damage: 1 }, { characterId: a, damage: 2 }, { characterId: a, damage: 3 }]);
    assert.deepEqual(await rankingOf(6), [{ rank: 1, characterId: a, damage: 6 }]);
  });

  test('잘못된 보고는 거절하고 순번을 쓰지 않는다', async () => {
    const a = await makeCharacter(ctx);
    const bad: [number, number, boss.BossDamageEntry[]][] = [
      [7, 1, [{ characterId: a, damage: 0 }]], [7, 1, [{ characterId: a, damage: -5 }]], [7, 1, [{ characterId: a, damage: boss.MAX_DAMAGE_PER_ENTRY + 1 }]],
      [7, 0, [{ characterId: a, damage: 1 }]], [7, 1, []], [7, 1, Array.from({ length: boss.MAX_BOSS_ENTRIES + 1 }, () => ({ characterId: a, damage: 1 }))],
      [-1, 1, [{ characterId: a, damage: 1 }]], [2_147_483_648, 1, [{ characterId: a, damage: 1 }]],
    ];
    for (const [bossId, seq, entries] of bad) {
      await assert.rejects(report(bossId, 'ch1-1', seq, entries), (e: unknown) => e instanceof AppError && e.status === 400, JSON.stringify([bossId, seq, entries.length]));
    }
    assert.deepEqual(await rankingOf(7), []);
    // 거절된 뒤에도 같은 순번으로 올바른 보고를 보낼 수 있다.
    assert.equal((await report(7, 'ch1-1', 1, [{ characterId: a, damage: boss.MAX_DAMAGE_PER_ENTRY }])).applied, true);
    const http = await ctx.app.inject({ method: 'POST', url: '/v1/bosses/2147483648/damage', headers: headers(), payload: { region: 'kr', season: 's1', source: 'x', seq: 1, entries: [{ characterId: a, damage: 1 }] } });
    // 월드 서버는 상태 코드를 볼 수 없다. 잘못된 보고는 200 응답의 rejected 로 알려야 버리고 다음으로 넘어간다.
    assert.deepEqual([http.statusCode, http.json()], [200, { applied: false, skipped: [], rejected: 'INVALID_BOSS_ID' }]);
    const read = await ctx.app.inject({ method: 'GET', url: '/v1/bosses/2147483648/ranking?region=kr&season=s1', headers: headers() });
    assert.equal(read.statusCode, 400);
  });

  test('누적 데미지는 상한에 머물고 오류를 내지 않는다', async () => {
    const a = await makeCharacter(ctx);
    await report(8, 'ch1-1', 1, [{ characterId: a, damage: 5 }]);
    await ctx.pool.query(`UPDATE boss_damage SET damage = $1 WHERE boss_id = 8 AND character_id = $2`, [boss.MAX_TOTAL_DAMAGE - 3, a]);
    assert.equal((await report(8, 'ch1-1', 2, [{ characterId: a, damage: boss.MAX_DAMAGE_PER_ENTRY }])).applied, true);
    assert.deepEqual(await rankingOf(8), [{ rank: 1, characterId: a, damage: boss.MAX_TOTAL_DAMAGE }]);
  });

  test('반영하다 실패하면 순번도 되돌아가, 같은 순번으로 다시 보낼 수 있다', async () => {
    const a = await makeCharacter(ctx);
    const b = await makeCharacter(ctx);
    await ctx.pool.query(`CREATE FUNCTION boss_fail() RETURNS trigger AS $$ BEGIN IF NEW.boss_id = 9 AND NEW.character_id = ${b} THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await ctx.pool.query('CREATE TRIGGER boss_fail_t BEFORE INSERT ON boss_damage FOR EACH ROW EXECUTE FUNCTION boss_fail()');
    const entries = [{ characterId: a, damage: 10 }, { characterId: b, damage: 20 }];
    try {
      await assert.rejects(report(9, 'ch1-1', 1, entries), /injected/);
    } finally {
      await ctx.pool.query('DROP TRIGGER boss_fail_t ON boss_damage');
      await ctx.pool.query('DROP FUNCTION boss_fail()');
    }
    assert.deepEqual(await rankingOf(9), [], '앞 캐릭터의 데미지도 남지 않는다');
    assert.equal((await report(9, 'ch1-1', 1, entries)).applied, true);
    assert.deepEqual(await rankingOf(9), [{ rank: 1, characterId: b, damage: 20 }, { rank: 2, characterId: a, damage: 10 }]);
  });

  test('데미지가 같으면 캐릭터 번호가 작은 쪽이 위이고, 요청한 개수만 돌려준다', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(await makeCharacter(ctx));
    await report(10, 'ch1-1', 1, ids.map((id, i) => ({ characterId: id, damage: i === 4 ? 900 : 100 })).reverse());
    assert.deepEqual(await rankingOf(10, 3), [
      { rank: 1, characterId: ids[4], damage: 900 }, { rank: 2, characterId: ids[0], damage: 100 }, { rank: 3, characterId: ids[1], damage: 100 },
    ]);
  });

  // 채널 8개가 각자 순번을 올리며 보고하는 동안, 이미 보낸 보고의 사본이 아무 때나 다시 도착한다.
  test('재전송과 늦은 사본이 무작위로 섞여도 캐릭터마다 합계가 정확하다', async () => {
    let seed = 20261225;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const chars: number[] = [];
    for (let i = 0; i < 12; i++) chars.push(await makeCharacter(ctx));
    const expected = new Map(chars.map((c) => [c, 0]));
    const extras: Promise<unknown>[] = [];
    let appliedCopies = 0;
    await Promise.all(Array.from({ length: 8 }, async (_, ch) => {
      const sent: boss.BossDamageEntry[][] = [];
      for (let seq = 1; seq <= 25; seq++) {
        const entries = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => ({ characterId: chars[Math.floor(rnd() * chars.length)]!, damage: 1 + Math.floor(rnd() * 1000) }));
        for (const e of entries) expected.set(e.characterId, expected.get(e.characterId)! + e.damage);
        sent.push(entries);
        // 같은 보고를 1~3번 동시에 보낸다. 그중 하나만 반영되어야 한다.
        const copies = await Promise.all(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => report(11, `ch${ch}-1`, seq, entries)));
        assert.equal(copies.filter((r) => r.applied).length, 1);
        // 예전 보고의 사본이 늦게 도착한다.
        if (rnd() < 0.5) {
          const old = 1 + Math.floor(rnd() * seq);
          extras.push(report(11, `ch${ch}-1`, old, sent[old - 1]!).then((r) => { if (r.applied) appliedCopies++; }));
        }
      }
    }));
    await Promise.all(extras);
    assert.equal(appliedCopies, 0);
    const saved = await ctx.pool.query(`SELECT character_id, damage FROM boss_damage WHERE region = 'kr' AND boss_id = 11 AND season = 's1'`);
    assert.deepEqual(new Map(saved.rows.map((r) => [r.character_id, r.damage])), new Map([...expected].filter(([, d]) => d > 0)));
    const top = await rankingOf(11, 100);
    assert.deepEqual(top.map((t) => t.damage), [...top.map((t) => t.damage)].sort((x, y) => y - x));
  });
});

describe('월드 보스 마감과 순위 보상', () => {
  const report = (bossId: number, source: string, seq: number, entries: boss.BossDamageEntry[]) =>
    boss.reportBossDamage(ctx.pool, { region: 'kr', bossId, season: 's1', source, seq, entries });
  const settle = (bossId: number, tiers: boss.BossRewardTier[]) =>
    boss.settleBoss(ctx.pool, { region: 'kr', bossId, season: 's1', title: '보스 보상', tiers });
  const mailsOf = async (id: number) => (await mail.listMails(ctx.pool, id)).filter((m) => m.title === '보스 보상');
  const TIERS = [{ fromRank: 1, toRank: 1, meso: 1000, itemCode: 4001, quantity: 2 }, { fromRank: 2, toRank: 3, meso: 300 }];

  test('순위 구간에 맞는 보상이 우편으로 가고, 구간 밖의 참가자는 받지 않는다', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await makeCharacter(ctx));
    // 뒤에 만든 캐릭터일수록 데미지가 크다. 3번째와 4번째는 데미지가 같아 번호가 작은 쪽이 위다.
    await report(500, 'ch1-1', 1, ids.map((id, i) => ({ characterId: id, damage: [10, 20, 30, 30, 50][i] })));
    assert.deepEqual(await settle(500, TIERS), { settled: true, participants: 5, rewarded: 3 });
    const first = await mailsOf(ids[4]);
    assert.equal(first.length, 1);
    assert.deepEqual([first[0].meso, first[0].item_code, first[0].quantity], [1000, 4001, 2]);
    assert.deepEqual((await mailsOf(ids[2])).map((m) => [m.meso, m.item_code, m.quantity]), [[300, null, 0]]);
    assert.deepEqual((await mailsOf(ids[3])).map((m) => m.meso), [300]);
    assert.equal((await mailsOf(ids[1])).length, 0);
    assert.equal((await mailsOf(ids[0])).length, 0);
    // 받은 우편은 보통 우편처럼 수령되고 원장에 남는다.
    await mail.claimMail(ctx.pool, ctx.redis, first[0].id, ids[4]);
    assert.equal(await mesoOf(ctx, ids[4]), 1000);
    assert.equal(await itemOf(ctx, ids[4], 4001), 2);
  });

  test('마감을 동시에 여러 번 요청해도 우편은 한 번만 간다', async () => {
    const a = await makeCharacter(ctx);
    const b = await makeCharacter(ctx);
    await report(501, 'ch1-1', 1, [{ characterId: a, damage: 9 }, { characterId: b, damage: 5 }]);
    const results = await Promise.all(Array.from({ length: 10 }, () => settle(501, TIERS)));
    assert.equal(results.filter((r) => r.settled).length, 1);
    assert.ok(results.every((r) => r.participants === 2 && r.rewarded === 2), '뒤에 온 요청도 처음 결과를 받는다');
    assert.equal((await mailsOf(a)).length, 1);
    assert.equal((await mailsOf(b)).length, 1);
    // 다른 보상으로 다시 마감해도 바뀌지 않는다.
    assert.equal((await settle(501, [{ fromRank: 1, toRank: 10, meso: 999_999 }])).settled, false);
    assert.equal((await mailsOf(a)).length, 1);
  });

  test('마감된 뒤에 온 보고는 더하지 않고 닫혔다고 알린다', async () => {
    const a = await makeCharacter(ctx);
    await report(502, 'ch1-1', 1, [{ characterId: a, damage: 9 }]);
    await settle(502, TIERS);
    assert.deepEqual(await report(502, 'ch1-1', 2, [{ characterId: a, damage: 100 }]), { applied: false, skipped: [], closed: true });
    assert.deepEqual(await boss.bossRanking(ctx.pool, 'kr', 502, 's1'), [{ rank: 1, characterId: a, damage: 9 }]);
    // 다른 시즌은 영향을 받지 않는다.
    assert.equal((await boss.reportBossDamage(ctx.pool, { region: 'kr', bossId: 502, season: 's2', source: 'ch1-1', seq: 1, entries: [{ characterId: a, damage: 1 }] })).applied, true);
  });

  test('마감과 보고가 동시에 몰려도, 반영됐다고 답한 보고만큼만 쌓이고 그 순위로 보상이 간다', async () => {
    const a = await makeCharacter(ctx);
    const b = await makeCharacter(ctx);
    await report(503, 'seed-1', 1, [{ characterId: b, damage: 205 }]);
    // a 는 보고가 21건 넘게 반영돼야 b 를 넘는다. 마감이 그 사이 어디에 끼어들든 결과가 서로 맞아야 한다.
    const reports = Array.from({ length: 40 }, (_, i) => report(503, `ch${i}-1`, 1, [{ characterId: a, damage: 10 }]));
    const [settled, ...answers] = await Promise.all([settle(503, [{ fromRank: 1, toRank: 1, meso: 77 }]), ...reports]);
    const applied = answers.filter((r) => r.applied).length;
    assert.equal(applied + answers.filter((r) => r.closed).length, 40, '모든 보고는 반영됐거나 닫혔다는 답을 받는다');
    const rank = await boss.bossRanking(ctx.pool, 'kr', 503, 's1');
    assert.equal(rank.find((r) => r.characterId === a)?.damage ?? 0, applied * 10);
    assert.equal(settled.rewarded, 1);
    const winner = applied * 10 > 205 ? a : b;
    assert.equal((await mailsOf(winner)).length, 1, '마감 시점의 1위가 보상을 받는다');
    assert.equal((await mailsOf(winner === a ? b : a)).length, 0);
  });

  test('잘못된 보상 구간은 거절하고 마감하지 않는다', async () => {
    const a = await makeCharacter(ctx);
    await report(504, 'ch1-1', 1, [{ characterId: a, damage: 9 }]);
    const bad: boss.BossRewardTier[][] = [
      [],
      [{ fromRank: 1, toRank: 3, meso: 1 }, { fromRank: 3, toRank: 5, meso: 1 }], // 겹침: 3위가 두 통 받는다
      [{ fromRank: 0, toRank: 1, meso: 1 }],
      [{ fromRank: 2, toRank: 1, meso: 1 }],
      [{ fromRank: 1, toRank: 1 }],                                   // 빈 보상
      [{ fromRank: 1, toRank: 1, meso: -1 }],
      [{ fromRank: 1, toRank: 1, meso: MAX_MESO + 1 }],
      [{ fromRank: 1, toRank: 1, itemCode: 4001 }],                  // 수량 없는 아이템
      [{ fromRank: 1, toRank: 1, quantity: 3 }],                     // 코드 없는 수량
      [{ fromRank: 1, toRank: 1, itemCode: 1999999, quantity: 1 }],  // 없는 장비
      [{ fromRank: 1, toRank: 1, itemCode: 1302000, quantity: 65 }], // 가질 수 있는 수를 넘는 장비
    ];
    for (const tiers of bad) await assert.rejects(settle(504, tiers), (e: AppError) => e.status === 400, JSON.stringify(tiers));
    assert.equal((await mailsOf(a)).length, 0);
    assert.equal((await report(504, 'ch1-1', 2, [{ characterId: a, damage: 1 }])).applied, true, '마감되지 않았으므로 보고를 계속 받는다');
  });

  test('보상 발송이 실패하면 마감도 되돌아가, 고쳐서 다시 마감할 수 있다', async () => {
    const a = await makeCharacter(ctx);
    await report(505, 'ch1-1', 1, [{ characterId: a, damage: 9 }]);
    // 아이템 번호가 DB 의 INT 범위를 넘어 우편 삽입이 실패한다.
    await assert.rejects(settle(505, [{ fromRank: 1, toRank: 1, itemCode: 3_000_000_000, quantity: 1 }]));
    assert.equal((await mailsOf(a)).length, 0);
    assert.deepEqual(await settle(505, TIERS), { settled: true, participants: 1, rewarded: 1 });
    assert.equal((await mailsOf(a)).length, 1);
  });

  test('마감은 순위가 아니라 캐릭터 번호 순으로 행을 잠가, 같은 캐릭터들의 보상 저장과 엇갈리지 않는다', async () => {
    const low = await makeCharacter(ctx);
    const high = await makeCharacter(ctx);
    await report(540, 'ch1-1', 1, [{ characterId: high, damage: 9 }, { characterId: low, damage: 5 }]); // 번호가 큰 쪽이 1위
    const other = await ctx.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM characters WHERE id = $1 FOR UPDATE', [low]);
      const settling = settle(540, TIERS);
      for (let i = 0; ; i++) {
        const waiting = await ctx.pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%mails%'`);
        if (waiting.rowCount! > 0) break;
        assert.ok(i < 200, '마감이 번호가 작은 캐릭터를 기다려야 한다');
        await new Promise((done) => setTimeout(done, 5));
      }
      // 마감은 아직 번호가 큰 캐릭터를 잡고 있지 않아야 한다. 잡고 있으면 여기서 바로 실패한다.
      await other.query('SELECT 1 FROM characters WHERE id = $1 FOR UPDATE NOWAIT', [high]);
      await other.query('COMMIT');
      assert.deepEqual(await settling, { settled: true, participants: 2, rewarded: 2 });
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  test('참가자가 없는 보스도 마감되고, 그 뒤의 보고는 받지 않는다', async () => {
    const a = await makeCharacter(ctx);
    assert.deepEqual(await settle(506, TIERS), { settled: true, participants: 0, rewarded: 0 });
    assert.equal((await report(506, 'ch1-1', 1, [{ characterId: a, damage: 9 }])).closed, true);
  });

  test('지난 시즌 정리는 마감된 뒤에만 되고, 정리한 뒤에도 늦은 보고를 받지 않는다', async () => {
    const a = await makeCharacter(ctx);
    await report(507, 'ch1-1', 1, [{ characterId: a, damage: 9 }]);
    await assert.rejects(boss.purgeBossSeason(ctx.pool, 'kr', 507, 's1'), (e: AppError) => e.status === 409 && e.code === 'NOT_SETTLED');
    assert.equal((await boss.bossRanking(ctx.pool, 'kr', 507, 's1')).length, 1, '보상을 보내기 전에는 순위를 지우지 않는다');
    await settle(507, TIERS);
    assert.deepEqual(await boss.purgeBossSeason(ctx.pool, 'kr', 507, 's1'), { deleted: 1 });
    assert.deepEqual(await boss.bossRanking(ctx.pool, 'kr', 507, 's1'), []);
    const left = await ctx.pool.query("SELECT count(*)::int AS n FROM boss_damage_sources WHERE region = 'kr' AND boss_id = 507");
    assert.equal(left.rows[0].n, 0);
    assert.equal((await report(507, 'ch1-1', 2, [{ characterId: a, damage: 9 }])).closed, true);
    assert.equal((await settle(507, TIERS)).settled, false, '정리한 시즌을 다시 마감해 우편을 또 보내지 못한다');
    assert.equal((await mailsOf(a)).length, 1);
  });

  test('참가자 3,000명의 보스를 마감해도 한 번에 끝나고 순위대로 우편이 간다', async () => {
    const made = await ctx.pool.query(
      `WITH acc AS (INSERT INTO accounts (region, external_id) SELECT 'kr', 'settle-' || g FROM generate_series(1, 3000) g RETURNING id, external_id)
       INSERT INTO characters (account_id, region, name) SELECT id, 'kr', external_id FROM acc RETURNING id`);
    const ids = made.rows.map((r) => r.id as number).sort((x, y) => x - y);
    for (let i = 0; i < ids.length; i += 200) {
      await report(508, 'ch1-1', i / 200 + 1, ids.slice(i, i + 200).map((id, k) => ({ characterId: id, damage: 1 + i + k })));
    }
    const res = await settle(508, [{ fromRank: 1, toRank: 10, meso: 5000 }, { fromRank: 11, toRank: 1000, meso: 100 }, { fromRank: 1001, toRank: 1_000_000, itemCode: 4002, quantity: 1 }]);
    assert.deepEqual(res, { settled: true, participants: 3000, rewarded: 3000 });
    const sums = await ctx.pool.query("SELECT meso, count(*)::int AS n FROM mails WHERE title = '보스 보상' AND character_id = ANY($1) GROUP BY meso ORDER BY meso", [ids]);
    assert.deepEqual(sums.rows, [{ meso: 0, n: 2000 }, { meso: 100, n: 990 }, { meso: 5000, n: 10 }]);
    assert.deepEqual((await mailsOf(ids[2999])).map((m) => m.meso), [5000], '데미지가 가장 큰 캐릭터가 1위 보상을 받는다');
  });

  test('HTTP 로 마감하고 정리한다', async () => {
    const a = await makeCharacter(ctx);
    const post = async (url: string, payload: object) => {
      const res = await ctx.app.inject({ method: 'POST', url, headers: headers(), payload });
      return { status: res.statusCode, body: res.json() };
    };
    assert.equal((await post('/v1/bosses/509/damage', { region: 'kr', season: 's1', source: 'ch1-1', seq: 1, entries: [{ characterId: a, damage: 5 }] })).body.applied, true);
    assert.equal((await post('/v1/admin/bosses/509/settle', { region: 'kr', season: 's1', title: '보스 보상', tiers: 'x' })).status, 400);
    assert.equal((await post('/v1/admin/bosses/509/purge', { region: 'kr', season: 's1' })).status, 409);
    assert.deepEqual(await post('/v1/admin/bosses/509/settle', { region: 'kr', season: 's1', title: '보스 보상', tiers: [{ fromRank: 1, toRank: 1, meso: 10 }] }),
      { status: 200, body: { settled: true, participants: 1, rewarded: 1 } });
    assert.deepEqual((await post('/v1/bosses/509/damage', { region: 'kr', season: 's1', source: 'ch1-1', seq: 2, entries: [{ characterId: a, damage: 5 }] })).body,
      { applied: false, skipped: [], closed: true });
    assert.deepEqual(await post('/v1/admin/bosses/509/purge', { region: 'kr', season: 's1' }), { status: 200, body: { deleted: 1 } });
    const noKey = await ctx.app.inject({ method: 'POST', url: '/v1/admin/bosses/509/settle', payload: {} });
    assert.equal(noKey.statusCode, 401);
  });
});

describe('HTTP API', () => {
  test('시작값은 동시에 요청해도, 같은 채널이 다시 요청해도 겹치지 않는다', async () => {
    const boots = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      ctx.app.inject({ method: 'POST', url: '/v1/instances/boot', headers: headers(), payload: { instanceId: `ch${i % 3}` } })));
    const ids = boots.map((r) => r.json().bootId as string);
    assert.equal(new Set(ids).size, 30);
  });

  test('서버 키가 없으면 거절한다', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/v1/regions/kr/channels' });
    assert.equal(res.statusCode, 401);
  });

  test('로그인부터 구매까지 한 흐름', async () => {
    const login = async (ext: string) => (await ctx.app.inject({ method: 'POST', url: '/v1/sessions/login', headers: headers(), payload: { region: 'kr', externalId: ext, channel: 1 } })).json();
    const s = await login('http-seller');
    const b = await login('http-buyer');
    const mk = async (accountId: number, name: string) => (await ctx.app.inject({ method: 'POST', url: '/v1/characters', headers: headers(), payload: { accountId, name } })).json();
    const seller = await mk(s.accountId, 'httpSeller');
    const buyer = await mk(b.accountId, 'httpBuyer');

    const grant = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...await batchRef(ctx.pool, 'http-1'), grants: [
      { characterId: seller.id, itemCode: ITEM, quantity: 2 }, { characterId: buyer.id, meso: 1000 },
    ] } });
    assert.equal(grant.statusCode, 200);

    const listed = await ctx.app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers('http-list-1'), payload: { sellerId: seller.id, itemCode: ITEM, quantity: 2, unitPrice: 100 } });
    assert.equal(listed.statusCode, 201);
    const bought = await ctx.app.inject({ method: 'POST', url: `/v1/market/listings/${listed.json().id}/buy`, headers: headers('http-buy-1'), payload: { buyerId: buyer.id } });
    assert.equal(bought.statusCode, 200);
    assert.equal(bought.json().paid, 200);

    const again = await ctx.app.inject({ method: 'POST', url: `/v1/market/listings/${listed.json().id}/buy`, headers: headers('http-buy-2'), payload: { buyerId: buyer.id } });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error, 'LISTING_CLOSED');

    const me = (await ctx.app.inject({ method: 'GET', url: `/v1/characters/${buyer.id}`, headers: headers() })).json();
    assert.equal(me.meso, 800);
    assert.deepEqual(me.inventory, [{ item_code: ITEM, quantity: 2 }]);
  });

  test('API 서버들의 시계가 서로 달라도 요청 제한이 느슨해지지 않는다', async () => {
    const real = Date.now;
    let passed = 0;
    try {
      for (let i = 0; i < 40; i++) {
        Date.now = () => real() + (i % 2) * 3_000; // 3초 차이 나는 서버 두 대가 번갈아 받는다
        const res = await ctx.app.inject({ method: 'POST', url: '/v1/market/listings/999999/buy', headers: headers(idem()), payload: { buyerId: 8_888_888 } });
        if (res.statusCode !== 429) passed++;
      }
    } finally {
      Date.now = real;
    }
    assert.ok(passed >= 10 && passed <= 14, `${passed}번 통과`); // 연속 10번, 도는 동안 초당 2번씩 충전
  });

  test('거래소 요청을 빠르게 반복하면 제한에 걸린다', async () => {
    const c = await makeCharacter(ctx, { meso: 1 });
    const codes: number[] = [];
    for (let i = 0; i < 15; i++) {
      const res = await ctx.app.inject({ method: 'POST', url: '/v1/market/listings/99999999/buy', headers: headers(`rl-${i}`), payload: { buyerId: c } });
      codes.push(res.statusCode);
    }
    assert.ok(codes.slice(0, 10).every((s) => s === 404), '처음 10번은 통과');
    assert.ok(codes.includes(429), '그 뒤는 제한');
  });

  test('빈 요청과 잘못된 형식에 500 을 돌려주지 않는다', async () => {
    const urls = ['/v1/sessions/login', '/v1/sessions/heartbeat', '/v1/sessions/logout', '/v1/sessions/logout/batch', '/v1/instances/boot', '/v1/characters',
      '/v1/market/listings', '/v1/market/listings/1/buy', '/v1/market/listings/1/cancel', '/v1/mails', '/v1/mails/1/claim'];
    for (const url of urls) {
      for (const payload of [undefined, {}, [], { sessions: [null], reports: [null], entries: [null], region: 'a\0b' }]) {
        const res = await ctx.app.inject({ method: 'POST', url, headers: headers(idem()), payload });
        assert.equal(res.statusCode, 400, `${url} ${JSON.stringify(payload)} -> ${res.statusCode} ${res.body}`);
      }
    }
    // 월드 서버가 묶어서 보내는 두 주소는 잘못된 내용을 200 응답의 rejected 로 알린다(월드 서버는 상태 코드를 볼 수 없다).
    for (const url of ['/v1/grants/batch', '/v1/bosses/1/damage']) {
      for (const payload of [undefined, {}, { grants: [null], entries: [null], region: 'a\0b' }]) {
        const res = await ctx.app.inject({ method: 'POST', url, headers: headers(), payload });
        assert.equal(res.statusCode, 200, `${url} ${JSON.stringify(payload)} -> ${res.statusCode} ${res.body}`);
        assert.equal(typeof res.json().rejected, 'string');
      }
    }
  });

  test('목록 개수에 0 이나 음수를 주면 전체를 돌려주지 않고 거절한다', async () => {
    for (const url of ['/v1/rankings/level/kr', '/v1/characters/1/trades', `/v1/market/history?region=kr&itemCode=${ITEM}`, `/v1/market/listings?region=kr&itemCode=${ITEM}`, '/v1/bosses/1/ranking?region=kr&season=s1']) {
      for (const limit of ['0', '-1', 'abc', '1.5']) {
        const res = await ctx.app.inject({ method: 'GET', url: `${url}${url.includes('?') ? '&' : '?'}limit=${limit}`, headers: headers() });
        assert.equal(res.statusCode, 400, `${url} limit=${limit}`);
      }
    }
  });

  test('운영 중에 Redis 가 끊겼다가 비어 있는 상태로 돌아와도 스스로 복구한다', { timeout: 30_000 }, async () => {
    // 서버와 Redis 사이에 중계기를 두고 끊었다 잇는다. 주소가 그대로인 재시작과 같다.
    const target = new URL(`redis://${ctx.redis.options.host}:${ctx.redis.options.port}`);
    const sockets = new Set<Socket>();
    const proxy = createServer((from) => {
      const to = connect(Number(target.port), target.hostname);
      for (const s of [from, to]) { sockets.add(s); s.on('error', () => {}); s.on('close', () => { from.destroy(); to.destroy(); sockets.delete(s); }); }
      from.pipe(to).pipe(from);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const redis = createRedis(`redis://127.0.0.1:${port}`);
    assert.equal(await waitForRedis(redis), true);
    const app = buildApp({ pool: ctx.pool, redis, serverKey: SERVER_KEY });
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: headers(idem()), payload });
    try {
      const seller = await makeCharacter(ctx, { items: { [ITEM]: 5 } });
      const listing = { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 800_000 };
      const user = (await post('/v1/sessions/login', { region: 'us', externalId: 'us-1', channel: 1 })).json();
      const beat = () => post('/v1/sessions/heartbeat', { region: 'us', channel: 1, sessions: [{ accountId: user.accountId, token: user.token }] });
      assert.equal((await beat()).statusCode, 200);

      proxy.close();
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => setTimeout(resolve, 300));
      const t = Date.now();
      assert.equal((await post('/v1/market/listings', listing)).statusCode, 201);
      assert.ok(Date.now() - t < 1_000, `${Date.now() - t}ms`);
      assert.equal((await beat()).statusCode, 503);

      for (const k of await ctx.redis.keys('*:us:*')) await ctx.redis.del(k); // 재시작으로 세션이 사라짐
      await new Promise<void>((resolve) => proxy.listen(port, '127.0.0.1', resolve));
      assert.equal(await waitForRedis(redis, 10_000), true, '스스로 다시 연결한다');
      const back = await beat();
      assert.equal(back.statusCode, 200);
      assert.deepEqual(back.json(), { expired: [] }, '접속 중이던 유저를 내보내지 않는다');
      assert.equal((await post('/v1/market/listings', listing)).statusCode, 201);
    } finally {
      await app.close();
      redis.disconnect();
      sockets.forEach((s) => s.destroy());
      proxy.close();
    }
  });

  test('연결은 되지만 응답이 없는 Redis 에도 거래소가 오래 걸리지 않는다', async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const hung = createRedis(`redis://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const app = buildApp({ pool: ctx.pool, redis: hung, serverKey: SERVER_KEY });
    try {
      const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
      const t = Date.now();
      const res = await app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers(idem()), payload: { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 900_000 } });
      assert.equal(res.statusCode, 201);
      assert.ok(Date.now() - t < 2_000, `${Date.now() - t}ms`);
    } finally {
      await app.close();
      hung.disconnect();
      server.close();
    }
  });

  test('없는 캐릭터나 범위를 벗어난 값은 500 이 아니라 404 / 400 으로 답한다', async () => {
    const noChar = await ctx.app.inject({ method: 'POST', url: '/v1/mails', headers: headers(idem()), payload: { characterId: 99999999, title: 't', meso: 1 } });
    assert.equal(noChar.statusCode, 404);
    const c = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const tooBig = await ctx.app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers(idem()), payload: { sellerId: c, itemCode: ITEM, quantity: 3_000_000_000, unitPrice: 1 } });
    assert.equal(tooBig.statusCode, 400);
  });

  test('Redis 가 죽었을 때 읽기와 재구성이 성공한 척하지 않는다', async () => {
    const deadRedis = createRedis('redis://127.0.0.1:1');
    const app = buildApp({ pool: ctx.pool, redis: deadRedis, serverKey: SERVER_KEY });
    await app.ready();
    try {
      for (const [method, url] of [
        ['GET', '/v1/regions/kr/channels'], ['GET', '/v1/rankings/level/kr'], ['GET', '/v1/rankings/level/kr/characters/1'],
        ['POST', '/v1/admin/rankings/rebuild'],
      ] as const) {
        const res = await app.inject({ method, url, headers: headers() });
        assert.equal(res.statusCode, 503, `${url}: ${res.body}`);
      }
    } finally {
      await app.close();
      deadRedis.disconnect();
    }
  });

  test('Redis 가 죽어도 거래소와 우편은 동작하고, 세션은 503 으로 답한다', async () => {
    const deadRedis = createRedis('redis://127.0.0.1:1'); // 운영과 같은 설정으로 확인한다
    const app = buildApp({ pool: ctx.pool, redis: deadRedis, serverKey: SERVER_KEY });
    await app.ready();
    try {
      const seller = await makeCharacter(ctx, { items: { [ITEM]: 2 } });
      const buyer = await makeCharacter(ctx, { meso: 1_000 });
      const startedAt = Date.now();
      const listed = await app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers(idem()), payload: { sellerId: seller, itemCode: ITEM, quantity: 2, unitPrice: 100 } });
      assert.equal(listed.statusCode, 201);
      const price = await app.inject({ method: 'GET', url: `/v1/market/price?region=kr&itemCode=${ITEM}`, headers: headers() });
      assert.equal(price.statusCode, 200);
      assert.equal(price.json().cached, false);
      const bought = await app.inject({ method: 'POST', url: `/v1/market/listings/${listed.json().id}/buy`, headers: headers(idem()), payload: { buyerId: buyer } });
      assert.equal(bought.statusCode, 200);
      assert.equal(await mesoOf(ctx, buyer), 800);
      assert.equal(await mesoOf(ctx, seller), 190);

      const mailId = await mail.sendMail(ctx.pool, idem(), { characterId: buyer, title: '보상', meso: 50 });
      const claims = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/v1/mails/${mailId}/claim`, headers: headers(), payload: { characterId: buyer } })));
      assert.equal(claims.filter((r) => r.statusCode === 200).length, 1, '문지기가 없어도 한 번만 지급된다');
      assert.equal(await mesoOf(ctx, buyer), 850);

      assert.ok(Date.now() - startedAt < 2_000, `Redis 를 기다리느라 느려지지 않는다 (${Date.now() - startedAt}ms)`);
      const health = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(health.statusCode, 200, 'Redis 가 없어도 서버는 정상으로 답한다');
      assert.deepEqual(health.json(), { ok: true, redis: false });

      const saved = await app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { ...await batchRef(ctx.pool, 'redis-down-1'), grants: [{ characterId: buyer, exp: totalExp(2, 10) }] } });
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(await progressOf(ctx, buyer), { level: 2, exp: 10 }, '랭킹 사본을 못 써도 저장은 된다');

      const login = await app.inject({ method: 'POST', url: '/v1/sessions/login', headers: headers(), payload: { region: 'kr', externalId: 'redis-down', channel: 1 } });
      assert.equal(login.statusCode, 503);
      assert.equal(login.json().error, 'REDIS_UNAVAILABLE');
    } finally {
      await app.close();
      deadRedis.disconnect();
    }
  });

  test('JSON 이 깨진 요청은 400, 이미 쓰인 캐릭터 이름은 409', async () => {
    const broken = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: { ...headers(), 'content-type': 'application/json' }, payload: '{"bootId":' });
    assert.equal(broken.statusCode, 400);
    const acc = (await ctx.pool.query(`INSERT INTO accounts (region, external_id) VALUES ('kr', 'dup-name') RETURNING id`)).rows[0].id;
    const create = () => ctx.app.inject({ method: 'POST', url: '/v1/characters', headers: headers(), payload: { accountId: acc, name: 'dup-name' } });
    assert.equal((await create()).statusCode, 201);
    const again = await create();
    assert.deepEqual([again.statusCode, again.json().error], [409, 'DUPLICATE']);
  });

  test('필수 값이 빠지면 400', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers('bad-1'), payload: { sellerId: 'x' } });
    assert.equal(res.statusCode, 400);
  });
});

describe('섞인 부하', () => {
  test('같은 캐릭터들에게 거래, 우편, 보상이 한꺼번에 몰려도 교착이 없고 메소와 아이템 총량이 맞는다', async () => {
    const SOLD = 2000777;
    const ids = await Promise.all(Array.from({ length: 6 }, () => makeCharacter(ctx, { region: 'mx', meso: 100_000, items: { [SOLD]: 100 } })));
    const pick = (n: number) => ids[n % ids.length]!;
    const deadlocks = async () => (await ctx.pool.query(`SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`)).rows[0].n as number;
    const before = await deadlocks();
    const listings = await Promise.all(Array.from({ length: 60 }, (_, i) =>
      market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: pick(i), itemCode: SOLD, quantity: 1, unitPrice: 100 })));
    const mails = await Promise.all(Array.from({ length: 60 }, async (_, i) => ({ to: pick(i), id: await mail.sendMail(ctx.pool, idem(), { characterId: pick(i), title: 'm', meso: 11, itemCode: SOLD, quantity: 1 }) })));
    const results = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => [
      market.buyListing(ctx.pool, ctx.redis, idem(), listings[i]!.id, pick(i + 1 + (i % 5))),
      market.cancelListing(ctx.pool, ctx.redis, listings[(i * 7) % 60]!.id, listings[(i * 7) % 60]!.sellerId),
      mail.claimMail(ctx.pool, ctx.redis, mails[i]!.id, mails[i]!.to),
      // 묶음 안의 순서를 일부러 거꾸로 섞는다. 잠그는 순서는 항상 id 순이어야 한다.
      applyGrantBatch(ctx.pool, ctx.redis, idem(), [...ids].sort(() => (i % 2 ? -1 : 1)).map((characterId) => ({ characterId, meso: 5, exp: 3, itemCode: SOLD, quantity: 1 }))),
      // 보스 데미지는 캐릭터 행을 참조한다. 같은 캐릭터를 잠그는 다른 작업들과 서로 기다리다 멈추면 안 된다.
      boss.reportBossDamage(ctx.pool, { region: 'mx', bossId: 50, season: 's1', source: `mix-${i}`, seq: 1, entries: [...ids].sort(() => (i % 2 ? 1 : -1)).map((characterId) => ({ characterId, damage: 2 })) }),
    ]).flat());
    const failed = results.filter((r) => r.status === 'rejected').map(codeOf);
    assert.deepEqual([...new Set(failed)], ['LISTING_CLOSED'], '이미 팔리거나 취소된 매물 말고는 실패하지 않는다');
    assert.equal(failed.length, 60, '매물마다 구매와 취소 중 하나만 된다');
    const total = (await ctx.pool.query(`SELECT sum(meso)::int AS meso, (SELECT sum(quantity)::int FROM inventory_items WHERE item_code = $1) AS items FROM characters WHERE region = 'mx'`, [SOLD])).rows[0];
    const fees = (await ctx.pool.query(`SELECT coalesce(sum(fee), 0)::int AS n FROM market_listings WHERE region = 'mx' AND status = 'sold'`)).rows[0].n;
    assert.deepEqual(total, { meso: 600_000 + 60 * 11 + 60 * 6 * 5 - fees, items: 600 + 60 + 360 });
    for (const id of ids) { const p = await progressOf(ctx, id); assert.equal(totalExp(p.level, p.exp), 180); }
    assert.deepEqual((await boss.bossRanking(ctx.pool, 'mx', 50, 's1')).map((r) => r.damage), ids.map(() => 120));
    await new Promise((resolve) => setTimeout(resolve, 1200)); // 통계는 조금 늦게 반영된다
    assert.equal(await deadlocks(), before);
  });

  test('교착으로 취소된 트랜잭션은 처음부터 다시 실행되어 한 번만 반영되고, 계속 실패하면 오류를 알린다', async () => {
    const [a, b] = [await makeCharacter(ctx), await makeCharacter(ctx)];
    let runs = 0;
    let bothLocked!: () => void;
    const ready = new Promise<void>((resolve) => { bothLocked = resolve; });
    let locked = 0;
    // 일부러 서로 반대 순서로 잠가 진짜 교착을 만든다.
    // 다시 실행할 때는 같은 순서로 잠근다. 또 교착이 나면 결과가 운에 달리기 때문이다.
    const cross = (from: number, to: number) => { let attempt = 0; return withTx(ctx.pool, async (tx) => {
      runs++;
      const [first, second] = ++attempt === 1 ? [from, to] : [a, b];
      await tx.query('UPDATE characters SET exp = exp + 1 WHERE id = $1', [first]);
      if (++locked === 2) bothLocked();
      await ready;
      await tx.query('UPDATE characters SET exp = exp + 1 WHERE id = $1', [second]);
    }); };
    await Promise.all([cross(a, b), cross(b, a)]);
    assert.ok(runs >= 3, '교착이 실제로 났다'); // 둘 다 취소되면 4번
    assert.deepEqual([(await progressOf(ctx, a)).exp, (await progressOf(ctx, b)).exp], [2, 2]);
    let tries = 0;
    await assert.rejects(withTx(ctx.pool, async () => { tries++; throw Object.assign(new Error('deadlock'), { code: '40P01' }); }), { code: '40P01' });
    assert.equal(tries, 3);
  });
});

describe('서버 시작과 종료', () => {
  test('종료할 때 받고 있던 요청은 끝까지 처리하고 답한 뒤 닫는다', async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as AddressInfo;
    await new Promise((resolve) => other.close(resolve));
    process.env.LOG_LEVEL = 'silent';
    const { host, port: redisPort } = ctx.redis.options;
    const server = await start({ databaseUrl: ctx.pool.options.connectionString!, redisUrl: `redis://${host}:${redisPort}`, serverKey: SERVER_KEY, port });
    const c = await makeCharacter(ctx);
    const holder = await ctx.pool.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE characters IN ACCESS EXCLUSIVE MODE');
    const url = `http://127.0.0.1:${port}/v1/grants/batch`;
    const ref = await batchRef(ctx.pool, 'shutdown-1');
    const post = () => fetch(url, { method: 'POST', headers: { ...headers(), 'content-type': 'application/json' }, body: JSON.stringify({ ...ref, grants: [{ characterId: c, meso: 77 }] }) });
    const waiting = post();                                       // 테이블이 잠겨 있어 처리 중에 멈춘다
    // DB 를 두 번 부르는 요청. 첫 조회에서 멈춰 있다가, 종료가 시작된 뒤에 두 번째 조회를 한다.
    const reading = fetch(`http://127.0.0.1:${port}/v1/characters/${c}`, { headers: headers() });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopped = server.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await holder.query('ROLLBACK');
    holder.release();
    const res = await waiting;
    assert.equal(res.status, 200);
    assert.equal((await reading).status, 200);
    const answeredAt = Date.now();
    await stopped;
    assert.ok(Date.now() - answeredAt < 5_000, '답한 뒤 남은 연결을 기다리지 않는다');
    assert.equal(await mesoOf(ctx, c), 77);
    await assert.rejects(post(), '닫힌 뒤에는 받지 않는다');
  });
});

describe('PostgreSQL 연결과 스키마', () => {
  test('DB 연결이 끊겨도 서버가 죽지 않고 다음 요청을 처리한다', async () => {
    const errors: string[] = [];
    const url = ctx.pool.options.connectionString!;
    const pool = createPool(url, 5, (err) => errors.push(err.message));
    const admin = createPool(url, 1, () => {});
    try {
      const idle = await Promise.all([1, 2, 3].map(async () => (await pool.query('SELECT pg_backend_pid() AS pid, pg_sleep(0.1)')).rows[0].pid));
      await admin.query('SELECT pg_terminate_backend(p) FROM unnest($1::int[]) p', [idle]); // 쉬고 있던 연결이 끊김
      // 풀이 알아채고 버릴 때까지 기다린다. 그 전에 온 요청은 끊긴 연결을 받아 503 이 될 수 있다(다시 보내면 된다).
      for (let i = 0; i < 100 && pool.totalCount > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(pool.totalCount, 0, '끊긴 연결을 풀이 버린다');
      let killedInUse = false;
      const inUse = withTx(pool, async (tx) => {
        const pid = (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await admin.query('SELECT pg_terminate_backend($1)', [pid]);                       // 쓰고 있던 연결이 끊김
        killedInUse = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
        await tx.query('SELECT 1');
      });
      await assert.rejects(inUse, (err) => isDbDown(err));
      assert.ok(killedInUse, '트랜잭션 도중에 끊긴 경우를 실제로 확인했다');
      assert.ok(errors.length >= 4, '끊긴 연결이 모두 기록된다');
      assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
    } finally {
      await pool.end();
      await admin.end();
    }
  });

  test('다른 작업이 행을 오래 잠가 시간이 초과되면 503 으로 답하고, 아무것도 바뀌지 않는다', async () => {
    const seller = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    const buyer = await makeCharacter(ctx, { meso: 100 });
    const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: ITEM, quantity: 1, unitPrice: 50 });
    const pool = createPool(ctx.pool.options.connectionString!, 1);
    await pool.query('SET statement_timeout = 200'); // 연결이 하나뿐이라 아래 요청도 이 설정을 쓴다. 운영은 10초.
    const app = buildApp({ pool, redis: ctx.redis, serverKey: SERVER_KEY });
    const holder = await ctx.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM market_listings WHERE id = $1 FOR UPDATE', [l.id]);
      const buy = (key: string) => app.inject({ method: 'POST', url: `/v1/market/listings/${l.id}/buy`, headers: headers(key), payload: { buyerId: buyer } });
      const blocked = await buy('blocked-buy');
      assert.deepEqual([blocked.statusCode, blocked.json().error], [503, 'DB_UNAVAILABLE']);
      assert.equal(await mesoOf(ctx, buyer), 100);
      await holder.query('ROLLBACK');
      assert.equal((await buy('blocked-buy')).statusCode, 200, '같은 키로 다시 보내면 처리된다');
    } finally {
      holder.release(true);
      await app.close();
      await pool.end();
    }
  });

  test('포트를 이미 쓰고 있으면 이유를 알려 준다', async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as AddressInfo;
    await assert.rejects(assertPortFree(port), new RegExp(`포트 ${port}`));
    await new Promise((resolve) => other.close(resolve));
    await assertPortFree(port);
  });

  test('DB 에 연결할 수 없으면 503 으로 답한다', async () => {
    const pool = createPool('postgres://postgres:x@127.0.0.1:1/postgres', 1, () => {});
    const app = buildApp({ pool, redis: ctx.redis, serverKey: SERVER_KEY });
    const res = await app.inject({ method: 'GET', url: '/v1/characters/1', headers: headers() });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error, 'DB_UNAVAILABLE');
    assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 503);
    await app.close();
    await pool.end();
  });

  test('예전 스키마로 만든 DB 에도 나중에 추가된 변경이 한 번씩만 적용된다', async () => {
    await ctx.pool.query('CREATE DATABASE old_db');
    const pool = createPool(ctx.pool.options.connectionString!.replace(/\/postgres$/, '/old_db'), 5);
    try {
      // 변경 이력을 기록하기 전의 서버가 만든 DB: 001 만 실행되어 있고 기록이 없다.
      await pool.query(readFileSync(new URL('../sql/001_schema.sql', import.meta.url), 'utf8'));
      const runs = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]); // 서버 세 대가 동시에 시작
      assert.equal(runs.filter((applied) => applied.length > 0).length, 1);
      await pool.query(`INSERT INTO accounts (region, external_id) VALUES ('kr', 'x')`);
      await assert.rejects(pool.query(`INSERT INTO characters (account_id, region, name, meso) VALUES (1, 'kr', 'x', $1)`, [MAX_MESO + 1]), { code: '23514' });
    } finally {
      await pool.end();
    }
  });
});

describe('감사', () => {
  test('모든 테스트가 끝난 뒤에도 원장 합계와 잔액이 일치한다', async () => {
    assert.deepEqual(await findMesoMismatch(ctx.pool), []);
    // 원장을 거치지 않고 잔액을 바꾸면 잡힌다.
    const c = await makeCharacter(ctx, { meso: 100 });
    await ctx.pool.query('UPDATE characters SET meso = meso + 999 WHERE id = $1', [c]);
    assert.deepEqual(await findMesoMismatch(ctx.pool), [{ characterId: c, meso: 1099, ledgerSum: 100 }]);
    await ctx.pool.query('UPDATE characters SET meso = 100 WHERE id = $1', [c]);
  });

  test('거래소를 거쳐 넘어간 아이템의 경로를 따라갈 수 있다', async () => {
    const CODE = 5000001;
    const a = await makeCharacter(ctx, { items: { [CODE]: 1 } });
    const b = await makeCharacter(ctx, { meso: 1_000 });
    const c = await makeCharacter(ctx, { meso: 1_000 });
    const l1 = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: a, itemCode: CODE, quantity: 1, unitPrice: 10 });
    await market.buyListing(ctx.pool, ctx.redis, idem(), l1.id, b);
    const l2 = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: b, itemCode: CODE, quantity: 1, unitPrice: 20 });
    await market.buyListing(ctx.pool, ctx.redis, idem(), l2.id, c);

    const flow = await traceItemFlow(ctx.pool, a, CODE);
    assert.equal(flow.truncated, false);
    assert.deepEqual(flow.flows.map((f) => [f.from, f.to, f.depth]), [[a, b, 1], [b, c, 2]]);
  });

  test('추적 단계의 상한을 넘어 이어지는 거래가 있을 때만 잘렸다고 알린다', async () => {
    const CODE = 5000004;
    const c: number[] = [];
    for (let i = 0; i < 7; i++) c.push(await makeCharacter(ctx));
    const sale = (i: number) => ctx.pool.query(
      `INSERT INTO market_listings (region, seller_id, item_code, quantity, unit_price, status, buyer_id, closed_at)
       VALUES ('kr', $1, $2, 1, 1, 'sold', $3, now() + make_interval(secs => $4))`, [c[i], CODE, c[i + 1], i]);
    for (let i = 0; i < 5; i++) await sale(i);
    const exact = await traceItemFlow(ctx.pool, c[0]!, CODE);
    assert.deepEqual([exact.flows.length, exact.truncated], [5, false]);
    await sale(5);
    const longer = await traceItemFlow(ctx.pool, c[0]!, CODE);
    assert.deepEqual([longer.flows.length, longer.truncated], [5, true]);
  });

  test('같은 캐릭터가 두 경로로 받았으면 먼저 받은 시점부터의 거래를 모두 따라간다', async () => {
    const CODE = 5000003;
    const [a, b, c, d] = [await makeCharacter(ctx), await makeCharacter(ctx), await makeCharacter(ctx), await makeCharacter(ctx)];
    const sale = (seller: number, buyer: number, at: number) => ctx.pool.query(
      `INSERT INTO market_listings (region, seller_id, item_code, quantity, unit_price, status, buyer_id, closed_at)
       VALUES ('kr', $1, $2, 1, 1, 'sold', $3, now() + make_interval(secs => $4))`, [seller, CODE, buyer, at]);
    await sale(c, d, 0);  // c 가 받기 전에 판 것. 관계없는 거래다.
    await sale(a, b, 100);
    await sale(b, c, 200);  // c 는 b 를 거쳐 먼저 받았고
    await sale(c, d, 500);
    await sale(a, c, 1000); // a 에게 직접 받은 것은 나중이다. 이 경로가 먼저 발견된다.
    const flow = await traceItemFlow(ctx.pool, a, CODE);
    assert.deepEqual(flow.flows.map((f) => [f.from, f.to, f.depth]), [[a, b, 1], [a, c, 1], [b, c, 2], [c, d, 3]]);
  });

  test('서로 사고판 고리가 있어도 같은 거래를 한 번씩만 세고 끝난다', async () => {
    const CODE = 5000002;
    const a = await makeCharacter(ctx, { meso: 1_000, items: { [CODE]: 1 } });
    const b = await makeCharacter(ctx, { meso: 1_000 });
    const ids: number[] = [];
    for (const [seller, buyer] of [[a, b], [b, a], [a, b], [b, a]] as const) {
      const l = await market.createListing(ctx.pool, ctx.redis, idem(), { sellerId: seller, itemCode: CODE, quantity: 1, unitPrice: 10 });
      await market.buyListing(ctx.pool, ctx.redis, idem(), l.id, buyer);
      ids.push(l.id);
    }
    const flow = await traceItemFlow(ctx.pool, a, CODE);
    assert.equal(flow.truncated, false);
    assert.deepEqual(flow.flows.map((f) => f.listingId).sort((x, y) => x - y), ids);
  });
});

describe('운영: 키, 정리, 지표', () => {
  test('운영 기능은 운영 키로만 열리고, 서버 키는 교체하는 동안 두 개를 모두 받는다', async () => {
    const app = buildApp({ pool: ctx.pool, redis: ctx.redis, serverKey: 'new-key', previousServerKey: 'old-key', adminKey: 'ops-key' });
    await app.ready();
    try {
      const c = await makeCharacter(ctx);
      const call = async (method: 'GET' | 'POST', url: string, k: string, payload?: object) =>
        (await app.inject({ method, url, headers: { 'x-server-key': k }, payload })).statusCode;
      for (const k of ['new-key', 'old-key']) assert.equal(await call('GET', `/v1/characters/${c}`, k), 200, k);
      assert.equal(await call('GET', `/v1/characters/${c}`, 'ops-key'), 401, '운영 키로 월드 서버의 기능을 쓸 수는 없다');
      assert.equal(await call('GET', `/v1/characters/${c}`, 'wrong'), 401);
      const admin: ['GET' | 'POST', string, object?][] = [
        ['POST', `/v1/characters/${c}/restriction`, { restricted: false }],
        ['POST', '/v1/admin/maintenance/purge', {}],
        ['POST', '/v1/admin/bosses/901/purge', { region: 'kr', season: 'none' }],
        ['GET', '/v1/admin/audit/item-flow?characterId=1&itemCode=1'],
        ['GET', '/metrics'],
      ];
      for (const [method, url, payload] of admin) {
        for (const k of ['new-key', 'old-key']) assert.equal(await call(method, url, k, payload), 401, `${url} ${k}`);
        assert.notEqual(await call(method, url, 'ops-key', payload), 401, url);
      }
      // 주소를 비틀어 적어도 운영 기능이 서버 키로 열리지 않는다.
      for (const url of ['/v1/admin/maintenance/purge/', '/v1//admin/maintenance/purge', '/V1/admin/maintenance/purge', '/v1/admin/maintenance/purge?x=1']) {
        const res = await app.inject({ method: 'POST', url, headers: { 'x-server-key': 'new-key' }, payload: {} });
        assert.ok([401, 404].includes(res.statusCode), `${url} -> ${res.statusCode}`);
      }
    } finally {
      await app.close();
    }
  });

  test('월드 서버가 x-error-in-body 를 붙이면 업무 오류를 200 응답의 error 로 받고, 인증 실패와 서버 장애는 그대로다', async () => {
    const c = await makeCharacter(ctx);
    const call = (extra: Record<string, string>, key = headers()) => ctx.app.inject({
      method: 'POST', url: '/v1/market/listings', headers: { ...key, 'idempotency-key': idem(), ...extra },
      payload: { sellerId: c, itemCode: ITEM, quantity: 1, unitPrice: 10 },
    });
    const plain = await call({});
    assert.deepEqual([plain.statusCode, plain.json()], [409, { error: 'INSUFFICIENT_ITEM' }]);
    const world = await call({ 'x-error-in-body': '1' });
    assert.deepEqual([world.statusCode, world.json()], [200, { error: 'INSUFFICIENT_ITEM' }]);
    const missing = await ctx.app.inject({ method: 'GET', url: '/v1/characters/999999999', headers: { ...headers(), 'x-error-in-body': '1' } });
    assert.deepEqual([missing.statusCode, missing.json()], [200, { error: 'NOT_FOUND' }]);
    const noKey = await call({ 'x-error-in-body': '1' }, { 'x-server-key': 'wrong' });
    assert.equal(noKey.statusCode, 401);
  });

  test('월드 서버가 읽는 응답에는 날짜 형식 문자열이 없다 (MSW 의 JSONDecode 가 해석하지 못한다)', async () => {
    const c = await makeCharacter(ctx);
    await ctx.app.inject({ method: 'POST', url: '/v1/mails', headers: headers(idem()), payload: { characterId: c, title: '날짜 확인', meso: 1, keepDays: 7 } });
    const other = await makeCharacter(ctx, { items: { [ITEM]: 1 } });
    await ctx.app.inject({ method: 'POST', url: '/v1/market/listings', headers: headers(idem()), payload: { sellerId: other, itemCode: ITEM, quantity: 1, unitPrice: 10 } });
    const dated = /"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
    for (const url of [`/v1/characters/${c}`, `/v1/characters/${c}/mails`, `/v1/market/listings?region=kr&itemCode=${ITEM}`, '/v1/rankings/level/kr?limit=5', `/v1/rankings/level/kr/characters/${c}`, '/v1/regions/kr/channels', '/v1/bosses/1/ranking?region=kr&season=s&limit=3']) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: headers() });
      assert.equal(res.statusCode, 200, url);
      assert.doesNotMatch(res.body, dated, url);
    }
    const mails = (await ctx.app.inject({ method: 'GET', url: `/v1/characters/${c}/mails`, headers: headers() })).json();
    assert.equal(mails[0].days_left, 7);
    assert.ok(Math.abs(mails[0].expires_at_unix - (Date.now() / 1000 + 7 * 86400)) < 120);
  });

  test('랭킹에는 닉네임이 보인다. 닉네임은 로그인할 때마다 맞추고, 겹쳐도 되며, 없으면 고정 이름이 보인다', async () => {
    const region = 'nick';
    const login = async (externalId: string, displayName?: string) => (await ctx.app.inject({
      method: 'POST', url: '/v1/sessions/login', headers: headers(),
      payload: { region, externalId, channel: 1, characterName: externalId, ...(displayName === undefined ? {} : { displayName }) },
    })).json().characters[0].id as number;
    const a = await login('nick-a', '  별빛  ');
    const b = await login('nick-b', '별빛');
    const c = await login('nick-c');
    const boot = (await ctx.pool.query('INSERT INTO instance_boots (instance_id) VALUES ($1) RETURNING id', ['nick'])).rows[0].id as number;
    await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { instanceId: 'nick', bootId: boot, seq: 1, grants: [{ characterId: a, exp: 900 }, { characterId: b, exp: 300 }, { characterId: c, exp: 100 }] } });
    await ctx.app.inject({ method: 'POST', url: '/v1/bosses/901/damage', headers: headers(), payload: { region, season: 'n', source: 'nick', seq: 1, entries: [{ characterId: a, damage: 5 }, { characterId: c, damage: 3 }] } });
    const levels = async () => ((await ctx.app.inject({ method: 'GET', url: `/v1/rankings/level/${region}`, headers: headers() })).json() as { name: string }[]).map((e) => e.name);
    assert.deepEqual(await levels(), ['별빛', '별빛', 'nick-c']);
    const bossNames = ((await ctx.app.inject({ method: 'GET', url: `/v1/bosses/901/ranking?region=${region}&season=n`, headers: headers() })).json() as { name: string }[]).map((e) => e.name);
    assert.deepEqual(bossNames, ['별빛', 'nick-c']);
    // 닉네임을 바꾸고 다시 들어오면 바뀐 이름이 보인다. 너무 긴 이름은 32자까지만 쓴다. 빈 이름은 무시한다.
    await login('nick-a', '가'.repeat(40));
    await login('nick-b', '   ');
    assert.deepEqual(await levels(), ['가'.repeat(32), '별빛', 'nick-c']);
  });

  test('운영 키를 정하지 않으면 운영 기능도 서버 키로 받는다(로컬 개발)', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics', headers: headers() });
    assert.equal(res.statusCode, 200);
  });

  test('지표: 주소 모양별 요청 수와 응답 시간, DB 연결 수, 버려진 묶음 수가 나온다', async () => {
    const c = await makeCharacter(ctx);
    await ctx.app.inject({ method: 'GET', url: `/v1/characters/${c}`, headers: headers() });
    await ctx.app.inject({ method: 'GET', url: '/v1/characters/999999999', headers: headers() });
    const read = async () => (await ctx.app.inject({ method: 'GET', url: '/metrics', headers: headers() })).body;
    const rejectedOf = (body: string) => Number(/batches_rejected_total\{kind="grants"\} (\d+)/.exec(body)![1]);
    const before = rejectedOf(await read());
    await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { instanceId: 'm', bootId: 1, seq: 1, grants: [] } });
    const body = await read();
    assert.match(body, /http_requests_total\{route="GET \/v1\/characters\/:id",status="200"\} \d+/);
    assert.match(body, /http_requests_total\{route="GET \/v1\/characters\/:id",status="404"\} \d+/);
    assert.ok(!body.includes(`/v1/characters/${c}"`), '값이 들어간 주소로 세지 않는다');
    assert.match(body, /http_request_duration_ms_bucket\{route="GET \/v1\/characters\/:id",le="\+Inf"\} \d+/);
    assert.match(body, /db_pool_connections\{state="waiting"\} \d+/);
    assert.equal(rejectedOf(body), before + 1);
  });

  test('우편 목록은 한 번에 정해진 수만 주고, 마지막 번호부터 이어 받을 수 있다', async () => {
    const c = await makeCharacter(ctx);
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push(await mail.sendMail(ctx.pool, idem(), { characterId: c, title: `m${i}`, meso: 1 }));
    const page = async (query: string) => (await ctx.app.inject({ method: 'GET', url: `/v1/characters/${c}/mails${query}`, headers: headers() }));
    const first = (await page('?limit=3')).json() as { id: number }[];
    assert.deepEqual(first.map((m) => m.id), ids.slice(0, 3));
    const rest = (await page(`?limit=100&afterId=${first.at(-1)!.id}`)).json() as { id: number }[];
    assert.deepEqual(rest.map((m) => m.id), ids.slice(3));
    assert.equal(((await page('')).json() as unknown[]).length, 7);
    assert.equal((await page('?limit=0')).statusCode, 400);
    assert.equal((await page('?afterId=x')).statusCode, 400);
  });

  test('정리: 기간이 지난 멱등 키, 지난 우편, 지난 시작 기록만 지우고 살아 있는 것은 남긴다', async () => {
    const { purgeExpired } = await import('../src/modules/maintenance.ts');
    const c = await makeCharacter(ctx);
    const days = (n: number) => new Date(Date.now() - n * 86_400_000);
    await ctx.pool.query(`INSERT INTO idempotency_keys (key, scope, created_at) VALUES ('purge-old', 't', $1), ('purge-new', 't', $2)`, [days(8), days(6)]);
    const mailRow = async (status: string, expires: Date, claimed: Date | null) => (await ctx.pool.query(
      `INSERT INTO mails (character_id, title, meso, status, expires_at, claimed_at) VALUES ($1, 'p', 1, $2, $3, $4) RETURNING id`,
      [c, status, expires, claimed])).rows[0].id as number;
    const gone = [await mailRow('unread', days(31), null), await mailRow('claimed', days(-5), days(31))];
    const kept = [await mailRow('unread', days(-1), null), await mailRow('unread', days(10), null), await mailRow('claimed', days(-5), days(3))];
    const boot = async (id: string, started: Date) => (await ctx.pool.query(
      'INSERT INTO instance_boots (instance_id, started_at) VALUES ($1, $2) RETURNING id', [id, started])).rows[0].id as number;
    const oldBoot = await boot('purge-ch', days(40));
    const midBoot = await boot('purge-ch', days(20));
    const lastBoot = await boot('purge-ch', days(10));
    const lonely = await boot('purge-idle', days(400)); // 그 채널의 마지막 기록. 오래돼도 남긴다(지금 돌고 있는 서버일 수 있다).

    const res = await ctx.app.inject({ method: 'POST', url: '/v1/admin/maintenance/purge', headers: headers(), payload: {} });
    assert.equal(res.statusCode, 200);
    const exists = async (table: string, column: string, value: unknown) =>
      (await ctx.pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [value])).rowCount === 1;
    assert.deepEqual([await exists('idempotency_keys', 'key', 'purge-old'), await exists('idempotency_keys', 'key', 'purge-new')], [false, true]);
    for (const id of gone) assert.equal(await exists('mails', 'id', id), false, `mail ${id}`);
    for (const id of kept) assert.equal(await exists('mails', 'id', id), true, `mail ${id}`);
    assert.deepEqual([await exists('instance_boots', 'id', oldBoot), await exists('instance_boots', 'id', midBoot), await exists('instance_boots', 'id', lastBoot), await exists('instance_boots', 'id', lonely)],
      [false, true, true, true]);
    assert.deepEqual(await purgeExpired(ctx.pool), { idempotencyKeys: 0, mails: 0, boots: 0 }, '다시 돌리면 지울 것이 없다');

    // 지워진 시작 기록의 번호로 온 묶음은 받지 않는다. 월드 서버는 되살린 묶음이면 버린다(두 번 지급되지 않는다).
    const late = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { instanceId: 'purge-ch', bootId: oldBoot, seq: 1, grants: [{ characterId: c, meso: 5 }] } });
    assert.equal(late.json().rejected, 'UNKNOWN_BOOT');
    assert.equal(await mesoOf(ctx, c), 0);
  });

  test('정리: 5,000줄이 넘어도 나눠서 전부 지우고, 두 곳에서 동시에 돌리면 한쪽만 돈다', async () => {
    const { purgeExpired } = await import('../src/modules/maintenance.ts');
    await ctx.pool.query(`INSERT INTO idempotency_keys (key, scope, created_at) SELECT 'bulk-purge-' || g, 't', now() - interval '9 days' FROM generate_series(1, 12000) g`);
    const [a, b] = await Promise.all([purgeExpired(ctx.pool), purgeExpired(ctx.pool)]);
    assert.equal(a.idempotencyKeys + b.idempotencyKeys, 12000);
    assert.ok(a.skipped === true || b.skipped === true || a.idempotencyKeys === 0 || b.idempotencyKeys === 0);
    assert.equal((await ctx.pool.query(`SELECT count(*)::int AS n FROM idempotency_keys WHERE key LIKE 'bulk-purge-%'`)).rows[0].n, 0);
  });

  test('메소 대사는 캐릭터가 한 묶음(1,000명)보다 많아도 전부 보고, 어긋난 캐릭터만 찾는다', async () => {
    const total = (await ctx.pool.query('SELECT count(*)::int AS n FROM characters')).rows[0].n as number;
    if (total <= 2100) {
      await ctx.pool.query(`INSERT INTO accounts (region, external_id) SELECT 'audit', 'audit-' || g FROM generate_series(1, 2100) g`);
      await ctx.pool.query(`INSERT INTO characters (account_id, region, name) SELECT id, 'audit', 'audit' || id FROM accounts WHERE region = 'audit'`);
    }
    const last = await makeCharacter(ctx, { meso: 30 }); // 가장 큰 번호라 마지막 묶음에 들어간다
    assert.deepEqual(await findMesoMismatch(ctx.pool), []);
    await ctx.pool.query('UPDATE characters SET meso = 77 WHERE id = $1', [last]); // 원장을 거치지 않고 잔액만 바뀜
    try {
      assert.deepEqual(await findMesoMismatch(ctx.pool), [{ characterId: last, meso: 77, ledgerSum: 30 }]);
    } finally {
      await ctx.pool.query('UPDATE characters SET meso = 30 WHERE id = $1', [last]);
    }
  });
});
