import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyGrantBatch, headers, itemOf, makeCharacter, mesoOf, progressOf, setup, totalExp, type Ctx } from './helpers.ts';
import { findMesoMismatch } from '../src/modules/audit.ts';
import { enhance } from '../src/modules/equipment.ts';
import { ITEMS, MONSTERS, QUESTS, SHOP, SKILLS } from '../src/gamedata.ts';
import { characterState } from '../src/modules/character.ts';
import { MAX_EQUIPMENT } from '../src/modules/wallet.ts';

let ctx: Ctx;
before(async () => { ctx = await setup(54341); });
after(async () => { await ctx.stop(); });

let n = 0;
const post = async (id: number, path: string, payload: object = {}, key = `p-${++n}`) => {
  const res = await ctx.app.inject({ method: 'POST', url: `/v1/characters/${id}/${path}`, headers: headers(key), payload });
  return { status: res.statusCode, body: res.json() };
};
const grant = (id: number, g: object) => applyGrantBatch(ctx.pool, ctx.redis, `pg-${++n}`, [{ characterId: id, ...g }]);
const toLevel = (id: number, level: number) => grant(id, { exp: totalExp(level, 0) });
const SWORD = 1302000, CAP = 1002043, RED = 2000000, SCROLL = 2043001;

describe('게임 데이터', () => {
  test('서로 가리키는 번호가 모두 있고, 되팔아 이득을 볼 수 있는 아이템이 없다', () => {
    for (const code of SHOP) assert.ok(ITEMS[code]?.buy, `상점 ${code}`);
    for (const [code, item] of Object.entries(ITEMS)) if (item.buy !== undefined) assert.ok(item.sell < item.buy, `되팔기 ${code}`);
    for (const q of Object.values(QUESTS)) {
      assert.ok(ITEMS[q.need.itemCode]);
      if (q.reward) assert.ok(ITEMS[q.reward.itemCode]);
      if (q.after !== undefined) assert.ok(QUESTS[q.after]);
      assert.ok(Object.values(MONSTERS).some((m) => m.drops.some((d) => d.itemCode === q.need.itemCode)), '모을 수 있는 아이템이다');
    }
    for (const m of Object.values(MONSTERS)) for (const d of m.drops) assert.ok(ITEMS[d.itemCode]);
    for (const s of Object.values(SKILLS)) assert.ok(s.maxLevel > 0);
  });
});

