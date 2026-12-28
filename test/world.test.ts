import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { headers, itemOf, makeCharacter, mesoOf, SERVER_KEY, setup, totalExp, type Ctx } from './helpers.ts';
import { createWorld, memoryStorage, type HttpHandler, type World } from './msw-sim.ts';
import { findMesoMismatch } from '../src/modules/audit.ts';

// 월드 스크립트(world/mlua)를 그대로 Lua 엔진에 올려 실제 백엔드에 붙인다.
// 입장 → 사냥 → 드롭 전송 → 퇴장이 이어지는지, 응답이 유실되거나 늦어도 맞는지 확인한다.
let ctx: Ctx;
before(async () => { ctx = await setup(54333); });
after(async () => { await ctx.stop(); });

// MSW 의 HTTP 함수처럼 2xx 가 아닌 응답은 본문을 비워서 돌려준다(Maker 에서 확인한 동작). 월드 스크립트는 상태 코드를 볼 수 없다.
const GETS: string[] = []; // 월드 서버가 보낸 조회 요청. 조회 결과를 재사용하는지 볼 때 쓴다.
const backend: HttpHandler = async (path, body, headers, method = 'POST') => {
  if (method === 'GET') GETS.push(path);
  const res = await ctx.app.inject(method === 'GET' ? { method, url: path, headers } : { method, url: path, headers, payload: body });
  return res.statusCode >= 200 && res.statusCode < 300 ? res.body : '';
};

const applyGrants = async (name: string, grants: { characterId: number; meso?: number; itemCode?: number; quantity?: number }[]) => {
  const boot = (await ctx.pool.query('INSERT INTO instance_boots (instance_id) VALUES ($1) RETURNING id', [name])).rows[0].id as number;
  const res = await ctx.app.inject({ method: 'POST', url: '/v1/grants/batch', headers: headers(), payload: { instanceId: name, bootId: boot, seq: 1, grants } });
  assert.equal(res.json().applied, grants.length);
};
const character = async (name: string) =>
  (await ctx.pool.query('SELECT id, level, exp FROM characters WHERE name = $1', [name])).rows[0] as { id: number; level: number; exp: number } | undefined;

const until = async (what: string, step: () => Promise<unknown>, ok: () => Promise<unknown>, max = 200) => {
  for (let i = 0; i < max; i++) { if (await ok()) return; await step(); }
  assert.fail(`끝나지 않음: ${what}`);
};