describe('장비', () => {
  test('새 캐릭터는 검을 입고 시작하고, 로그인 응답에 장비와 가방이 들어 있다', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/sessions/login', headers: headers(), payload: { region: 'kr', externalId: 'newbie', channel: 1, characterName: 'newbie' } });
    const c = res.json().characters[0];
    assert.equal(c.equipment.length, 1);
    assert.deepEqual([c.equipment[0].itemCode, c.equipment[0].slot, c.equipment[0].attack], [SWORD, 'weapon', ITEMS[SWORD]!.attack]);
    assert.deepEqual([c.inventory, c.skills, c.quests, c.job, c.sp], [[], [], [], 0, 0]);
    assert.doesNotMatch(res.body, /\d{4}-\d{2}-\d{2}T/, 'MSW 의 JSONDecode 는 날짜 문자열을 해석하지 못한다');
  });

  test('드롭으로 장비를 받으면 한 개가 한 행이 되고, 입고 벗을 수 있다. 같은 자리는 바꿔 입는다', async () => {
    const id = await makeCharacter(ctx);
    await grant(id, { itemCode: SWORD, quantity: 2 });
    const [a, b] = (await characterState(ctx.pool, id)).equipment;
    assert.equal((await post(id, 'equip', { equipId: a!.id })).body.equipment[0].slot, 'weapon');
    const swapped = (await post(id, 'equip', { equipId: b!.id })).body.equipment;
    assert.deepEqual(swapped.map((e: { slot: string | null }) => e.slot), [null, 'weapon']);
    assert.deepEqual((await post(id, 'unequip', { equipId: b!.id })).body.equipment.map((e: { slot: string | null }) => e.slot), [null, null]);
  });

  test('레벨이 모자라면 못 입고, 남의 장비는 없는 것으로 답한다', async () => {
    const id = await makeCharacter(ctx), other = await makeCharacter(ctx);
    await grant(id, { itemCode: CAP, quantity: 1 });
    const equipId = (await characterState(ctx.pool, id)).equipment[0]!.id;
    assert.equal((await post(id, 'equip', { equipId })).body.error, 'LEVEL_TOO_LOW');
    for (const [path, body] of [['equip', { equipId }], ['unequip', { equipId }], ['shop/sell', { equipId }]] as const) {
      assert.deepEqual([(await post(other, path, body)).status], [404]);
    }
    await toLevel(id, 5);
    assert.equal((await post(id, 'equip', { equipId })).status, 200);
  });

  test('장비를 동시에 여러 번 갈아입어도 한 자리에 하나만 남는다', async () => {
    const id = await makeCharacter(ctx);
    await grant(id, { itemCode: SWORD, quantity: 6 });
    const ids = (await characterState(ctx.pool, id)).equipment.map((e) => e.id);
    const res = await Promise.all(ids.map((equipId) => post(id, 'equip', { equipId })));
    assert.ok(res.every((r) => r.status === 200));
    assert.equal((await characterState(ctx.pool, id)).equipment.filter((e) => e.slot === 'weapon').length, 1);
  });

  test('가방이 차면 드롭은 그 장비만 건너뛰고, 상점은 메소를 돌려놓는다', async () => {
    const id = await makeCharacter(ctx, { meso: 1000 });
    await grant(id, { itemCode: SWORD, quantity: MAX_EQUIPMENT });
    const r = await applyGrantBatch(ctx.pool, ctx.redis, `pg-${++n}`, [{ characterId: id, itemCode: SWORD, quantity: 1 }, { characterId: id, itemCode: RED, quantity: 3 }, { characterId: id, itemCode: 1999999, quantity: 1 }]);
    assert.deepEqual(r.itemCapped.map((x) => x.itemCode), [SWORD, 1999999]);
    assert.equal(await itemOf(ctx, id, RED), 3);
    assert.equal((await post(id, 'shop/buy', { itemCode: SWORD, quantity: 1 })).body.error, 'ITEM_LIMIT');
    assert.equal(await mesoOf(ctx, id), 1000);
  });
});

describe('주문서 강화', () => {
  const ready = async (scrolls = 10) => {
    const id = await makeCharacter(ctx, { items: { [SCROLL]: scrolls } });
    await grant(id, { itemCode: SWORD, quantity: 1 });
    return { id, equipId: (await characterState(ctx.pool, id)).equipment[0]!.id };
  };

  test('성공하면 공격력이 오르고, 실패하면 횟수와 주문서만 줄어든다', async () => {
    const { id, equipId } = await ready();
    const won = await enhance(ctx.pool, `e-${++n}`, id, equipId, SCROLL, () => 59);
    assert.equal(won.success, true);
    const lost = await enhance(ctx.pool, `e-${++n}`, id, equipId, SCROLL, () => 60);
    assert.equal(lost.success, false);
    const e = lost.state.equipment[0]!;
    assert.deepEqual([e.attack, e.upgrades, e.slotsLeft], [ITEMS[SWORD]!.attack! + 2, 1, 5]);
    assert.equal(await itemOf(ctx, id, SCROLL), 8);
  });

  test('실패한 뒤 같은 키로 다시 보내도 다시 굴리지 않는다', async () => {
    const { id, equipId } = await ready();
    const key = `e-${++n}`;
    assert.equal((await enhance(ctx.pool, key, id, equipId, SCROLL, () => 99)).success, false);
    assert.equal((await enhance(ctx.pool, key, id, equipId, SCROLL, () => 0)).success, false);
    assert.equal(await itemOf(ctx, id, SCROLL), 9);
  });

  test('횟수를 다 쓰면 더 할 수 없고, 동시에 눌러도 횟수보다 많이 되지 않는다', async () => {
    const { id, equipId } = await ready(20);
    const res = await Promise.all(Array.from({ length: 12 }, () => post(id, 'enhance', { equipId, scrollCode: SCROLL })));
    assert.equal(res.filter((r) => r.status === 200).length, 7);
    assert.ok(res.filter((r) => r.status !== 200).every((r) => r.body.error === 'NO_UPGRADE_SLOT'));
    assert.equal(await itemOf(ctx, id, SCROLL), 13);
  });

  test('자리가 맞지 않는 주문서, 주문서가 아닌 아이템, 없는 주문서는 거절한다', async () => {
    const { id, equipId } = await ready(0);
    assert.equal((await post(id, 'enhance', { equipId, scrollCode: 2040002 })).body.error, 'SCROLL_MISMATCH');
    assert.equal((await post(id, 'enhance', { equipId, scrollCode: RED })).body.error, 'NOT_SCROLL');
    assert.equal((await post(id, 'enhance', { equipId, scrollCode: SCROLL })).body.error, 'INSUFFICIENT_ITEM');
    assert.equal((await characterState(ctx.pool, id)).equipment[0]!.slotsLeft, 7, '거절하면 횟수가 줄지 않는다');
  });
});

describe('NPC 상점', () => {
  test('데이터에 적힌 가격으로만 사고팔고, 같은 키는 한 번만 처리한다', async () => {
    const id = await makeCharacter(ctx, { meso: 1000 });
    const key = `s-${++n}`;
    const bought = await post(id, 'shop/buy', { itemCode: RED, quantity: 10, price: 1 }, key);
    assert.equal(bought.body.meso, 500);
    assert.equal((await post(id, 'shop/buy', { itemCode: RED, quantity: 10, price: 1 }, key)).body.meso, 500);
    assert.equal(await itemOf(ctx, id, RED), 10);
    assert.equal((await post(id, 'shop/sell', { itemCode: RED, quantity: 4 })).body.meso, 560);
    assert.equal((await post(id, 'shop/buy', { itemCode: RED, quantity: 1000 })).body.error, 'INSUFFICIENT_MESO');
    assert.equal((await post(id, 'shop/buy', { itemCode: 4000040, quantity: 1 })).body.error, 'NOT_FOR_SALE');
    for (const quantity of [0, -5, 1001]) {
      assert.equal((await post(id, 'shop/buy', { itemCode: RED, quantity })).body.error, 'INVALID_QUANTITY');
      assert.equal((await post(id, 'shop/sell', { itemCode: RED, quantity })).body.error, 'INVALID_QUANTITY');
    }
  });

  test('입은 장비는 팔 수 없고, 같은 장비를 동시에 팔아도 한 번만 팔린다', async () => {
    const id = await makeCharacter(ctx);
    await grant(id, { itemCode: SWORD, quantity: 1 });
    const equipId = (await characterState(ctx.pool, id)).equipment[0]!.id;
    await post(id, 'equip', { equipId });
    assert.equal((await post(id, 'shop/sell', { equipId })).body.error, 'EQUIPPED');
    await post(id, 'unequip', { equipId });
    const res = await Promise.all([1, 2, 3, 4].map(() => post(id, 'shop/sell', { equipId })));
    assert.equal(res.filter((r) => r.status === 200).length, 1);
    assert.equal(await mesoOf(ctx, id), ITEMS[SWORD]!.sell);
  });
});

describe('퀘스트', () => {
  test('맡고, 모으고, 끝내면 보상을 한 번만 받고 다음 퀘스트가 열린다', async () => {
    const id = await makeCharacter(ctx);
    assert.equal((await post(id, 'quests/1/complete')).body.error, 'QUEST_NOT_ACTIVE');
    await post(id, 'quests/1/accept');
    assert.equal((await post(id, 'quests/1/accept')).status, 200, '다시 맡아도 그대로다');
    assert.equal((await post(id, 'quests/1/complete')).body.error, 'INSUFFICIENT_ITEM');
    await grant(id, { itemCode: 4000019, quantity: 12 });
    const res = await Promise.all([1, 2, 3, 4, 5].map(() => post(id, 'quests/1/complete')));
    assert.equal(res.filter((r) => r.status === 200).length, 1);
    assert.deepEqual([await mesoOf(ctx, id), await itemOf(ctx, id, 4000019), await itemOf(ctx, id, RED)], [500, 2, 20]);
    const p = await progressOf(ctx, id);
    assert.equal(totalExp(p.level, p.exp), 200);
    assert.equal((await post(id, 'quests/1/accept')).body.error, 'QUEST_DONE');
    assert.equal((await post(id, 'quests/2/accept')).body.error, 'LEVEL_TOO_LOW');
    await toLevel(id, 5);
    assert.equal((await post(id, 'quests/2/accept')).status, 200);
  });

  test('앞 퀘스트를 끝내지 않으면 맡을 수 없고, 없는 퀘스트는 404', async () => {
    const id = await makeCharacter(ctx);
    await toLevel(id, 12);
    assert.equal((await post(id, 'quests/2/accept')).body.error, 'QUEST_LOCKED');
    assert.equal((await post(id, 'quests/99/accept')).status, 404);
  });
});