describe('월드 스크립트와 백엔드 연결', { timeout: 60_000 }, () => {
  test('입장 → 사냥 → 드롭 전송 → 퇴장', async () => {
    const calls: string[] = [];
    const w = await createWorld(SERVER_KEY, (p, b, h) => { calls.push(p); return backend(p, b, h); }, { InstanceId: 'e2e' });
    await w.run(`spawnMonster(0)`);
    await w.run(`enterWorld('hunter', 1)`);
    await until('로그인', () => w.frame(0.5), () => w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'hunter') ~= nil`));

    for (let i = 0; i < 20; i++) await w.frame(0.1); // 몬스터가 다가와 공격할 시간
    assert.ok((await w.run('return MONSTERS[1].Entity.attacks')) as number > 0, '몬스터도 옆에 있는 플레이어를 공격한다');
    // 몬스터를 3번 잡는다. 죽으면 숨었다가 부활한다.
    for (let kill = 1; kill <= 3; kill++) {
      await until('처치', async () => { await w.run(`hitMonster(1, 'hunter')`); await w.frame(0.1); }, () => w.run('return MONSTERS[1].Entity.visible == false'));
      // 메소와 아이템은 바닥에 떨어진다. 다가가서 주워야 받는다.
      await w.run(`USERS['hunter'].TransformComponent.WorldPosition = { x = MONSTERS[1].Entity.TransformComponent.WorldPosition.x, y = 0 }`);
      await until('줍기', () => w.run(`senderUserId = 'hunter' _GameServer:RequestPickUp()`), async () => (await w.run('return next(_DropManager.Shown) == nil')) as boolean);
      await until('부활', () => w.frame(0.25), () => w.run('return MONSTERS[1].Entity.visible == true'));
    }
    for (let i = 0; i < 12; i++) await w.frame(1); // 드롭 전송 주기(5초)를 넘긴다
    await w.run(`leaveWorld('hunter')`);

    const c = (await character('hunter'))!;
    assert.equal(await mesoOf(ctx, c.id), 21);
    assert.equal(await itemOf(ctx, c.id, 4000001), 3);
    // 필요 경험치: 1레벨 25. 30 을 얻었으므로 2레벨, 남은 경험치 5
    assert.deepEqual({ level: c.level, exp: c.exp }, { level: 2, exp: 5 });
    const pop = await ctx.app.inject({ method: 'GET', url: '/v1/regions/kr/channels', headers: { 'x-server-key': SERVER_KEY } });
    assert.equal(pop.json()[0].players, 0, '퇴장하면 채널 인원에서 빠진다');
    assert.deepEqual(await w.run('return #LOGS'), 0);
    assert.ok(calls.filter((p) => p === '/v1/grants/batch').length <= 3, '처치할 때마다 보내지 않는다');
  });

  test('몬스터의 공격 상자는 사거리까지 닿고, 같은 편은 공격 대상이 아니다', async () => {
    const w = await createWorld(SERVER_KEY, backend, { InstanceId: 'reach' });
    await w.run(`spawnMonster(0) spawnMonster(0.1) enterWorld('target', 1) enterWorld('friend', 1)`);
    for (let i = 0; i < 20; i++) await w.frame(0.1);
    // 상자는 몬스터 중심에 놓이므로 한쪽으로 닿는 거리는 폭의 절반이다.
    assert.equal(await w.run('return MONSTERS[1].Entity.attackSize.x / 2 >= MONSTERS[1].Brain.cfg.attackRange'), true);
    const canHit = (attacker: string, defender: string) => w.run(`
      local weapon = setmetatable({ Entity = ${attacker} }, { __index = SCRIPTS.BattleAttack })
      return weapon:IsAttackTarget(${defender}, 'melee')`);
    const [m1, m2, p1, p2] = ['MONSTERS[1].Entity', 'MONSTERS[2].Entity', `USERS['target']`, `USERS['friend']`] as const;
    assert.equal(await canHit(m1, p1), true);
    assert.equal(await canHit(p1, m1), true);
    assert.equal(await canHit(m1, m2), false);
    assert.equal(await canHit(p1, p2), false);
  });

  test('드롭 응답을 못 받아도 다시 보내서 정확히 한 번만 지급된다', async () => {
    let lost = 0;
    const w = await createWorld(SERVER_KEY, async (p, b, h) => {
      const res = await backend(p, b, h);
      if (p === '/v1/grants/batch' && lost < 2) { lost++; return null; } // 백엔드는 처리했지만 응답이 유실됨
      return res;
    }, { InstanceId: 'lossy' });
    await w.run(`enterWorld('unlucky', 1)`);
    for (let i = 0; i < 4; i++) await w.frame(1);
    await w.run(`_BackendClient:RewardKill('unlucky', 1, { meso = 40, items = {} })`);
    for (let i = 0; i < 25; i++) await w.frame(1);
    assert.equal(lost, 2);
    assert.equal(await mesoOf(ctx, (await character('unlucky'))!.id), 40);
    assert.equal(await w.run('return _GrantBatcherLogic:unsent(_BackendClient.Batcher)'), 0);
  });

  test('시작 응답이 늦어 프레임이 겹쳐도 시작 요청은 한 번이고, 그동안은 로그인시키지 않다가 시작한 뒤에 이어 간다', { timeout: 15_000 }, async () => {
    let boots = 0;
    const calls: string[] = [];
    const waiting: (() => void)[] = [];
    const w = await createWorld(SERVER_KEY, async (p, b, h) => {
      calls.push(p);
      if (p === '/v1/instances/boot') { boots++; await new Promise<void>((resolve) => waiting.push(resolve)); }
      return backend(p, b, h);
    }, { InstanceId: 'slow' });
    const running = [w.frame(1)];                      // 시작 요청이 응답을 기다린다
    await w.run(`enterWorld('early', 1)`);
    for (let i = 0; i < 12; i++) {                     // 그동안 12초가 지난다. 시작 요청을 보낸 프레임은 끝나지 않는다
      running.push(w.frame(1));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // 시작값이 없는 동안 생긴 보상은 번호를 정할 수 없어 적어 둘 수 없다. 그래서 그동안은 로그인시키지 않는다.
    assert.deepEqual(calls, ['/v1/instances/boot']);
    waiting.forEach((go) => go());
    await Promise.all(running);
    for (let i = 0; i < 3; i++) await w.frame(1);
    await w.run(`_BackendClient:RewardKill('early', 1, { meso = 9, items = {} })`);
    for (let i = 0; i < 12; i++) await w.frame(1);
    assert.equal(boots, 1);
    assert.equal(await mesoOf(ctx, (await character('early'))!.id), 9);
  });

  test('다른 채널에서 로그인하면 이쪽 유저를 내보내고, 새 접속은 건드리지 않는다', async () => {
    const w1 = await createWorld(SERVER_KEY, backend, { InstanceId: 'c1', Channel: 1 });
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'c2', Channel: 2 });
    await w1.run(`enterWorld('mover', 1)`);
    for (let i = 0; i < 3; i++) await w1.frame(1);
    await w2.run(`enterWorld('mover', 1)`);
    for (let i = 0; i < 9; i++) await w2.frame(1); // 채널 1 이 정리하기를 잠시 기다리다가 밀어낸다
    for (let i = 0; i < 35; i++) { await w1.frame(1); await w2.frame(1); }
    assert.equal(await w1.run('return KICKED[1]'), 'mover');
    assert.equal(await w2.run('return #KICKED'), 0);
    assert.equal(await w2.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'mover') ~= nil`), true);
  });

  test('백엔드가 잠시 응답하지 않아도 복구되면 로그인과 경험치 저장이 이어진다', async () => {
    let down = true;
    const w = await createWorld(SERVER_KEY, async (p, b, h) => (down ? null : backend(p, b, h)), { InstanceId: 'outage' });
    await w.run(`enterWorld('patient', 1)`);
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.equal(await character('patient'), undefined);
    down = false;
    for (let i = 0; i < 8; i++) await w.frame(1);
    await w.run(`_BackendClient:RewardKill('patient', 12, { meso = 3, items = {} })`);
    down = true;                                       // 저장하려는 순간 다시 끊긴다
    for (let i = 0; i < 35; i++) await w.frame(1);
    assert.equal((await character('patient'))!.exp, 0);
    down = false;
    for (let i = 0; i < 35; i++) await w.frame(1);
    const c = (await character('patient'))!;
    assert.equal(c.exp, 12);
    assert.equal(await mesoOf(ctx, c.id), 3);
  });

  test('저장이 진행 중일 때 채널을 옮겨도 새 채널은 최신 경험치로 시작한다', { timeout: 15_000 }, async () => {
    let release: (() => void) | undefined;
    let hold = false;
    const calls: string[] = [];
    const w1 = await createWorld(SERVER_KEY, async (p, b, h) => {
      calls.push(p);
      if (hold && p === '/v1/grants/batch') { hold = false; await new Promise<void>((resolve) => { release = resolve; }); }
      return backend(p, b, h);
    }, { InstanceId: 'from', Channel: 1 });
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'to', Channel: 2 });
    await w1.run(`enterWorld('hopper', 1)`);
    for (let i = 0; i < 4; i++) await w1.frame(1);
    await w1.run(`_BackendClient:RewardKill('hopper', 20, { meso = 0, items = {} })`);
    hold = true;
    const frames: Promise<void>[] = [];
    while (!release) { frames.push(w1.frame(1)); await new Promise((resolve) => setTimeout(resolve, 5)); }

    // 저장이 응답을 기다리는 동안 경험치를 더 얻고 채널 2 로 옮긴다.
    await w1.run(`_BackendClient:RewardKill('hopper', 4, { meso = 0, items = {} })`);
    calls.length = 0;
    await w1.run(`leaveWorld('hopper')`);
    for (let i = 0; i < 5; i++) await w1.frame(1);
    assert.deepEqual(calls, [], '저장보다 로그아웃이 먼저 나가지 않는다');
    await w2.run(`enterWorld('hopper', 1)`);
    for (let i = 0; i < 2; i++) await w2.frame(1);
    const expIn2 = () => w2.run(`local c = _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'hopper') return c and c.exp or -1`);
    assert.equal(await expIn2(), -1, '채널 1 이 끝날 때까지 기다린다');
    release();
    await Promise.all(frames);
    for (let i = 0; i < 4; i++) await w1.frame(1);
    for (let i = 0; i < 4; i++) await w2.frame(1);
    assert.equal(await expIn2(), 24);
  });

  test('옛 채널의 저장이 오래 막혀 새 채널이 먼저 시작해도, 양쪽에서 얻은 경험치가 모두 합쳐진다', { timeout: 15_000 }, async () => {
    let down = false;
    const w1 = await createWorld(SERVER_KEY, async (p, b, h) => (down ? null : backend(p, b, h)), { InstanceId: 'stuck', Channel: 1 });
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'fresh', Channel: 2 });
    await w1.run(`enterWorld('split', 1)`);
    for (let i = 0; i < 4; i++) await w1.frame(1);
    down = true;                                        // 채널 1 만 백엔드에 닿지 못한다
    await w1.run(`_BackendClient:RewardKill('split', 500, { meso = 5, items = {} })`);
    for (let i = 0; i < 6; i++) await w1.frame(1);
    await w1.run(`leaveWorld('split')`);
    await w2.run(`enterWorld('split', 1)`);
    for (let i = 0; i < 12; i++) await w2.frame(1);     // 기다리다가 밀어내고, 저장되기 전의 값으로 시작한다
    await w2.run(`_BackendClient:RewardKill('split', 30, { meso = 7, items = {} })`);
    for (let i = 0; i < 7; i++) await w2.frame(1);
    down = false;
    for (let i = 0; i < 12; i++) await w1.frame(1);     // 늦은 저장이 이제 도착한다
    const c = (await character('split'))!;
    assert.equal(totalExp(c.level, c.exp), 530);
    assert.equal(await mesoOf(ctx, c.id), 12);
    // 새 채널의 화면도 다음 저장 때 합쳐진 값으로 맞춰진다.
    await w2.run(`_BackendClient:RewardKill('split', 1, { meso = 0, items = {} })`);
    for (let i = 0; i < 7; i++) await w2.frame(1);
    const shown = await w2.run(`local c = _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'split') return c.level .. ':' .. c.exp`) as string;
    const [level, exp] = shown.split(':').map(Number) as [number, number];
    assert.equal(totalExp(level, exp), 531);
  });

  test('화면의 경험치는 저장된 값에 아직 저장이 확인되지 않은 양을 더한 값이다', async () => {
    let down = false;
    let during = '';
    const w: World = await createWorld(SERVER_KEY, async (p, b, h) => {
      if (p !== '/v1/grants/batch') return backend(p, b, h);
      if (down) return null;
      const res = await backend(p, b, h);
      const code = during;
      during = '';
      if (code) await w.run(code);                      // 저장 응답이 오는 사이에 한 마리를 더 잡는다
      return res;
    }, { InstanceId: 'shown' });
    const shown = () => w.run(`local c = _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'viewer') return c and c.exp or -1`);
    await w.run(`enterWorld('viewer', 1)`);
    for (let i = 0; i < 4; i++) await w.frame(1);
    during = `_BackendClient:RewardKill('viewer', 4, { meso = 0, items = {} })`;
    await w.run(`_BackendClient:RewardKill('viewer', 3, { meso = 0, items = {} })`);
    await until('첫 저장', () => w.frame(1), async () => during === '');
    assert.equal((await character('viewer'))!.exp, 3);
    assert.equal(await shown(), 7);

    // 저장이 막힌 채로 나갔다가 같은 채널로 돌아온다.
    down = true;
    await w.run(`leaveWorld('viewer')`);
    await w.run(`enterWorld('viewer', 1)`);
    await until('다시 로그인', () => w.frame(1), async () => await shown() !== -1);
    assert.equal((await character('viewer'))!.exp, 3);
    assert.equal(await shown(), 7);
    down = false;
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.equal((await character('viewer'))!.exp, 7);
    assert.equal(await shown(), 7);
  });

  test('이름이 이미 쓰인 유저는 기록을 남기고 천천히 다시 시도하며, 다른 유저의 입장을 막지 않는다', async () => {
    const owner = await ctx.pool.query(`INSERT INTO accounts (region, external_id) VALUES ('kr', 'name-owner') RETURNING id`);
    await ctx.app.inject({ method: 'POST', url: '/v1/characters', headers: headers(), payload: { accountId: owner.rows[0].id, name: 'taken' } });
    let logins = 0;
    const w = await createWorld(SERVER_KEY, (p, b, h) => { if (p === '/v1/sessions/login') logins++; return backend(p, b, h); }, { InstanceId: 'names' });
    await w.run(`enterWorld('taken', 1) enterWorld('fine', 1)`);
    for (let i = 0; i < 50; i++) await w.frame(1);
    assert.equal(logins, 2);
    assert.match(await w.run('return LOGS[1]') as string, /already in use: taken/);
    assert.equal(await w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'fine') ~= nil`), true);
  });

  test('백엔드가 끊긴 동안 레벨이 많이 올라도 복구되면 저장된다', async () => {
    let down = false;
    const w = await createWorld(SERVER_KEY, async (p, b, h) => (down ? null : backend(p, b, h)), { InstanceId: 'jump' });
    await w.run(`enterWorld('jumper', 1)`);
    for (let i = 0; i < 4; i++) await w.frame(1);
    down = true;
    await w.run(`_BackendClient:RewardKill('jumper', 3000, { meso = 0, items = {} })`);
    for (let i = 0; i < 35; i++) await w.frame(1);
    down = false;
    for (let i = 0; i < 35; i++) await w.frame(1);
    const level = await w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'jumper').level`) as number;
    assert.ok(level > 6, `레벨 ${level}`);
    assert.equal((await character('jumper'))!.level, level);
  });

  test('100명이 한꺼번에 들어오고 나가도 어떤 60초에도 요청 한도를 넘지 않는다', async () => {
    let now = 0;
    const sentAt: number[] = [];
    const w = await createWorld(SERVER_KEY, (p, b, h) => { sentAt.push(now); return backend(p, b, h); }, { InstanceId: 'rush' });
    const step = async (n: number) => { for (let i = 0; i < n; i++) { now++; await w.frame(1); } };
    const rewardAll = () => w.run(`for i = 1, 100 do
      if _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'rush' .. i) ~= nil then _BackendClient:RewardKill('rush' .. i, 1, { meso = 1, items = {} }) end
    end`);
    await w.run(`for i = 1, 100 do enterWorld('rush' .. i, 1) end`);
    for (let i = 0; i < 13; i++) { await step(10); await rewardAll(); }
    assert.equal(await w.run('return #_PlayerRegistryLogic:sessions(_BackendClient.Registry)'), 100, '모두 로그인된다');
    const before = sentAt.length;
    await w.run(`for i = 1, 100 do leaveWorld('rush' .. i) end`);
    await step(10);
    assert.ok(sentAt.length - before <= 12, `퇴장에 쓴 요청 ${sentAt.length - before}회`);
    const busiest = Math.max(...sentAt.map((from) => sentAt.filter((t) => t >= from && t <= from + 60).length));
    assert.ok(busiest <= 115, `가장 바쁜 60초에 ${busiest}회`);
    // 나간 유저의 경험치가 모두 저장되고 세션도 정리되었다.
    const db = await ctx.pool.query(`SELECT count(*)::int AS n FROM characters WHERE name LIKE 'rush%' AND exp > 0`);
    assert.equal(db.rows[0].n, 100);
    assert.equal(await w.run('return _PlayerRegistryLogic:hasLeaving(_BackendClient.Registry)'), false);
  });

  test('유저 요청이 계속 몰려도 합계가 한도를 넘지 않고, 로그인과 보상 저장과 생존 신호는 멈추지 않는다', async () => {
    let now = 0;
    const sent: { at: number; path: string }[] = [];
    const w = await createWorld(SERVER_KEY, (p, b, h) => { sent.push({ at: now, path: p }); return backend(p, b, h); }, { InstanceId: 'busy' });
    await w.run(`for i = 1, 20 do enterWorld('busy' .. i, 1) end`);
    for (let i = 0; i < 240; i++) {
      now++;
      await w.frame(1);
      await w.run(`for k = 1, 3 do _BackendClient:BuyListing(999999, ${1000 + (i % 40) * 3} + k, 'busy-${i}-' .. k) end`); // 120명이 번갈아 분당 180회
      if (i >= 100) await w.run(`_BackendClient:RewardKill('busy1', 1, { meso = 6, items = {} })`);
    }
    const busiest = Math.max(...sent.map((s) => sent.filter((t) => t.at >= s.at && t.at <= s.at + 60).length));
    assert.ok(busiest <= 115, `가장 바쁜 60초에 ${busiest}회`);
    assert.equal(await w.run('return #_PlayerRegistryLogic:sessions(_BackendClient.Registry)'), 20);
    const longestGap = (path: string, from: number) => {
      const at = [from, ...sent.filter((s) => s.path === path && s.at > from).map((s) => s.at), now];
      return Math.max(...at.slice(1).map((t, i) => t - at[i]!));
    };
    assert.ok(longestGap('/v1/grants/batch', 101) <= 15, `보상 저장 간격 ${longestGap('/v1/grants/batch', 101)}초`);
    assert.ok(longestGap('/v1/sessions/heartbeat', 30) <= 45, `생존 신호 간격 ${longestGap('/v1/sessions/heartbeat', 30)}초`); // 90초가 지나면 세션이 끊긴다
    for (let i = 0; i < 10; i++) { now++; await w.frame(1); }
    assert.equal(await mesoOf(ctx, (await character('busy1'))!.id), 140 * 6);
  });

  test('한 명이 구매를 계속 눌러도 같은 채널의 다른 유저는 거래할 수 있다', async () => {
    const w = await createWorld(SERVER_KEY, backend, { InstanceId: 'macro' });
    let blocked = 0;
    for (let i = 0; i < 180; i++) {
      await w.frame(1);
      await w.run(`for k = 1, 3 do MACRO = _BackendClient:BuyListing(999999, 666, 'macro-${i}-' .. k) end`);
      if (i % 10 === 5 && await w.run(`return _BackendClient:BuyListing(999999, 7, 'normal-${i}').error`) === 'BUSY') blocked++;
    }
    assert.equal(blocked, 0);
    assert.equal(await w.run('return MACRO.error'), 'BUSY');
  });

  test('백엔드 DB 를 되돌려 시작 기록이 사라져도 보상을 버리지 않고 이어서 저장한다', async () => {
    const w = await createWorld(SERVER_KEY, backend, { InstanceId: 'restored' });
    await w.run(`enterWorld('survivor', 1)`);
    for (let i = 0; i < 4; i++) await w.frame(1);
    const reward = () => w.run(`_BackendClient:RewardKill('survivor', 2, { meso = 5, items = {} })`);
    await reward();
    for (let i = 0; i < 7; i++) await w.frame(1);
    await ctx.pool.query(`DELETE FROM instance_boots WHERE instance_id = 'restored'`);
    await reward();
    for (let i = 0; i < 6; i++) await w.frame(1);
    await reward();
    for (let i = 0; i < 20; i++) await w.frame(1);
    assert.equal(await mesoOf(ctx, (await character('survivor'))!.id), 15);
    assert.equal(await w.run('return _GrantBatcherLogic:unsent(_BackendClient.Batcher)'), 0);
  });

  // 요청이 백엔드에 닿지 않음, 처리됐는데 응답이 안 옴, 두 번 전달됨, 월드가 포기한 뒤에야 늦게 도착함을 섞는다.
  // chaos.test.ts 와 달리 백엔드가 진짜라서 묶음의 멱등 처리, 세션 스크립트, 저장 순서까지 함께 확인한다.
  test('실제 백엔드에 유실·중복·늦은 도착을 섞고 채널을 계속 옮겨도, 유저마다 얻은 만큼 정확히 저장된다', async () => {
    let seed = 20261225;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let calm = false;
    let clock = 0;
    let late: { at: number; send: () => Promise<unknown> }[] = [];
    const seen = { lost: 0, noReply: 0, twice: 0, late: 0 };
    const flaky: HttpHandler = async (p, b, h) => {
      const r = calm ? 1 : rnd();
      if (r < 0.1) { seen.lost++; return null; }
      if (r < 0.2) { seen.noReply++; await backend(p, b, h); return null; }
      if (r < 0.3) { seen.twice++; return (await Promise.all([backend(p, b, h), backend(p, b, h)]))[1]!; }
      if (r < 0.4) { seen.late++; late.push({ at: clock + 1 + Math.floor(rnd() * 25), send: () => backend(p, b, h) }); return null; }
      return backend(p, b, h);
    };
    const users = Array.from({ length: 6 }, (_, i) => `chaos${i}`);
    const worlds: World[] = [];
    for (const ch of [1, 2, 3]) worlds.push(await createWorld(SERVER_KEY, flaky, { InstanceId: `chaos-${ch}`, Channel: ch }));
    const where = new Map<string, number>();
    const got = new Map(users.map((u) => [u, 0]));
    const step = async () => {
      clock++;
      const due = late.filter((l) => l.at <= clock);
      late = late.filter((l) => l.at > clock);
      const code = ['', '', ''];
      if (!calm) for (const u of users) {
        if (rnd() < 0.06) { // 다른 채널로 옮기거나 나간다
          const from = where.get(u);
          if (from !== undefined) code[from] += `if USERS['${u}'] then leaveWorld('${u}') end `;
          const to = Math.floor(rnd() * 4);
          if (to < 3) { where.set(u, to); code[to] += `enterWorld('${u}', 1) `; } else where.delete(u);
        }
        const at = where.get(u);
        if (at !== undefined && rnd() < 0.5) code[at] += `if _PlayerRegistryLogic:characterOf(_BackendClient.Registry, '${u}') then
          _BackendClient:RewardKill('${u}', 7, { meso = 3, items = { { code = 4000009, quantity = 2 } } }) got[#got + 1] = '${u}' end `;
      }
      // 늦게 도착한 요청은 다른 요청과 동시에 처리된다.
      await Promise.all([...due.map((l) => l.send()), (async () => {
        for (const [i, w] of worlds.entries()) {
          const names = await w.run(`local got = {} ${code[i]} return table.concat(got, ',')`) as string;
          await w.frame(1);
          for (const u of names.split(',').filter(Boolean)) got.set(u, got.get(u)! + 1);
        }
      })()]);
    };
    for (let i = 0; i < 400; i++) await step();
    calm = true;
    for (let i = 0; i < 40; i++) await step();
    assert.ok(Object.values(seen).every((n) => n > 10), JSON.stringify(seen));
    for (const u of users) {
      const c = (await character(u))!;
      const kills = got.get(u)!;
      assert.ok(kills > 0, u);
      assert.deepEqual([totalExp(c.level, c.exp), await mesoOf(ctx, c.id), await itemOf(ctx, c.id, 4000009)], [kills * 7, kills * 3, kills * 2], u);
    }
  });

  test('100명이 쉬지 않고 사냥해도 보낼 보상이 끝없이 쌓이지 않는다', async () => {
    const w = await createWorld(SERVER_KEY, backend, { InstanceId: 'crowd' });
    await w.run(`for i = 1, 100 do enterWorld('crowd' .. i, 1) end`);
    for (let i = 0; i < 105; i++) await w.frame(1);
    const unsent: number[] = [];
    for (let i = 0; i < 120; i++) {
      // 한 명이 1초에 한 마리, 아이템 3종. 합치지 않으면 1초에 400건이 쌓인다.
      await w.run(`for i = 1, 100 do _BackendClient:RewardKill('crowd' .. i, 1, { meso = 1, items = {
        { code = 1, quantity = 1 }, { code = 2, quantity = 1 }, { code = 3, quantity = 1 } } }) end`);
      await w.frame(1);
      unsent.push(await w.run('return _GrantBatcherLogic:unsent(_BackendClient.Batcher)') as number);
    }
    assert.ok(Math.max(...unsent) <= 400, `최대 ${Math.max(...unsent)}건`); // 100명 × 4종류
    for (let i = 0; i < 20; i++) await w.frame(1);
    const sum = await ctx.pool.query(`SELECT sum(meso)::int AS meso, min(meso)::int AS least FROM characters WHERE name LIKE 'crowd%'`);
    assert.deepEqual(sum.rows[0], { meso: 12000, least: 120 });
  });

  test('보스를 때린 데미지는 몇 초에 한 번 묶여 저장되고, 응답을 못 받아 다시 보내도 한 번만 더해진다', async () => {
    let lost = 0;
    const calls: string[] = [];
    const w = await createWorld(SERVER_KEY, async (p, b, h) => {
      const res = await backend(p, b, h);
      if (p === '/v1/bosses/77/damage') { calls.push(b); if (lost < 2) { lost++; return null; } } // 백엔드는 처리했지만 응답이 유실됨
      return res;
    }, { InstanceId: 'bossch' });
    await w.run(`_GameData.Monsters.test.hp = 1000000 _GameData.Monsters.test.bossId = 77 spawnMonster(0) _GameServer.BossSeason = 'w1'`);
    await w.run(`enterWorld('raider1', 1) enterWorld('raider2', 1)`);
    await until('로그인', () => w.frame(0.5), () => w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'raider1') ~= nil and _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'raider2') ~= nil`));
    const hpBefore = await w.run('return MONSTERS[1].Brain.hp') as number;
    for (let i = 0; i < 30; i++) { await w.run(`hitMonster(1, 'raider1') hitMonster(1, 'raider1') hitMonster(1, 'raider2')`); await w.frame(0.5); }
    const dealt = hpBefore - (await w.run('return MONSTERS[1].Brain.hp') as number);
    assert.ok(dealt > 0);
    await until('보고 끝', () => w.frame(1), async () => (await w.run('return _BossDamageBatcherLogic:unsent(_BackendClient.BossBatcher)')) === 0);
    const [c1, c2] = [(await character('raider1'))!, (await character('raider2'))!];
    const rows = (await ctx.pool.query(`SELECT character_id, damage FROM boss_damage WHERE region = 'kr' AND boss_id = 77 AND season = 'w1' ORDER BY damage DESC`)).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].damage + rows[1].damage, dealt, '깎인 체력만큼만 저장된다(유실된 응답 때문에 두 번 더해지지 않는다)');
    assert.equal(rows[0].character_id, c1.id);
    assert.equal(rows[1].character_id, c2.id);
    assert.ok(calls.length <= 9, `때릴 때마다 보내지 않는다: ${calls.length}`);
    assert.equal(lost, 2);

    // 마감된 뒤에 온 데미지는 버리고, 계속 다시 보내지 않는다.
    const settle = await ctx.app.inject({ method: 'POST', url: '/v1/admin/bosses/77/settle', headers: headers(), payload: { region: 'kr', season: 'w1', title: '보스 보상', tiers: [{ fromRank: 1, toRank: 1, meso: 100 }] } });
    assert.deepEqual(settle.json(), { settled: true, participants: 2, rewarded: 1 });
    const before = calls.length;
    await w.run(`hitMonster(1, 'raider2')`);
    for (let i = 0; i < 12; i++) await w.frame(1);
    assert.equal(calls.length, before + 1);
    assert.equal(await w.run('return _BossDamageBatcherLogic:unsent(_BackendClient.BossBatcher)'), 0);
    assert.ok((await w.run(`return table.concat(LOGS, '|')`) as string).includes('after settlement'));
    const after = (await ctx.pool.query(`SELECT sum(damage)::bigint AS total FROM boss_damage WHERE boss_id = 77`)).rows[0].total;
    assert.equal(after, dealt);
  });

  test('모든 흐름이 끝난 뒤 원장과 잔액이 일치한다', async () => {
    assert.deepEqual(await findMesoMismatch(ctx.pool), []);
  });
});

describe('유저 화면의 요청 (GameServer)', { timeout: 60_000 }, () => {
  // 클라이언트가 서버 함수를 부르는 것을 흉내 낸다. MSW 는 부른 유저를 senderUserId 로 알려 주고, 답은 그 유저에게만 보낸다.
  const SETUP = `_GameServer.DebugActions = true
    RECEIVED = {}
    STATES = {}
    _GameClient.Receive = function(self, kind, json, userId)
      -- 캐릭터 값과 획득 알림은 요청의 답이 아니라 바뀔 때마다 서버가 보내는 것이다.
      if kind == 'state' then STATES[userId] = json return end
      if kind == 'gained' then return end
      RECEIVED[#RECEIVED + 1] = { kind = kind, json = json, userId = userId }
    end`;
  const stateOf = async (w: World, user: string) => {
    await w.run(`STATES['${user}'] = nil senderUserId = '${user}' _GameServer:RequestState()`);
    await until('캐릭터 값', () => w.frame(0.2), () => w.run(`return STATES['${user}'] ~= nil`), 5);
    return JSON.parse(await w.run(`return STATES['${user}']`) as string);
  };
  const ask = async (w: World, user: string, call: string) => {
    await w.run(`RECEIVED = {} senderUserId = '${user}' _GameServer:${call}`);
    const n = await w.run('return #RECEIVED') as number;
    assert.equal(n, 1, `${call}: 답 ${n}개`);
    assert.equal(await w.run('return RECEIVED[1].userId'), user, '답은 요청한 유저에게만 간다');
    return { kind: await w.run('return RECEIVED[1].kind') as string, data: JSON.parse(await w.run('return RECEIVED[1].json') as string) };
  };
  const enter = async (w: World, user: string) => {
    await w.run(`enterWorld('${user}', 1)`);
    await until(`${user} 로그인`, () => w.frame(0.5), () => w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, '${user}') ~= nil`));
    return (await character(user))!.id;
  };
  const world = async (id: string) => {
    const w = await createWorld(SERVER_KEY, backend, { InstanceId: id });
    await w.run(SETUP);
    return w;
  };

  test('사냥 → 저장 → 가방과 메소가 화면에 온다. 로그인 전에는 NOT_READY', async () => {
    const w = await world('ui1');
    await w.run(`enterWorld('ui-hunter', 1)`);
    assert.deepEqual(await stateOf(w, 'ui-hunter'), { error: 'NOT_READY' });
    await until('로그인', () => w.frame(0.5), () => w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'ui-hunter') ~= nil`));
    for (let i = 0; i < 30; i++) {
      const hunt = await ask(w, 'ui-hunter', 'RequestHunt()');
      assert.equal(hunt.kind, 'hunt');
      assert.equal(hunt.data.exp, 10);
    }
    const progress = await stateOf(w, 'ui-hunter');
    assert.ok(progress.level >= 4, `경험치 300 이면 레벨이 오른다: ${progress.level}`);
    assert.ok(progress.unsent > 0, '아직 저장되지 않은 보상이 있다고 알려 준다');
    for (let i = 0; i < 8; i++) await w.frame(1);
    const state = await stateOf(w, 'ui-hunter');
    const id = (await character('ui-hunter'))!.id;
    assert.equal(state.meso, await mesoOf(ctx, id));
    assert.ok(state.meso > 0);
    assert.equal(progress.meso, state.meso, '저장되기 전에도 화면에는 얻은 만큼 보인다');
    assert.equal(state.unsent, 0);
    const potions = (state.inventory ?? []).find((i: { item_code: number }) => i.item_code === 2000000);
    assert.equal(potions?.quantity ?? 0, await itemOf(ctx, id, 2000000));
    assert.equal(state.level, progress.level);
  });

  test('시험용 버튼을 끄면 사냥과 보스 공격 요청은 아무 일도 하지 않는다', async () => {
    const w = await world('ui2');
    const id = await enter(w, 'ui-nodebug');
    assert.equal(await (await createWorld(SERVER_KEY, backend, { InstanceId: 'ui2-default' })).run('return _GameServer.DebugActions'), false, '기본값은 꺼짐');
    await w.run('_GameServer.DebugActions = false');
    assert.equal((await stateOf(w, 'ui-nodebug')).debug, false);
    await w.run(`RECEIVED = {} senderUserId = 'ui-nodebug' _GameServer:RequestHunt() _GameServer:RequestBossHit()`);
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.equal(await w.run('return #RECEIVED'), 0);
    assert.equal(await mesoOf(ctx, id), 0);
    assert.equal(await w.run('return _GrantBatcherLogic:unsent(_BackendClient.Batcher) + _BossDamageBatcherLogic:unsent(_BackendClient.BossBatcher)'), 0);
  });

  test('거래소: 등록 → 다른 유저가 조회 · 구매, 내 매물은 살 수 없고 취소할 수 있으며, 실패 이유가 화면까지 온다', async () => {
    const w = await world('ui3');
    const seller = await enter(w, 'ui-seller');
    const buyer = await enter(w, 'ui-buyer');
    await applyGrants('ui3-seed', [{ characterId: seller, itemCode: 2000, quantity: 5 }, { characterId: buyer, meso: 250 }]);

    assert.deepEqual((await ask(w, 'ui-seller', 'RequestSell(2000, 2, 100)')).data.ok, true);
    assert.deepEqual((await ask(w, 'ui-seller', 'RequestSell(2000, 1, 300)')).data.ok, true);
    assert.equal((await ask(w, 'ui-seller', 'RequestSell(2000, 99, 100)')).data.error, 'INSUFFICIENT_ITEM');
    assert.equal(await itemOf(ctx, seller, 2000), 2, '올린 만큼 가방에서 빠진다');

    const seen = (await ask(w, 'ui-buyer', 'RequestMarket(2000)')).data;
    assert.equal(seen.me, buyer);
    const mine = seen.data.filter((l: { sellerId: number }) => l.sellerId === seller);
    assert.deepEqual(mine.map((l: { quantity: number; unitPrice: number }) => [l.quantity, l.unitPrice]), [[2, 100], [1, 300]]);
    const [cheap, dear] = mine as { id: number }[];

    assert.equal((await ask(w, 'ui-seller', `RequestBuy(${cheap!.id})`)).data.error, 'CANNOT_BUY_OWN_LISTING');
    assert.equal((await ask(w, 'ui-buyer', `RequestBuy(${dear!.id})`)).data.error, 'INSUFFICIENT_MESO');
    const bought = (await ask(w, 'ui-buyer', `RequestBuy(${cheap!.id})`)).data;
    assert.deepEqual([bought.ok, bought.data.quantity, bought.data.paid], [true, 2, 200]);
    assert.equal((await ask(w, 'ui-buyer', `RequestBuy(${cheap!.id})`)).data.error, 'LISTING_CLOSED');
    assert.deepEqual([await mesoOf(ctx, buyer), await itemOf(ctx, buyer, 2000), await mesoOf(ctx, seller)], [50, 2, 190]);

    // 남의 매물은 취소할 수 없다. 누구의 요청인지는 서버가 정하므로 화면에서 속일 수 없다.
    assert.ok((await ask(w, 'ui-buyer', `RequestCancel(${dear!.id})`)).data.error);
    assert.equal((await ask(w, 'ui-seller', `RequestCancel(${dear!.id})`)).data.ok, true);
    assert.equal(await itemOf(ctx, seller, 2000), 3);
  });

  test('거래소: 시세는 최근 거래로 계산하고, 내 매물과 끝난 거래는 본인 것만 온다', async () => {
    const w = await world('ui8');
    const seller = await enter(w, 'ui-hist-seller');
    const buyer = await enter(w, 'ui-hist-buyer');
    await applyGrants('ui8-seed', [{ characterId: seller, itemCode: 2077, quantity: 10 }, { characterId: buyer, meso: 10_000 }]);
    // 거래가 없으면 빈 값이 오지 않는다. 화면은 없는 값을 "거래 없음"으로 읽는다.
    const none = (await ask(w, 'ui-hist-buyer', 'RequestHistory(2077)')).data;
    assert.deepEqual([none.ok, none.itemCode, none.data?.average], [true, 2077, undefined]);

    for (const [quantity, price] of [[1, 100], [3, 200], [2, 500]]) await ask(w, 'ui-hist-seller', `RequestSell(2077, ${quantity}, ${price})`);
    const open = (await ask(w, 'ui-hist-seller', 'RequestTrades()')).data;
    assert.deepEqual(open.data.open.map((l: { quantity: number; unitPrice: number }) => [l.quantity, l.unitPrice]), [[2, 500], [3, 200], [1, 100]]);
    assert.equal(open.data.done, undefined);
    for (const l of [open.data.open[2], open.data.open[1]]) assert.equal((await ask(w, 'ui-hist-buyer', `RequestBuy(${l.id})`)).data.ok, true);

    // 평균은 팔린 개수를 반영한다: (100×1 + 200×3) / 4 = 175. 아직 팔리지 않은 500 은 들어가지 않는다.
    const history = (await ask(w, 'ui-hist-buyer', 'RequestHistory(2077)')).data.data;
    assert.deepEqual([history.average, history.low, history.high], [175, 100, 200]);
    assert.deepEqual(history.trades.map((t: { quantity: number; unitPrice: number; minutesAgo: number }) => [t.quantity, t.unitPrice, t.minutesAgo]), [[3, 200, 0], [1, 100, 0]]);

    type Done = { kind: string; quantity: number; amount: number };
    const sold = (await ask(w, 'ui-hist-seller', 'RequestTrades()')).data.data;
    assert.deepEqual([sold.open.length, sold.done.map((d: Done) => [d.kind, d.quantity, d.amount])], [1, [['sold', 3, 570], ['sold', 1, 95]]], '판매는 수수료 5%를 뺀 금액');
    const bought = (await ask(w, 'ui-hist-buyer', 'RequestTrades()')).data.data;
    assert.deepEqual([bought.open, bought.done.map((d: Done) => [d.kind, d.quantity, d.amount])], [undefined, [['bought', 3, 600], ['bought', 1, 100]]], '구매는 낸 금액');
  });

  test('우편: 목록 → 받기 → 다시 받으면 이미 받았다고 알려 준다. 남의 우편은 받을 수 없다', async () => {
    const w = await world('ui4');
    const a = await enter(w, 'ui-mail-a');
    await enter(w, 'ui-mail-b');
    const sent = await ctx.app.inject({ method: 'POST', url: '/v1/mails', headers: headers('ui4-mail'), payload: { characterId: a, title: '점검 보상', meso: 500, itemCode: 2001, quantity: 3 } });
    const mailId = sent.json().id as number;
    const list = (await ask(w, 'ui-mail-a', 'RequestMails()')).data;
    assert.deepEqual(list.data.map((m: { id: number; title: string; meso: number; days_left: number }) => [m.id, m.title, m.meso, m.days_left]), [[mailId, '점검 보상', 500, 30]]);
    assert.equal((await ask(w, 'ui-mail-b', `RequestClaim(${mailId})`)).data.error, 'NOT_FOUND');
    const claimed = (await ask(w, 'ui-mail-a', `RequestClaim(${mailId})`)).data;
    assert.deepEqual([claimed.ok, claimed.data.meso, claimed.data.quantity, claimed.mailId], [true, 500, 3, mailId]);
    assert.equal((await ask(w, 'ui-mail-a', `RequestClaim(${mailId})`)).data.error, 'MAIL_ALREADY_CLAIMED');
    assert.deepEqual([await mesoOf(ctx, a), await itemOf(ctx, a, 2001)], [500, 3]);
    // MSW 의 JSON 변환은 빈 표를 담지 못하므로 빈 목록은 빼고 보낸다. 화면은 없는 값을 빈 목록으로 읽는다.
    const empty = (await ask(w, 'ui-mail-a', 'RequestMails()')).data;
    assert.deepEqual([empty.ok, empty.data], [true, undefined]);
  });

  test('랭킹과 채널: 레벨 순위, 내 순위, 보스 데미지 순위, 채널 인원이 온다', async () => {
    const w = await world('ui5');
    await w.run(`NICKNAMES['ui-ranker'] = '단풍잎'`);
    const id = await enter(w, 'ui-ranker');
    await w.run(`_GameServer.BossId = 880 _GameServer.BossSeason = 'ui5'`);
    for (let i = 0; i < 5; i++) await ask(w, 'ui-ranker', 'RequestHunt()');
    let dealt = 0;
    for (let i = 0; i < 3; i++) dealt += (await ask(w, 'ui-ranker', 'RequestBossHit()')).data.damage as number;
    for (let i = 0; i < 10; i++) await w.frame(1);
    const ranking = (await ask(w, 'ui-ranker', 'RequestRanking()')).data;
    assert.equal(ranking.ok, true);
    assert.ok(ranking.levels.length >= 1 && ranking.levels.length <= 8);
    assert.ok(ranking.myRank >= 1);
    assert.deepEqual(ranking.boss, [{ rank: 1, characterId: id, name: '단풍잎', damage: dealt }]);
    // 고정 이름(유저 번호)이 아니라 닉네임이 보인다. 닉네임을 읽지 못한 유저는 유저 번호가 보인다.
    assert.equal((await ctx.pool.query('SELECT display_name FROM characters WHERE name = $1', ['ui-ranker'])).rows[0].display_name, '단풍잎');
    const channels = (await ask(w, 'ui-ranker', 'RequestChannels()')).data;
    assert.equal(channels.channel, 1);
    assert.ok(channels.data[0].players >= 1);
  });

  test('여럿이 같이 보는 조회(랭킹, 채널, 거래소 목록)는 잠깐 기억해 두고 재사용한다. 시간이 지나거나 내가 거래하면 다시 받는다', async () => {
    const w = await world('ui7');
    const a = await enter(w, 'ui-cache-a');
    await enter(w, 'ui-cache-b');
    await applyGrants('ui7-seed', [{ characterId: a, itemCode: 2000, quantity: 3 }]);
    const count = (part: string) => GETS.filter((p) => p.includes(part)).length;
    const before = { market: count('/v1/market/listings'), channels: count('/channels'), boss: count('/ranking?') };

    for (const user of ['ui-cache-a', 'ui-cache-b', 'ui-cache-a']) {
      assert.equal((await ask(w, user, 'RequestMarket(2000)')).data.ok, true);
      assert.equal((await ask(w, user, 'RequestChannels()')).data.ok, true);
      assert.equal((await ask(w, user, 'RequestRanking()')).data.ok, true);
    }
    assert.deepEqual([count('/v1/market/listings') - before.market, count('/channels') - before.channels, count('/ranking?') - before.boss], [1, 1, 1], '세 번 열어도 요청은 한 번씩');
    // 재사용한 답도 요청한 유저의 것으로 채워진다.
    assert.equal((await ask(w, 'ui-cache-b', 'RequestMarket(2000)')).data.me, (await character('ui-cache-b'))!.id);

    // 내가 팔면 목록을 버린다. 바로 다시 열면 방금 올린 매물이 보인다.
    assert.equal((await ask(w, 'ui-cache-a', 'RequestSell(2000, 1, 77)')).data.ok, true);
    const fresh = (await ask(w, 'ui-cache-b', 'RequestMarket(2000)')).data;
    assert.ok(fresh.data.some((l: { sellerId: number; unitPrice: number }) => l.sellerId === a && l.unitPrice === 77));
    assert.equal(count('/v1/market/listings') - before.market, 2);

    // 정한 시간이 지나면 다시 받는다.
    for (let i = 0; i < 16; i++) await w.frame(1);
    await ask(w, 'ui-cache-b', 'RequestChannels()');
    assert.equal(count('/channels') - before.channels, 2);
  });

  test('거래 전에 보낸 목록 조회의 답이 거래 뒤에 와도, 옛 목록을 기억하지 않는다', async () => {
    let release: (() => void) | null = null;
    let hold = false;
    const w = await createWorld(SERVER_KEY, async (p, b, h, m) => {
      const res = await backend(p, b, h, m);
      if (hold && m === 'GET' && p.startsWith('/v1/market/listings')) { hold = false; await new Promise<void>((done) => { release = done; }); }
      return res;
    }, { InstanceId: 'ui-stale' });
    await w.run(SETUP);
    const a = await enter(w, 'ui-stale-a');
    await enter(w, 'ui-stale-b');
    await applyGrants('ui-stale-seed', [{ characterId: a, itemCode: 2055, quantity: 3 }]);
    hold = true;
    const slow = w.run(`senderUserId = 'ui-stale-b' _GameServer:RequestMarket(2055)`);
    await until('조회가 백엔드에 닿음', () => new Promise((done) => setTimeout(done, 5)), async () => release !== null);
    assert.equal((await ask(w, 'ui-stale-a', 'RequestSell(2055, 1, 77)')).data.ok, true);
    release!();
    await slow;
    const list = (await ask(w, 'ui-stale-b', 'RequestMarket(2055)')).data;
    assert.deepEqual((list.data ?? []).map((l: { unitPrice: number }) => l.unitPrice), [77]);
  });

  test('거래소: 응답이 유실되면 같은 키로 다시 보내고, 다시 눌러도 한 번만 처리된다', async () => {
    let lose = 0;
    const keys: string[] = [];
    const w = await createWorld(SERVER_KEY, async (p, b, h, m) => {
      const res = await backend(p, b, h, m);
      if (m === 'POST' && p.startsWith('/v1/market/')) { keys.push(h['idempotency-key'] ?? ''); if (lose > 0) { lose--; return null; } } // 처리됐지만 답을 못 받음
      return res;
    }, { InstanceId: 'ui-lost' });
    await w.run(SETUP);
    const seller = await enter(w, 'ui-lost-s');
    const buyer = await enter(w, 'ui-lost-b');
    await applyGrants('ui-lost-seed', [{ characterId: seller, itemCode: 2066, quantity: 5 }, { characterId: buyer, meso: 1000 }]);
    const listed = async () => (await ctx.pool.query(`SELECT count(*)::int AS n FROM market_listings WHERE seller_id = $1`, [seller])).rows[0].n;

    lose = 1;
    const one = (await ask(w, 'ui-lost-s', 'RequestSell(2066, 1, 100)')).data;
    assert.deepEqual([one.ok, await listed()], [true, 1], '한 번 유실되면 알아서 다시 보내 처음 결과를 받는다');
    assert.equal(keys[0], keys[1]);

    // 두 번 다 유실되면 화면에는 오류가 보인다. 유저가 다시 누르면 같은 키로 가서 처음 결과가 온다.
    lose = 2;
    assert.equal((await ask(w, 'ui-lost-s', 'RequestSell(2066, 1, 200)')).data.error, 'NETWORK');
    const again = (await ask(w, 'ui-lost-s', 'RequestSell(2066, 1, 200)')).data;
    assert.deepEqual([again.ok, await listed(), await itemOf(ctx, seller, 2066)], [true, 2, 3]);
    // 답을 받은 뒤에 또 누르는 것은 새 등록이다.
    assert.equal((await ask(w, 'ui-lost-s', 'RequestSell(2066, 1, 200)')).data.ok, true);
    assert.equal(await listed(), 3);

    lose = 2;
    assert.equal((await ask(w, 'ui-lost-b', `RequestBuy(${one.data.id})`)).data.error, 'NETWORK');
    const bought = (await ask(w, 'ui-lost-b', `RequestBuy(${one.data.id})`)).data;
    assert.deepEqual([bought.ok, bought.data?.paid], [true, 100], '산 물건이 이미 팔렸다고 나오지 않는다');
    assert.deepEqual([await mesoOf(ctx, buyer), await itemOf(ctx, buyer, 2066)], [900, 1]);
  });

  test('거래소: 등록을 연달아 두 번 눌러도 매물은 하나만 올라가고, 시작값이 없는 동안에는 받지 않는다', async () => {
    const w = await world('ui-twice');
    const id = await enter(w, 'ui-twice');
    await applyGrants('ui-twice-seed', [{ characterId: id, itemCode: 2044, quantity: 5 }]);
    const listed = async () => (await ctx.pool.query(`SELECT count(*)::int AS n FROM market_listings WHERE seller_id = $1`, [id])).rows[0].n;
    await w.run('RECEIVED = {}');
    const press = () => w.run(`senderUserId = 'ui-twice' _GameServer:RequestSell(2044, 1, 100)`);
    await Promise.all([press(), press(), press()]);
    const answers = JSON.parse(`[${await w.run(`local out = {} for i, r in ipairs(RECEIVED) do out[i] = r.json end return table.concat(out, ',')`)}]`) as { ok?: boolean; error?: string }[];
    assert.deepEqual([answers.filter((x) => x.ok).length, answers.filter((x) => x.error === 'BUSY').length, await listed()], [1, 2, 1], '첫 번째만 처리되고 나머지는 바로 거절된다');

    const before = await listed();
    await w.run('BOOT = _BackendClient.Batcher.bootId _GrantBatcherLogic:forgetBoot(_BackendClient.Batcher)');
    assert.equal((await ask(w, 'ui-twice', 'RequestSell(2044, 1, 100)')).data.error, 'NOT_READY');
    await w.run('_BackendClient.Batcher.bootId = BOOT');
    assert.equal(await listed(), before);
    assert.equal((await ask(w, 'ui-twice', 'RequestSell(2044, 1, 100)')).data.ok, true, '거절한 뒤에도 다음 요청은 받는다');
  });

  test('장비 칸이 가득 차면 장비는 바닥에 남고, 저장할 때 넘친 것은 유저에게 알려 준다', async () => {
    const w = await world('ui-full');
    const id = await enter(w, 'ui-full');
    const worn = (await ctx.pool.query('SELECT count(*)::int AS n FROM equipment WHERE character_id = $1', [id])).rows[0].n as number;
    await w.run(`_BackendClient:RewardKill('ui-full', 0, { meso = 0, items = { { code = 1302000, quantity = ${64 - worn} } } }) RECEIVED = {}`);
    const drop = (item: string) => w.run(`local p = USERS['ui-full'].TransformComponent.WorldPosition
      _GroundItemsLogic:add(_DropManager.Ground, { map = 'map1', x = p.x, y = p.y, ${item} }, 'ui-full', _BackendClient.Clock)`);
    await drop('code = 1302007, quantity = 1');
    assert.equal((await ask(w, 'ui-full', 'RequestPickUp()')).data.error, 'EQUIPMENT_FULL', '아직 저장되지 않은 장비도 센다');
    await drop('code = 4000001, quantity = 1');
    assert.deepEqual((await ask(w, 'ui-full', 'RequestPickUp()')).data.code, 4000001, '다른 아이템은 주울 수 있다');
    assert.equal(await w.run('return #_DropManager.Ground.items'), 1);
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.equal((await ask(w, 'ui-full', 'RequestPickUp()')).data.error, 'EQUIPMENT_FULL', '저장된 뒤에도 같다');

    // 줍기를 거치지 않고 넘친 경우(저장되기 전에 다른 길로 자리가 참)
    await w.run(`RECEIVED = {} _BackendClient:RewardKill('ui-full', 0, { meso = 0, items = { { code = 1302007, quantity = 1 } } })`);
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.deepEqual([await w.run('return #RECEIVED'), await w.run('return RECEIVED[1].kind'), JSON.parse(await w.run('return RECEIVED[1].json') as string)], [1, 'capped', { code: 1302007 }]);
  });

  // ---- 성장과 전투 ----
  const npc = (w: World, role: string) =>
    w.run(`local e = { CurrentMapName = 'map1', TransformComponent = { WorldPosition = { x = 1, y = 0 } } }
      e.NpcTalk = setmetatable({ Entity = e, Role = '${role}' }, { __index = SCRIPTS.NpcTalk }) _WorldFx:AddNpc(e)`);
  const quantityOf = (state: { inventory?: { item_code: number; quantity: number }[] }, code: number) => state.inventory?.find((i) => i.item_code === code)?.quantity ?? 0;

  test('상점: NPC 옆에서만 사고팔 수 있고, 방금 주워 아직 저장되지 않은 아이템도 바로 팔린다', async () => {
    const w = await world('grow1');
    const id = await enter(w, 'grow-shop');
    assert.equal((await ask(w, 'grow-shop', 'RequestShopBuy(2000000, 1)')).data.error, 'TOO_FAR');
    await npc(w, 'shop');
    assert.equal((await ask(w, 'grow-shop', 'RequestShopBuy(2000000, 10)')).data.error, 'INSUFFICIENT_MESO');
    await w.run(`_BackendClient:RewardKill('grow-shop', 0, { meso = 1000, items = { { code = 4000019, quantity = 5 } } })`);
    assert.equal((await ask(w, 'grow-shop', 'RequestShopSell(4000019, 5)')).data.ok, true);
    assert.equal((await ask(w, 'grow-shop', 'RequestShopBuy(2000000, 10)')).data.ok, true);
    const state = await stateOf(w, 'grow-shop');
    assert.deepEqual([state.meso, quantityOf(state, 4000019)], [1000 + 5 * 4 - 500, 0]);
    assert.deepEqual([await mesoOf(ctx, id), await itemOf(ctx, id, 2000000)], [state.meso, quantityOf(state, 2000000)]);
  });

  test('포션: 다쳤을 때만 쓰이고, 가진 만큼만 쓸 수 있으며, 쓴 수량이 저장된다', async () => {
    const w = await world('grow2');
    const id = await enter(w, 'grow-potion');
    await w.run(`_BackendClient:RewardKill('grow-potion', 0, { meso = 0, items = { { code = 2000000, quantity = 2 } } })`);
    const before = quantityOf(await stateOf(w, 'grow-potion'), 2000000);
    const drink = () => w.run(`senderUserId = 'grow-potion' _GameServer:RequestUseItem(2000000)`);
    await drink();
    assert.equal(quantityOf(await stateOf(w, 'grow-potion'), 2000000), before, 'HP 가 가득하면 쓰지 않는다');
    for (let i = 0; i < before; i++) { await w.run(`USERS['grow-potion'].PlayerCharacter.Vitals.hp = 1`); await drink(); }
    assert.equal(quantityOf(await stateOf(w, 'grow-potion'), 2000000), 0);
    await w.run(`USERS['grow-potion'].PlayerCharacter.Vitals.hp = 1`);
    assert.equal((await ask(w, 'grow-potion', 'RequestUseItem(2000000)')).data.error, 'INSUFFICIENT_ITEM');
    for (let i = 0; i < 8; i++) await w.frame(1);
    assert.equal(await itemOf(ctx, id, 2000000), 0);
    assert.equal(quantityOf(await stateOf(w, 'grow-potion'), 2000000), 0);
  });

  test('퀘스트 → 전직 → 스킬: 조건을 지켜야 하고, 배운 스킬만 쓸 수 있으며, 여러 마리를 한 번에 벤다', async () => {
    const w = await world('grow3');
    await enter(w, 'grow-hero');
    await npc(w, 'quest'); await npc(w, 'job');
    await stateOf(w, 'grow-hero');
    assert.equal((await ask(w, 'grow-hero', 'RequestQuestAccept(1)')).data.ok, true);
    assert.equal((await ask(w, 'grow-hero', 'RequestQuestComplete(1)')).data.error, 'INSUFFICIENT_ITEM');
    await w.run(`_BackendClient:RewardKill('grow-hero', 0, { meso = 0, items = { { code = 4000019, quantity = 10 } } })`);
    assert.equal((await ask(w, 'grow-hero', 'RequestQuestComplete(1)')).data.ok, true);
    let state = await stateOf(w, 'grow-hero');
    assert.deepEqual([state.quests, quantityOf(state, 4000019), state.meso, state.level > 1], [[{ id: 1, state: 'done' }], 0, 500, true]);
    assert.equal(await w.run(`return USERS['grow-hero'].PlayerCharacter.Level`), state.level, '레벨업이 캐릭터에 반영된다');

    assert.equal((await ask(w, 'grow-hero', 'RequestJob()')).data.error, 'LEVEL_TOO_LOW');
    await w.run(`_BackendClient:RewardKill('grow-hero', 60000, { meso = 0, items = {} })`);
    assert.equal((await ask(w, 'grow-hero', 'RequestJob()')).data.ok, true);
    assert.equal((await ask(w, 'grow-hero', 'RequestAttack(1001005, false)')).data.error, 'SKILL_NOT_LEARNED');
    assert.equal((await ask(w, 'grow-hero', 'RequestSkillUp(1001005)')).data.ok, true);
    state = await stateOf(w, 'grow-hero');
    assert.deepEqual([state.job, state.skills], [100, [{ code: 1001005, level: 1 }]]);

    await w.run(`_GameData.Monsters.test.hp = 100000 spawnMonster(1.6) spawnMonster(1.8) spawnMonster(9)`);
    await w.run(`senderUserId = 'grow-hero' _GameServer:RequestAttack(1001005, false) _GameServer:RequestAttack(1001005, false)`);
    const hurt = await w.run(`local n = 0 for _, m in ipairs(MONSTERS) do if m.Brain.hp < 100000 then n = n + 1 end end return n`);
    assert.equal(hurt, 2, '앞의 두 마리만 맞고, 간격을 무시한 두 번째 공격은 받지 않는다');
    assert.equal(await w.run(`local v = USERS['grow-hero'].PlayerCharacter.Vitals return v.maxMp - v.mp`), 6);
  });

  test('퀘스트 완료의 응답만 유실돼도 보상은 한 번이고, 화면은 저장된 값으로 맞춰진다', async () => {
    const w = await world('grow3b');
    await enter(w, 'grow-lost');
    await npc(w, 'quest');
    await stateOf(w, 'grow-lost');
    await ask(w, 'grow-lost', 'RequestQuestAccept(1)');
    await w.run(`_BackendClient:RewardKill('grow-lost', 0, { meso = 0, items = { { code = 4000019, quantity = 10 } } })`);
    await w.run(`local post, lost = _BackendClient.Post, false
      _BackendClient.Post = function(self, path, ...)
        local res = post(self, path, ...)
        if not lost and string.find(path, '/complete') then lost = true return nil end
        return res
      end`);
    assert.equal((await ask(w, 'grow-lost', 'RequestQuestComplete(1)')).data.error, 'QUEST_DONE');
    for (let i = 0; i < 4; i++) await w.frame(1);
    const state = await stateOf(w, 'grow-lost');
    assert.deepEqual([state.quests, state.meso, quantityOf(state, 4000019)], [[{ id: 1, state: 'done' }], 500, 0]);
  });

  test('장비: 입으면 공격력이 오르고, 강화 결과와 주문서 차감이 화면과 저장된 값에서 같다', async () => {
    const w = await world('grow4');
    const id = await enter(w, 'grow-gear');
    await w.run(`_BackendClient:RewardKill('grow-gear', 9000, { meso = 0, items = { { code = 1302007, quantity = 1 }, { code = 2043001, quantity = 3 } } })`);
    for (let i = 0; i < 9; i++) await w.frame(1); // 저장된 뒤에야 장비의 번호가 정해지고, 월드 서버가 다시 받는다
    let state = await stateOf(w, 'grow-gear');
    const gear = state.equipment.find((e: { itemCode: number }) => e.itemCode === 1302007);
    assert.ok(gear, '주운 장비가 보인다');
    const attack = () => w.run(`return USERS['grow-gear'].PlayerCharacter.Attack`) as Promise<number>;
    const before = await attack();
    assert.equal((await ask(w, 'grow-gear', `RequestEquip(${gear.id})`)).data.ok, true);
    assert.ok(await attack() > before);
    assert.equal(await w.run(`return USERS['grow-gear'].CostumeManagerComponent.worn.weapon == _GameData:Item(1302007).look`), true);
    let successes = 0;
    for (let i = 0; i < 3; i++) successes += (await ask(w, 'grow-gear', `RequestEnhance(${gear.id}, 2043001)`)).data.success ? 1 : 0;
    state = await stateOf(w, 'grow-gear');
    const after = state.equipment.find((e: { id: number }) => e.id === gear.id);
    assert.deepEqual([after.attack, after.upgrades, after.slotsLeft, quantityOf(state, 2043001)], [gear.attack + successes * 2, successes, 4, 0]);
    assert.equal(await itemOf(ctx, id, 2043001), 0);
  });

  test('쓰러지면 공격할 수 없고, 부활하면 마을에서 HP 가 가득 찬다', async () => {
    const w = await world('grow5');
    await enter(w, 'grow-dead');
    await stateOf(w, 'grow-dead');
    await w.run(`USERS['grow-dead'].PlayerCharacter:HandleHitEvent({ TotalDamage = 99999 })`);
    assert.equal(await w.run('return RECEIVED[#RECEIVED].kind'), 'dead');
    assert.equal(await w.run(`return USERS['grow-dead'].PlayerCharacter.Dead`), true);
    await w.run(`senderUserId = 'grow-dead' _GameServer:RequestRevive()`);
    assert.deepEqual([await w.run(`return USERS['grow-dead'].CurrentMapName`), await w.run(`local p = USERS['grow-dead'].PlayerCharacter return p.Hp == p.MaxHp and not p.Dead`)], ['map01', true]);
  });

  test('파티: 초대하고 수락하면 같은 맵에서 경험치를 나누고, 나가면 혼자 받는다', async () => {
    const w = await world('grow6');
    await enter(w, 'party-a'); await enter(w, 'party-b');
    await stateOf(w, 'party-a'); await stateOf(w, 'party-b');
    await w.run(`senderUserId = 'party-a' _PartyManager:RequestInvite('party-b') senderUserId = 'party-b' _PartyManager:RequestAccept()`);
    const exps = async () => [(await stateOf(w, 'party-a')).exp, (await stateOf(w, 'party-b')).exp];
    await w.run(`_DropManager:ShareExp('party-a', 'map1', { exp = 20, level = 1 })`);
    assert.deepEqual(await exps(), [10, 10]);
    await w.run(`senderUserId = 'party-b' _PartyManager:RequestLeave()`);
    await w.run(`_DropManager:ShareExp('party-a', 'map1', { exp = 5, level = 1 })`);
    assert.deepEqual(await exps(), [15, 10]);
  });

  test('한 유저가 요청을 몰아 보내면 BUSY 로 알려 주고, 다른 유저는 계속 쓸 수 있다', async () => {
    const w = await world('ui6');
    await enter(w, 'ui-spam');
    await enter(w, 'ui-calm');
    const answers: string[] = [];
    for (let i = 0; i < 24; i++) answers.push((await ask(w, 'ui-spam', 'RequestMails()')).data.error ?? 'ok');
    assert.deepEqual(answers.slice(0, 20), Array(20).fill('ok'));
    assert.deepEqual(answers.slice(20), Array(4).fill('BUSY'));
    assert.equal((await ask(w, 'ui-calm', 'RequestMails()')).data.ok, true);
    // 레벨과 경험치는 백엔드 요청을 쓰지 않으므로 몫을 다 써도 계속 볼 수 있다.
    assert.equal((await stateOf(w, 'ui-spam')).ok, true);
  });
});

// 월드 서버가 죽는 것은 "그 월드의 프레임을 더 돌리지 않는 것"으로, 다시 시작하는 것은 같은 InstanceId 와 같은 저장소로
// 월드를 새로 만드는 것으로 흉내 낸다. 죽은 월드가 보낸 요청은 백엔드에 그대로 도착할 수 있다.
describe('월드 서버가 죽었다가 다시 시작함', { timeout: 60_000 }, () => {
  const KEY = (id: string) => `GrantJournal/grants:${id}`;
  const frames = async (w: World, n: number, dt = 1) => { for (let i = 0; i < n; i++) await w.frame(dt); };
  const login = async (w: World, user: string) => {
    await w.run(`enterWorld('${user}', 1)`);
    await until(`${user} 로그인`, () => w.frame(1), () => w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, '${user}') ~= nil`));
  };
  const kill = (w: World, user: string, meso: number, exp = 0, item = 0) =>
    w.run(`_BackendClient:RewardKill('${user}', ${exp}, { meso = ${meso}, items = { ${item > 0 ? `{ code = 4000001, quantity = ${item} }` : ''} } })`);
  const unsent = (w: World) => w.run('return _GrantBatcherLogic:unsent(_BackendClient.Batcher)');
  const recorded = (storage: { data: Map<string, string> }, id: string) => JSON.parse(storage.data.get(KEY(id)) ?? '{}') as
    { bootId?: number; seq?: number; pending?: unknown[]; inflight?: { seq: number }; legacy?: { bootId: number; seq: number }[] };
  const saved = async (name: string) => {
    const c = (await character(name))!;
    return { meso: await mesoOf(ctx, c.id), item: await itemOf(ctx, c.id, 4000001), exp: totalExp(c.level, c.exp) };
  };
  /** 다음 전송까지의 간격을 바꾼다. 길게 잡으면 그동안 보상이 "아직 묶지 않은 것"으로 남는다. */
  const flushEvery = (w: World, sec: number) => w.run(`local b = _BackendClient.Batcher b.flushInterval = ${sec} b.urgentInterval = ${sec} b.sinceFlush = 0`);
  /** 보상 저장 요청만 막는다(백엔드에 닿지 않음). */
  const grantsDown = (down: () => boolean): HttpHandler => async (p, b, h) => (p === '/v1/grants/batch' && down() ? null : backend(p, b, h));

  test('보내기 전에 죽어도, 적어 둔 보상은 다시 시작한 서버가 정확히 한 번 저장한다', async () => {
    const storage = memoryStorage();
    const w1 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-a' }, storage);
    await login(w1, 'ca');
    await flushEvery(w1, 30);
    await kill(w1, 'ca', 9, 4, 2);
    await frames(w1, 3);                               // 2초마다 적는다. 아직 보내지는 않았다
    assert.deepEqual(await saved('ca'), { meso: 0, item: 0, exp: 0 });
    assert.equal(recorded(storage, 'crash-a').pending?.length, 2);
    // w1 이 죽는다.
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-a' }, storage);
    await frames(w2, 8);
    assert.deepEqual(await saved('ca'), { meso: 9, item: 2, exp: 4 });
    assert.equal(await unsent(w2), 0);
    const after = recorded(storage, 'crash-a');
    assert.deepEqual([after.pending, after.inflight, after.legacy], [undefined, undefined, undefined], '다 저장한 뒤에는 기록을 비운다');
    // 한 번 더 죽었다 살아나도 다시 지급하지 않는다.
    const w3 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-a' }, storage);
    await frames(w3, 8);
    assert.deepEqual(await saved('ca'), { meso: 9, item: 2, exp: 4 });
  });

  test('백엔드가 오래 끊긴 채로 죽어도, 그동안 쌓인 보상을 잃지 않는다', async () => {
    const storage = memoryStorage();
    let down = false;
    const w1 = await createWorld(SERVER_KEY, grantsDown(() => down), { InstanceId: 'crash-b' }, storage);
    await login(w1, 'cb1');
    await login(w1, 'cb2');
    down = true;
    let total = 0;
    for (let i = 1; i <= 60; i++) {                    // 1분 동안 사냥한다. 저장은 계속 실패한다
      await kill(w1, i % 2 ? 'cb1' : 'cb2', i, 1, 1);
      if (i % 2) total += i;
      await w1.frame(1);
    }
    await frames(w1, 3);
    assert.deepEqual(await saved('cb1'), { meso: 0, item: 0, exp: 0 });
    down = false;
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-b' }, storage);
    await until('되살린 보상 저장', () => w2.frame(1), async () => (await unsent(w2)) === 0 && (await saved('cb1')).meso > 0);
    assert.deepEqual(await saved('cb1'), { meso: total, item: 30, exp: 30 });
    assert.deepEqual(await saved('cb2'), { meso: 60 * 61 / 2 - total, item: 30, exp: 30 });
  });

  test('저장은 됐는데 응답을 못 받은 채로 죽어도 두 번 지급하지 않는다', async () => {
    const storage = memoryStorage();
    let swallow = false;
    const w1 = await createWorld(SERVER_KEY, async (p, b, h) => {
      const res = await backend(p, b, h);
      return p === '/v1/grants/batch' && swallow ? null : res;
    }, { InstanceId: 'crash-c' }, storage);
    await login(w1, 'cc');
    swallow = true;
    await kill(w1, 'cc', 50, 3);
    await frames(w1, 8);                               // 보냈고 저장됐지만 답을 못 받아 "보내는 중"으로 남는다
    assert.equal((await saved('cc')).meso, 50);
    assert.equal(recorded(storage, 'crash-c').inflight?.seq, 1);
    await kill(w1, 'cc', 7);
    await frames(w1, 3);
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-c' }, storage);
    await frames(w2, 10);
    assert.deepEqual(await saved('cc'), { meso: 57, item: 0, exp: 3 });
    assert.equal(await unsent(w2), 0);
  });

  test('적어 둔 뒤에 더 보내고 죽어도(기록이 실제보다 뒤처짐) 두 번 지급하지 않는다', async () => {
    const data = new Map<string, string>();
    const inner = memoryStorage(data);
    let frozen = false;                                // true 면 DataStorage 쓰기가 실패한다
    const storage = async (op: 'get' | 'set', key: string, value: string) => (op === 'set' && frozen ? { code: 1000001 } : inner(op, key, value));
    const w1 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-d' }, storage);
    await login(w1, 'cd');
    await flushEvery(w1, 30);
    await kill(w1, 'cd', 10);
    await frames(w1, 3);
    assert.equal(recorded({ data }, 'crash-d').pending?.length, 1);
    frozen = true;                                     // 여기서부터는 기록이 갱신되지 않는다
    await kill(w1, 'cd', 5);                           // 같은 항목에 합쳐져 15 가 된다
    await flushEvery(w1, 1);
    await until('1번 묶음(15) 저장', () => w1.frame(1), async () => (await saved('cd')).meso === 15);
    await kill(w1, 'cd', 100);
    await until('2번 묶음(100) 저장', () => w1.frame(1), async () => (await saved('cd')).meso === 115);
    await flushEvery(w1, 30);
    await kill(w1, 'cd', 1000);                        // 이것은 적지도 보내지도 못하고 죽는다
    await frames(w1, 3);
    assert.equal(recorded({ data }, 'crash-d').seq, 0, '기록은 아무것도 보내기 전의 것이다');
    frozen = false;
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-d' }, storage);
    await frames(w2, 10);
    assert.equal((await saved('cd')).meso, 115, '기록에 남아 있던 10 을 다시 지급하지 않는다');
    assert.equal(await unsent(w2), 0);

    // 같은 번호로 내용이 더 많은 묶음이 이미 저장된 경우: 백엔드가 "내용이 다르다"고 답하고, 되살린 쪽을 버린다.
    const w3 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-d2' }, storage);
    await login(w3, 'cd2');
    await flushEvery(w3, 30);
    await kill(w3, 'cd2', 10);
    await frames(w3, 3);
    frozen = true;
    await kill(w3, 'cd2', 5);
    await flushEvery(w3, 1);
    await until('1번 묶음(15) 저장', () => w3.frame(1), async () => (await saved('cd2')).meso === 15);
    frozen = false;
    const w4 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-d2' }, storage);
    await frames(w4, 10);
    assert.equal((await saved('cd2')).meso, 15);
    assert.equal(await unsent(w4), 0);
    assert.match(String(await w4.run(`return table.concat(LOGS, '|')`)), /restored grant batch not accepted: crash-d2-\d+-1 BATCH_CHANGED/);
  });

  test('한 묶음보다 많이 쌓인 채로 죽으면, 죽기 전의 서버가 묶었을 번호 그대로 나눠 보낸다', async () => {
    const data = new Map<string, string>();
    const inner = memoryStorage(data);
    let frozen = false;
    const storage = async (op: 'get' | 'set', key: string, value: string) => (op === 'set' && frozen ? { code: 1000001 } : inner(op, key, value));
    const sent: number[] = [];
    const http: HttpHandler = async (p, b, h) => {
      if (p === '/v1/grants/batch') sent.push((JSON.parse(b) as { grants: unknown[] }).grants.length);
      return backend(p, b, h);
    };
    const ids: number[] = [];
    for (let i = 0; i < 450; i++) ids.push(await makeCharacter(ctx));
    const w1 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-e' }, storage);
    await frames(w1, 3);
    await flushEvery(w1, 30);
    await w1.run(`for _, id in ipairs({ ${ids.join(',')} }) do _GrantBatcherLogic:add(_BackendClient.Batcher, { characterId = id, meso = 3 }) end`);
    await frames(w1, 4);
    assert.deepEqual([recorded({ data }, 'crash-e').pending?.length, recorded({ data }, 'crash-e').inflight], [450, undefined]);
    // 기록이 멈춘 뒤에 첫 묶음(200건)이 저장되고 죽는다. 기록에는 450건이 묶이지 않은 채로 남아 있다.
    frozen = true;
    await flushEvery(w1, 1);
    await until('첫 묶음 저장', () => w1.frame(1), async () => sent.length >= 1);
    assert.deepEqual(sent, [200]);
    frozen = false;
    const w2 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-e' }, storage);
    await until('되살린 보상 저장', () => w2.frame(1), async () => sent.length >= 4 && (await unsent(w2)) === 0);
    await frames(w2, 5);
    assert.deepEqual(sent, [200, 200, 200, 50], '첫 200건은 같은 번호로 다시 가서 한 번만 반영된다');
    const total = await ctx.pool.query('SELECT count(*)::int AS n, sum(meso)::int AS meso FROM characters WHERE id = ANY($1::bigint[])', [ids]);
    assert.deepEqual(total.rows[0], { n: 450, meso: 1350 });
  });

  test('되살린 것을 다 보내기 전에 또 죽어도 정확히 한 번이다', async () => {
    const storage = memoryStorage();
    let down = true;
    const http = grantsDown(() => down);
    const w1 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-f' }, storage);
    await login(w1, 'cf');
    await kill(w1, 'cf', 11, 2);
    await frames(w1, 8);                               // 보내는 중(1번)으로 기록된다
    await kill(w1, 'cf', 22);
    await frames(w1, 3);
    const w2 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-f' }, storage);
    await login(w2, 'cf');                             // 죽은 서버의 세션이 남아 있어 잠시 기다렸다가 들어온다
    await kill(w2, 'cf', 33);
    await frames(w2, 4);
    const r = recorded(storage, 'crash-f');
    assert.equal(r.legacy?.length, 2, '되살린 묶음 둘이 예전 번호로 다시 기록된다');
    assert.notEqual(r.bootId, r.legacy![0]!.bootId);
    assert.deepEqual(r.legacy!.map((l) => l.seq), [1, 2]);
    down = false;
    const w3 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-f' }, storage);
    await until('저장', () => w3.frame(1), async () => (await unsent(w3)) === 0 && (await saved('cf')).meso > 0);
    assert.deepEqual(await saved('cf'), { meso: 66, item: 0, exp: 2 });
    const w4 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-f' }, storage);
    await frames(w4, 8);
    assert.deepEqual(await saved('cf'), { meso: 66, item: 0, exp: 2 });
  });

  test('유저가 나가는 순간에 적으므로, 마지막 유저가 나가 인스턴스가 닫혀도 보상이 남는다', async () => {
    const storage = memoryStorage();
    let down = false;
    const w1 = await createWorld(SERVER_KEY, grantsDown(() => down), { InstanceId: 'crash-g' }, storage);
    await login(w1, 'cg');
    await frames(w1, 6);
    down = true;
    await kill(w1, 'cg', 77, 5);
    await w1.run(`leaveWorld('cg')`);                  // 프레임을 더 돌리지 않는다: 나가자마자 닫힌 것과 같다
    assert.equal(recorded(storage, 'crash-g').pending?.length ?? recorded(storage, 'crash-g').inflight?.seq, 1);
    down = false;
    const w2 = await createWorld(SERVER_KEY, backend, { InstanceId: 'crash-g' }, storage);
    await frames(w2, 8);
    assert.deepEqual(await saved('cg'), { meso: 77, item: 0, exp: 5 });
  });

  test('DataStorage 를 읽지 못하는 동안에는 쓰지 않아 예전 기록을 덮어쓰지 않고, 그동안에도 보상 저장은 된다', async () => {
    const data = new Map<string, string>();
    const inner = memoryStorage(data);
    let readable = true;
    const ops: string[] = [];
    const storage = async (op: 'get' | 'set', key: string, value: string) => {
      ops.push(op);
      return op === 'get' && !readable ? { code: 1000004 } : inner(op, key, value);
    };
    let down = true;
    const http = grantsDown(() => down);
    const w1 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-h' }, storage);
    await login(w1, 'ch');
    await kill(w1, 'ch', 40);
    await frames(w1, 4);
    const before = data.get(KEY('crash-h'));
    readable = false;
    down = false;
    ops.length = 0;
    const w2 = await createWorld(SERVER_KEY, http, { InstanceId: 'crash-h' }, storage);
    await login(w2, 'ch');
    await kill(w2, 'ch', 2);
    await frames(w2, 25);
    assert.equal((await saved('ch')).meso, 2, '기록을 읽지 못해도 새 보상은 저장된다');
    assert.equal(data.get(KEY('crash-h')), before);
    assert.ok(!ops.includes('set') && ops.length >= 2 && ops.length <= 5, `읽기만 10초마다 다시 시도한다 (${ops.join(',')})`);
    readable = true;
    await frames(w2, 20);
    assert.equal((await saved('ch')).meso, 42);
    assert.equal(await unsent(w2), 0);
  });

  test('되살린 묶음의 시작값을 백엔드가 모르면(DB 를 되돌린 경우) 새 번호로 보내지 않고 버린다', async () => {
    const storage = memoryStorage(new Map([[KEY('crash-k'), JSON.stringify({ v: 1, instanceId: 'crash-k', bootId: 987654321, seq: 4, maxBatch: 200,
      inflight: { seq: 4, grants: [{ characterId: 1, meso: 500, exp: 0, quantity: 0 }] } })]]));
    const calls: string[] = [];
    const w = await createWorld(SERVER_KEY, (p, b, h) => { calls.push(p); return backend(p, b, h); }, { InstanceId: 'crash-k' }, storage);
    await login(w, 'ck');
    await kill(w, 'ck', 8);
    await frames(w, 12);
    assert.equal((await saved('ck')).meso, 8, '지금 서버의 보상은 그대로 저장된다');
    assert.equal(await unsent(w), 0);
    assert.equal(calls.filter((p) => p === '/v1/instances/boot').length, 1, '지금 시작값을 버리고 새로 받지 않는다');
    assert.match(String(await w.run(`return table.concat(LOGS, '|')`)), /restored grant batch not accepted: crash-k-987654321-4 UNKNOWN_BOOT/);
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM instance_boots WHERE id = 987654321')).rows[0].n, 0);
  });

  test('기록이 깨져 있으면 버리고 계속 동작한다', async () => {
    const storage = memoryStorage(new Map([[KEY('crash-i'), '{"v":1,"bootId":'], [KEY('crash-i2'), '[1,2,3]'], [KEY('crash-i3'), '{"v":1,"bootId":5,"seq":1,"pending":[{"meso":1}]}']]));
    for (const id of ['crash-i', 'crash-i2', 'crash-i3']) {
      const w = await createWorld(SERVER_KEY, backend, { InstanceId: id }, storage);
      await login(w, `u-${id}`);
      await kill(w, `u-${id}`, 6);
      await frames(w, 8);
      assert.equal((await saved(`u-${id}`)).meso, 6);
      assert.equal(recorded(storage, id).pending, undefined);
      assert.ok(recorded(storage, id).bootId !== undefined && recorded(storage, id).bootId !== 5, '지금 상태로 다시 적는다');
    }
  });

  test('DataStorage 쓰기는 접속자 수에 따른 크레딧 몫을 넘지 않고, 한도 초과로 거절되면 30초 쉰다', async () => {
    const inner = memoryStorage();
    const writes: { at: number; credits: number }[] = [];
    let clock = 0;
    let exhausted = false;
    const storage = async (op: 'get' | 'set', key: string, value: string) => {
      if (op === 'set') { writes.push({ at: clock, credits: Math.max(1, Math.ceil(Buffer.byteLength(value) / 4000)) }); if (exhausted) return { code: 1000005 }; }
      return inner(op, key, value);
    };
    let down = false;
    const w = await createWorld(SERVER_KEY, grantsDown(() => down), { InstanceId: 'crash-j', JournalCreditsPerMinute: 20, JournalCreditsPerUser: 10 }, storage);
    const ids: number[] = [];
    for (let i = 0; i < 80; i++) ids.push(await makeCharacter(ctx));
    for (const u of ['cj1', 'cj2', 'cj3']) await login(w, u);   // 3명 접속: 1분에 20 + 3 × 10 = 50 크레딧
    down = true;                                       // 저장이 막혀 기록이 커진다
    writes.length = 0;
    for (clock = 1; clock <= 180; clock++) {
      await w.run(`for _, id in ipairs({ ${ids.join(',')} }) do _GrantBatcherLogic:add(_BackendClient.Batcher, { characterId = id, meso = 1, exp = 1 }) _GrantBatcherLogic:add(_BackendClient.Batcher, { characterId = id, itemCode = ${clock % 7}, quantity = 1 }) end`);
      await w.frame(1);
    }
    assert.ok(writes.at(-1)!.credits >= 5, `기록이 커서 한 번에 여러 크레딧을 쓴다 (${writes.at(-1)!.credits})`);
    for (const from of writes) {
      const used = writes.filter((x) => x.at >= from.at && x.at < from.at + 60).reduce((sum, x) => sum + x.credits, 0);
      assert.ok(used <= 50, `60초 동안 ${used} 크레딧`);
    }
    const spent = writes.reduce((sum, x) => sum + x.credits, 0);
    assert.ok(spent >= 100, `몫이 있는 만큼은 적는다 (3분 동안 ${spent} 크레딧, ${writes.length}회)`);
    exhausted = true;
    writes.length = 0;
    for (; clock <= 300; clock++) { await w.run(`_GrantBatcherLogic:add(_BackendClient.Batcher, { characterId = ${ids[0]}, meso = 1 })`); await w.frame(1); }
    assert.ok(writes.length >= 2 && writes.length <= 5, `거절당하면 30초씩 쉰다 (${writes.length}회)`);
  });

  // 죽기 직전의 프레임에서 기록이 끝난 경우만 만든다(프레임마다 적고, 프레임 사이에 죽는다). 그러면 잃는 것이 없어야 한다.
  test('요청 유실·응답 유실과 함께 무작위로 계속 죽어도, 유저마다 얻은 만큼 정확히 저장된다', async () => {
    let seed = 20261226;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const storage = memoryStorage();
    let calm = false;
    const seen = { lost: 0, noReply: 0, crashes: 0 };
    const flaky: HttpHandler = async (p, b, h) => {
      const r = calm ? 1 : rnd();
      if (r < 0.15) { seen.lost++; return null; }
      if (r < 0.3) { seen.noReply++; await backend(p, b, h); return null; }
      return backend(p, b, h);
    };
    const users = ['rc0', 'rc1', 'rc2'];
    const got = new Map(users.map((u) => [u, { meso: 0, item: 0, exp: 0 }]));
    const start = async () => {
      const w = await createWorld(SERVER_KEY, flaky, { InstanceId: 'crash-r', JournalInterval: 0, JournalCreditsPerMinute: 1_000_000 }, storage);
      await w.run(users.map((u) => `enterWorld('${u}', 1)`).join(' '));
      return w;
    };
    let w = await start();
    for (let step = 0; step < 260; step++) {
      for (const u of users) {
        if (rnd() < 0.5 && await w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, '${u}') ~= nil`)) {
          const [meso, exp, item] = [1 + Math.floor(rnd() * 20), Math.floor(rnd() * 4), rnd() < 0.3 ? 1 : 0];
          await kill(w, u, meso, exp, item);
          const g = got.get(u)!;
          g.meso += meso; g.exp += exp; g.item += item;
        }
      }
      await w.frame(1);
      if (rnd() < 0.05) { seen.crashes++; w = await start(); }
    }
    calm = true;
    w = await start();
    await until('남은 보상 저장', () => w.frame(1), async () => (await unsent(w)) === 0 && (await w.run(`return _PlayerRegistryLogic:characterOf(_BackendClient.Registry, 'rc0') ~= nil`)) === true, 400);
    await frames(w, 10);
    assert.ok(seen.crashes >= 5 && seen.lost > 20 && seen.noReply > 20, JSON.stringify(seen));
    for (const u of users) assert.deepEqual(await saved(u), got.get(u), u);
  });

  test('죽었다 살아나는 흐름이 모두 끝난 뒤에도 원장과 잔액이 일치한다', async () => {
    assert.deepEqual(await findMesoMismatch(ctx.pool), []);
  });
});