describe('전직과 스킬', () => {
  test('레벨 10 부터 전사가 되고, 남은 포인트만큼만 올릴 수 있다', async () => {
    const id = await makeCharacter(ctx);
    assert.equal((await post(id, 'job', { job: 100 })).body.error, 'LEVEL_TOO_LOW');
    await toLevel(id, 12);
    assert.equal((await post(id, 'skills', { skillCode: 1001004 })).body.error, 'WRONG_JOB');
    assert.equal((await post(id, 'job', { job: 100 })).body.sp, 7);
    const res = await Promise.all(Array.from({ length: 10 }, () => post(id, 'skills', { skillCode: 1001004 })));
    assert.equal(res.filter((r) => r.status === 200).length, 7);
    assert.ok(res.filter((r) => r.status !== 200).every((r) => r.body.error === 'NO_SKILL_POINT'));
    const c = await characterState(ctx.pool, id);
    assert.deepEqual([c.sp, c.skills], [0, [{ code: 1001004, level: 7 }]]);
    assert.equal((await post(id, 'job', { job: 200 })).body.error, 'INVALID_JOB');
  });

  test('최고 레벨을 넘지 못한다', async () => {
    const id = await makeCharacter(ctx);
    await toLevel(id, 20);
    await post(id, 'job', { job: 100 });
    for (let i = 0; i < 10; i++) assert.equal((await post(id, 'skills', { skillCode: 1000001 })).status, 200);
    assert.equal((await post(id, 'skills', { skillCode: 1000001 })).body.error, 'SKILL_MAX');
  });
});

describe('월드에서 쓴 포션', () => {
  test('묶음에 실려 온 만큼 빠지고, 가진 것보다 많으면 있는 만큼만 빠진다', async () => {
    const id = await makeCharacter(ctx, { items: { [RED]: 5 } });
    const batch = [{ characterId: id, itemCode: RED, quantity: 2, used: 3 }];
    await applyGrantBatch(ctx.pool, ctx.redis, 'use-1', batch);
    await applyGrantBatch(ctx.pool, ctx.redis, 'use-1', batch); // 재전송
    assert.equal(await itemOf(ctx, id, RED), 4);
    await grant(id, { itemCode: RED, used: 9 });
    assert.equal(await itemOf(ctx, id, RED), 0);
    const sum = await ctx.pool.query('SELECT sum(delta_qty)::int AS n FROM ledger WHERE character_id = $1 AND item_code = $2', [id, RED]);
    assert.equal(sum.rows[0].n, 0, '원장의 합이 가방과 같다');
    await assert.rejects(grant(id, { itemCode: RED, used: -1 }), { code: 'INVALID_GRANT' });
    await assert.rejects(grant(id, { used: 1 }), { code: 'INVALID_GRANT' });
  });
});

test('모든 거래 뒤에도 메소 잔액과 원장의 합이 같다', async () => {
  assert.deepEqual(await findMesoMismatch(ctx.pool), []);
});

test('게임 데이터는 한 곳에만 있다: 가격과 능력치를 sql 이나 모듈에 다시 적지 않는다', () => {
  for (const f of ['equipment', 'progression', 'wallet']) assert.doesNotMatch(readFileSync(new URL(`../src/modules/${f}.ts`, import.meta.url), 'utf8'), /\b(1302\d{3}|2000\d{3}|2043\d{3})\b/);
});
