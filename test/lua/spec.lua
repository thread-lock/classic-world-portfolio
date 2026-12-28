-- 인게임 로직 테스트. test/lua.test.ts 가 Lua 5.4 엔진에서 실행한다.
local Combat = require('combat')
local MonsterAI = require('monster_ai')
local HitResolver = require('hit_resolver')
local Drop = require('drop')
local Exp = require('exp')
local GrantBatcher = require('grant_batcher')
local PlayerRegistry = require('player_registry')
local RequestBudget = require('request_budget')
local StorageBudget = require('storage_budget')
local BossDamageBatcher = require('boss_damage_batcher')
local PlayerStats = require('player_stats')
local Vitals = require('vitals')
local GroundItems = require('ground_items')
local Party = require('party')

-- 시드가 같으면 같은 수열을 내는 난수 (테스트 재현용)
local function seeded(seed)
  local s = seed
  return function()
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  end
end

local function eq(actual, expected, msg)
  if actual ~= expected then
    error((msg or 'value') .. ': expected ' .. tostring(expected) .. ', got ' .. tostring(actual), 2)
  end
end

local T = {}

-- ---------- 전투 ----------
T['combat: 데미지는 최소~최대 범위 안에 있다'] = function()
  local att = { attack = 100, mastery = 0.6, accuracy = 50, critRate = 0 }
  local def = { defense = 20, avoid = 50 }
  local rng = seeded(1)
  for _ = 1, 500 do
    local r = Combat.calcDamage(att, def, { damagePercent = 200, hitCount = 1 }, rng)
    assert(r.hit)
    -- 최대 200, 최소 120, 방어 차감 10
    assert(r.total >= 110 and r.total <= 190, 'out of range: ' .. r.total)
  end
end

T['combat: 회피가 높으면 빗나가고, 최소 명중률 10%는 보장된다'] = function()
  eq(Combat.hitChance(50, 50), 1)
  eq(Combat.hitChance(50, 100), 0.5)
  eq(Combat.hitChance(0, 1000), 0.1)
  local att = { attack = 100, mastery = 0.5, accuracy = 0, critRate = 0 }
  local def = { defense = 0, avoid = 1000 }
  local rng, hits = seeded(7), 0
  for _ = 1, 2000 do
    if Combat.calcDamage(att, def, { damagePercent = 100, hitCount = 1 }, rng).hit then hits = hits + 1 end
  end
  assert(hits > 140 and hits < 260, 'hit count ' .. hits) -- 기대값 200
end

T['combat: 방어가 아무리 높아도 맞으면 1은 들어간다'] = function()
  local att = { attack = 10, mastery = 0.5, accuracy = 100, critRate = 0 }
  local r = Combat.calcDamage(att, { defense = 9999, avoid = 0 }, { damagePercent = 100, hitCount = 3 }, seeded(3))
  eq(#r.lines, 3)
  eq(r.total, 3)
end

T['combat: 같은 시드면 결과가 같다'] = function()
  local att = { attack = 300, mastery = 0.4, accuracy = 80, critRate = 0.3 }
  local def = { defense = 50, avoid = 60 }
  local a = Combat.calcDamage(att, def, { damagePercent = 150, hitCount = 4 }, seeded(42))
  local b = Combat.calcDamage(att, def, { damagePercent = 150, hitCount = 4 }, seeded(42))
  eq(a.total, b.total)
end

-- ---------- 몬스터 AI ----------
local function monster()
  return MonsterAI.new({ spawnX = 0, maxHp = 100, aggroRange = 10, attackRange = 2, leashRange = 30, attackCooldown = 1, moveSpeed = 5 })
end

T['ai: 인식 범위에 들어온 플레이어를 쫓아가 공격한다'] = function()
  local m = monster()
  local players = { { id = 1, x = 8, alive = true } }
  MonsterAI.update(m, 0.1, players)
  eq(m.state, MonsterAI.CHASE)
  local attacked = false
  for _ = 1, 30 do
    for _, a in ipairs(MonsterAI.update(m, 0.1, players)) do
      if a.type == 'attack' then attacked = true; eq(a.targetId, 1) end
    end
  end
  eq(m.state, MonsterAI.ATTACK)
  assert(attacked)
end

T['ai: 공격은 쿨타임 간격으로만 나간다'] = function()
  local m = monster()
  local players = { { id = 1, x = 1, alive = true } }
  local count = 0
  for _ = 1, 50 do -- 5초
    for _, a in ipairs(MonsterAI.update(m, 0.1, players)) do
      if a.type == 'attack' then count = count + 1 end
    end
  end
  assert(count >= 4 and count <= 6, 'attack count ' .. count)
end

T['ai: 스폰 지점에서 멀리 끌려가면 복귀하고 체력을 회복한다'] = function()
  local m = monster()
  local player = { id = 1, x = 5, alive = true }
  MonsterAI.update(m, 0.1, { player })
  MonsterAI.onDamaged(m, 1, 60)
  eq(m.hp, 40)
  -- 플레이어가 계속 도망간다
  for _ = 1, 200 do
    player.x = m.x + 5
    MonsterAI.update(m, 0.1, { player })
    if m.state == MonsterAI.RETURN then break end
  end
  eq(m.state, MonsterAI.RETURN)
  -- 복귀 중에는 맞지 않고, 옆에 있어도 쫓지 않는다
  eq(MonsterAI.onDamaged(m, 1, 30), 0)
  local reset = false
  for _ = 1, 200 do
    player.x = m.x
    for _, a in ipairs(MonsterAI.update(m, 0.1, { player })) do
      if a.type == 'reset' then reset = true end
    end
    if reset then break end
  end
  assert(reset)
  eq(m.x, 0)
  eq(m.hp, 100)
  eq(m.state, MonsterAI.IDLE)
end

T['ai: 대상이 죽으면 다른 플레이어로 바꾸고, 아무도 없으면 복귀한다'] = function()
  local m = monster()
  local p1 = { id = 1, x = 3, alive = true }
  local p2 = { id = 2, x = 6, alive = true }
  MonsterAI.update(m, 0.1, { p1, p2 })
  eq(m.targetId, 1)
  p1.alive = false
  MonsterAI.update(m, 0.1, { p1, p2 })
  eq(m.targetId, 2)
  p2.alive = false
  MonsterAI.update(m, 0.1, { p1, p2 })
  eq(m.state, MonsterAI.RETURN)
end

T['ai: 인식 범위 밖에서 맞아도 때린 대상을 쫓는다'] = function()
  local m = monster()
  MonsterAI.update(m, 0.1, { { id = 9, x = 25, alive = true } })
  eq(m.state, MonsterAI.IDLE)
  MonsterAI.onDamaged(m, 9, 10)
  eq(m.state, MonsterAI.CHASE)
  eq(m.targetId, 9)
end

T['ai: 처치는 한 번만 알리고, 부활 시간이 지나면 처음 상태로 돌아온다'] = function()
  local m = MonsterAI.new({ spawnX = 0, maxHp = 100, aggroRange = 3, attackRange = 1, leashRange = 8, attackCooldown = 1, moveSpeed = 1, respawnDelay = 2 })
  MonsterAI.onDamaged(m, 7, 60)
  m.x = 3
  eq(MonsterAI.onDamaged(m, nil, 60), 40)            -- 마지막 피해는 공격자를 모르는 피해
  eq(m.state, MonsterAI.DEAD)
  eq(MonsterAI.onDamaged(m, 8, 60), 0)               -- 죽은 뒤의 피해는 처치한 사람을 바꾸지 않는다
  local dead, respawn, killer = 0, 0, nil
  for _ = 1, 25 do
    for _, a in ipairs(MonsterAI.update(m, 0.1, {})) do
      if a.type == 'dead' then dead = dead + 1; killer = a.killerId end
      if a.type == 'respawn' then respawn = respawn + 1 end
    end
  end
  eq(dead, 1)
  eq(killer, 7)
  eq(respawn, 1)
  eq(m.state, MonsterAI.IDLE)
  eq(m.hp, 100)
  eq(m.x, 0)
end

-- ---------- 접속자 명부 ----------
local function info(accountId, token, charId)
  return { accountId = accountId, token = token, character = { id = charId, level = 10, exp = 0 } }
end

local function online(r, userId, now, i)
  PlayerRegistry.enter(r, userId)
  local j = PlayerRegistry.nextJoin(r, now)
  eq(PlayerRegistry.joined(r, userId, j.ticket, i), true)
end

T['registry: 로그인은 1초에 한 명씩, 실패하면 5초 뒤에 다시 한다'] = function()
  local r = PlayerRegistry.new()
  PlayerRegistry.enter(r, 'a')
  PlayerRegistry.enter(r, 'b')
  eq(PlayerRegistry.nextJoin(r, 0).userId, 'a')
  eq(PlayerRegistry.nextJoin(r, 0.5), nil)
  eq(PlayerRegistry.nextJoin(r, 1).userId, 'b')
  eq(PlayerRegistry.nextJoin(r, 2), nil)
  eq(PlayerRegistry.nextJoin(r, 5).userId, 'a')
end

T['registry: 응답을 기다리는 동안 나갔다 다시 들어오면 옛 응답을 버린다'] = function()
  local r = PlayerRegistry.new()
  PlayerRegistry.enter(r, 'a')
  local old = PlayerRegistry.nextJoin(r, 0)
  PlayerRegistry.leave(r, 'a')
  eq(PlayerRegistry.hasLeaving(r), false)            -- 로그인 전이라 로그아웃할 것이 없다
  eq(PlayerRegistry.joined(r, 'a', old.ticket, info(1, 'T1', 100)), false)
  PlayerRegistry.enter(r, 'a')
  eq(PlayerRegistry.joined(r, 'a', old.ticket, info(1, 'T1', 100)), false)
  local new = PlayerRegistry.nextJoin(r, 1)
  eq(PlayerRegistry.joined(r, 'a', new.ticket, info(1, 'T2', 100)), true)
  PlayerRegistry.leave(r, 'a')
  eq(PlayerRegistry.takeLogouts(r, 200, {})[1].token, 'T2')
end

T['registry: 생존 신호를 보낸 뒤 다시 접속한 유저는 내보내지 않는다'] = function()
  local r = PlayerRegistry.new()
  online(r, 'a', 0, info(1, 'T1', 100))
  online(r, 'b', 1, info(2, 'T9', 200))
  local sent = PlayerRegistry.sessions(r)
  PlayerRegistry.leave(r, 'a')                       -- 응답을 기다리는 동안 재접속
  online(r, 'a', 2, info(1, 'T2', 100))
  local kick = PlayerRegistry.applyExpired(r, sent, { 1, 2 })
  eq(#kick, 1)
  eq(kick[1], 'b')
  assert(PlayerRegistry.characterOf(r, 'a') ~= nil)
end

T['registry: 보상이 저장되기 전에는 로그아웃을 내보내지 않는다'] = function()
  local r = PlayerRegistry.new()
  online(r, 'a', 0, info(1, 'T1', 100))
  online(r, 'b', 1, info(2, 'T2', 200))
  PlayerRegistry.leave(r, 'a')
  PlayerRegistry.leave(r, 'b')
  local first = PlayerRegistry.takeLogouts(r, 200, { [100] = true })   -- b 는 저장할 것이 없으므로 바로 나갈 수 있다
  eq(#first, 1)
  eq(first[1].accountId, 2)
  eq(#PlayerRegistry.takeLogouts(r, 200, { [100] = true }), 0)
  eq(PlayerRegistry.takeLogouts(r, 200, {})[1].accountId, 1)
  eq(PlayerRegistry.hasLeaving(r), false)
end

T['registry: 돌아온 유저의 옛 세션은 계속 사냥 중이어도 정리된다'] = function()
  local r = PlayerRegistry.new()
  online(r, 'a', 0, info(1, 'T1', 100))
  PlayerRegistry.leave(r, 'a')
  online(r, 'a', 5, info(1, 'T2', 100))
  eq(PlayerRegistry.takeLogouts(r, 200, { [100] = true })[1].token, 'T1')
end

T['registry: 백엔드가 알려 준 값은 접속 중인 캐릭터에만 반영한다'] = function()
  local r = PlayerRegistry.new()
  online(r, 'a', 0, info(1, 'T1', 100))
  local c = PlayerRegistry.sync(r, { characterId = 100, level = 12, exp = 34 })
  eq(c, PlayerRegistry.characterOf(r, 'a'))
  eq(c.level, 12)
  eq(c.exp, 34)
  PlayerRegistry.leave(r, 'a')
  eq(PlayerRegistry.sync(r, { characterId = 100, level = 13, exp = 0 }), nil)
end

T['registry: 쓸 캐릭터가 없으면 1분 뒤에 다시 시도한다'] = function()
  local r = PlayerRegistry.new()
  PlayerRegistry.enter(r, 'a')
  PlayerRegistry.refused(r, 'a', PlayerRegistry.nextJoin(r, 0).ticket, 0)
  eq(PlayerRegistry.nextJoin(r, 59), nil)
  eq(PlayerRegistry.nextJoin(r, 60).userId, 'a')
end

T['registry: 다른 채널이 정리 중이면 2초씩 기다리고, 세 번 뒤에는 밀어낸다'] = function()
  local r = PlayerRegistry.new()
  PlayerRegistry.enter(r, 'a')
  for i = 0, 2 do
    local j = PlayerRegistry.nextJoin(r, i * 2)
    eq(j.takeover, false)
    PlayerRegistry.waitForOther(r, 'a', j.ticket, i * 2)
    eq(PlayerRegistry.nextJoin(r, i * 2 + 1), nil)
  end
  eq(PlayerRegistry.nextJoin(r, 6).takeover, true)
end

-- ---------- 요청 수 ----------
T['budget: 최근 60초의 합계로 판단하고, 로그인이 가장 먼저 멈춘다'] = function()
  local b = RequestBudget.new()
  for _ = 1, RequestBudget.JOIN do RequestBudget.note(b, 10, nil) end
  eq(RequestBudget.allowsJoin(b, 10), false)
  eq(RequestBudget.allowsBackground(b, 10), true)
  for _ = 1, RequestBudget.BACKGROUND - RequestBudget.JOIN do RequestBudget.note(b, 40, nil) end
  eq(RequestBudget.allowsBackground(b, 70), false)
  eq(RequestBudget.allowsUser(b, 70, 1), true, '뒤에서 도는 요청이 많아도 유저 요청의 몫은 남는다')
  for i = 1, RequestBudget.TOTAL - RequestBudget.BACKGROUND do RequestBudget.note(b, 41, i) end
  eq(RequestBudget.allowsUser(b, 70, 99), false)
  eq(RequestBudget.used(b, 71).total, RequestBudget.TOTAL - RequestBudget.JOIN)   -- 10초에 보낸 것이 빠진다
  eq(RequestBudget.allowsJoin(b, 71), true)
end

T['budget: 유저 요청이 몫을 다 써도 저장과 로그인은 계속 나간다'] = function()
  local b = RequestBudget.new()
  for i = 1, RequestBudget.USER do RequestBudget.note(b, 0, i) end
  eq(RequestBudget.allowsUser(b, 0, 99), false)
  eq(RequestBudget.allowsJoin(b, 0), true)
  for _ = 1, RequestBudget.JOIN_TOTAL - RequestBudget.USER do RequestBudget.note(b, 0, nil) end
  eq(RequestBudget.allowsJoin(b, 0), false)
  eq(RequestBudget.allowsBackground(b, 0), true, '마지막 몫은 저장과 생존 신호의 것이다')
end

T['budget: 한 유저가 계속 눌러도 자기 몫까지만 쓰고, 다른 유저는 보낼 수 있다'] = function()
  local b = RequestBudget.new()
  for _ = 1, RequestBudget.USER_EACH do RequestBudget.note(b, 0, 7) end
  eq(RequestBudget.allowsUser(b, 0, 7), false)
  eq(RequestBudget.allowsUser(b, 0, 8), true)
  eq(RequestBudget.allowsUser(b, 61, 7), true)
end

-- ---------- 피격 처리 (반격) ----------
local function world(entities)
  return function(id) return entities[id] end
end

T['hit: 반격을 가진 둘이 싸워도 반격은 한 번으로 끝난다'] = function()
  local e = {
    [1] = { id = 1, hp = 1000, passives = { { type = 'counter', ratio = 0.5 } } },
    [2] = { id = 2, hp = 1000, passives = { { type = 'counter', ratio = 0.5 } } },
  }
  local log = HitResolver.resolve({ attackerId = 1, targetId = 2, amount = 100 }, world(e))
  eq(#log, 2)                 -- 원래 피격 1 + 반격 1. 반격의 반격은 없다.
  eq(e[2].hp, 900)
  eq(e[1].hp, 950)
  eq(log[2].counter, true)
end

T['hit: 처리 중에 패시브가 목록에서 지워져도 나머지가 정상 처리된다'] = function()
  local e = {
    [1] = { id = 1, hp = 1000, passives = {} },
    [2] = { id = 2, hp = 1000, passives = {
      { type = 'counter', ratio = 1.0, charges = 1 },  -- 1회 쓰면 사라짐
      { type = 'counter', ratio = 0.5 },
      { type = 'counter', ratio = 0.1, charges = 1 },  -- 1회 쓰면 사라짐
    } },
  }
  local log = HitResolver.resolve({ attackerId = 1, targetId = 2, amount = 100 }, world(e))
  eq(#log, 4)                 -- 피격 1 + 반격 3 (지워지는 항목 뒤의 항목도 건너뛰지 않는다)
  eq(e[1].hp, 1000 - 100 - 50 - 10)
  eq(#e[2].passives, 1)       -- 횟수 제한 없는 것만 남는다
end

T['hit: 1회용 보호막은 피해를 막고 사라지며, 막힌 피격은 반격을 일으키지 않는다'] = function()
  local e = {
    [1] = { id = 1, hp = 500, passives = {} },
    [2] = { id = 2, hp = 500, passives = { { type = 'shield_once' }, { type = 'counter', ratio = 1 } } },
  }
  local log = HitResolver.resolve({ attackerId = 1, targetId = 2, amount = 200 }, world(e))
  eq(#log, 1)
  eq(e[2].hp, 500)
  eq(e[1].hp, 500)
  eq(#e[2].passives, 1)
  HitResolver.resolve({ attackerId = 1, targetId = 2, amount = 200 }, world(e))
  eq(e[2].hp, 300)
  eq(e[1].hp, 300)
end

T['hit: 죽은 대상은 반격하지 않고, 피해는 남은 체력까지만 들어간다'] = function()
  local e = {
    [1] = { id = 1, hp = 100, passives = {} },
    [2] = { id = 2, hp = 30, passives = { { type = 'counter', ratio = 1 } } },
  }
  local log = HitResolver.resolve({ attackerId = 1, targetId = 2, amount = 999 }, world(e))
  eq(#log, 1)
  eq(log[1].amount, 30)
  eq(log[1].killed, true)
  eq(e[1].hp, 100)
end

-- ---------- 드롭 ----------
T['drop: 확률대로 떨어지고 수량은 범위 안이다'] = function()
  local tbl = { meso = { chance = 1, min = 10, max = 20 }, items = { { code = 2000000, chance = 0.3, min = 1, max = 3 } } }
  local rng, itemDrops = seeded(11), 0
  for _ = 1, 3000 do
    local d = Drop.roll(tbl, rng)
    assert(d.meso >= 10 and d.meso <= 20)
    for _, it in ipairs(d.items) do
      itemDrops = itemDrops + 1
      assert(it.quantity >= 1 and it.quantity <= 3)
    end
  end
  assert(itemDrops > 780 and itemDrops < 1020, 'item drops ' .. itemDrops) -- 기대값 900
end

T['drop: 드롭 배율 이벤트는 확률을 올리되 100%를 넘지 않는다'] = function()
  local tbl = { items = { { code = 1, chance = 0.6 } } }
  local rng = seeded(5)
  for _ = 1, 200 do
    eq(#Drop.roll(tbl, rng, { dropRate = 2 }).items, 1)
  end
  eq(Drop.roll({ items = {} }, rng).meso, 0)
end

-- ---------- 경험치 ----------
T['exp: 한 번에 여러 레벨이 오르고 남은 경험치가 이월된다'] = function()
  local c = { level = 1, exp = 0 }
  local need = Exp.required(1) + Exp.required(2) + 7
  eq(Exp.add(c, need), 2)
  eq(c.level, 3)
  eq(c.exp, 7)
end

T['exp: 최대 레벨에서는 더 오르지 않는다'] = function()
  local c = { level = Exp.MAX_LEVEL - 1, exp = 0 }
  Exp.add(c, Exp.required(Exp.MAX_LEVEL - 1) * 10)
  eq(c.level, Exp.MAX_LEVEL)
  eq(c.exp, 0)
  eq(Exp.add(c, 99999), 0)
end

T['exp: 파티 분배는 레벨 비율을 따르고 레벨이 너무 낮은 파티원은 제외된다'] = function()
  local s = Exp.partyShare({ { id = 1, level = 60 }, { id = 2, level = 40 }, { id = 3, level = 10 } }, 1000, 50)
  eq(s[3], nil)                       -- 몬스터보다 40레벨 낮음
  eq(s[1], math.floor(1050 * 60 / 100))
  eq(s[2], math.floor(1050 * 40 / 100))
end

-- ---------- 드롭 모아 보내기 ----------
T['batcher: 간격이 될 때까지 모았다가 한 묶음으로 보낸다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 5 })
  for i = 1, 10 do GrantBatcher.add(b, { characterId = i, meso = 10 }) end
  eq(GrantBatcher.tick(b, 1, 1), nil)
  local batch = GrantBatcher.tick(b, 4, 5)
  eq(#batch.grants, 10)
  eq(batch.batchId, 'ch1-b1-1')
end

T['batcher: 응답을 못 받으면 같은 batchId 로 같은 묶음을 다시 보낸다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 5 })
  GrantBatcher.add(b, { characterId = 1, meso = 10 })
  local first = GrantBatcher.tick(b, 5, 5)
  GrantBatcher.add(b, { characterId = 2, meso = 20 })     -- 재전송을 기다리는 동안 새 드롭이 쌓임
  local retry = GrantBatcher.tick(b, 5, 10)
  eq(retry.batchId, first.batchId)
  eq(#retry.grants, 1)
  eq(GrantBatcher.unsent(b), 2)
  GrantBatcher.ack(b, first.batchId)
  local nextBatch = GrantBatcher.tick(b, 5, 15)
  eq(nextBatch.batchId, 'ch1-b1-2')
  eq(nextBatch.grants[1].characterId, 2)
  GrantBatcher.ack(b, nextBatch.batchId)
  eq(GrantBatcher.unsent(b), 0)
end

T['batcher: 분당 요청 한도를 넘기지 않는다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 1, budgetPerMinute = 30 })
  local sent, now = 0, 0
  for _ = 1, 120 do                                        -- 2분 동안 매초 시도
    now = now + 1
    GrantBatcher.add(b, { characterId = 1, meso = 1 })
    local batch = GrantBatcher.tick(b, 1, now)
    if batch then
      sent = sent + 1
      GrantBatcher.ack(b, batch.batchId)
    end
  end
  assert(sent <= 60, 'sent ' .. sent)                      -- 분당 30회 이하
  assert(sent >= 58, 'sent ' .. sent)
end

T['ai: 공격자를 알 수 없는 피해는 체력만 깎고 추적을 시작하지 않는다'] = function()
  local m = MonsterAI.new({ spawnX = 0, maxHp = 100 })
  eq(MonsterAI.onDamaged(m, nil, 30), 30)
  eq(m.hp, 70)
  eq(m.state, MonsterAI.IDLE)
  eq(m.targetId, nil)
end

T['batcher: 거절된 묶음은 버리고 다음 묶음으로 넘어간다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 5 })
  GrantBatcher.add(b, { characterId = 1, meso = -1 })      -- 백엔드가 받지 않을 드롭
  local bad = GrantBatcher.tick(b, 5, 5)
  GrantBatcher.add(b, { characterId = 2, meso = 20 })
  eq(GrantBatcher.reject(b, 'ch1-b1-999'), nil)            -- 다른 번호로는 버려지지 않는다
  eq(GrantBatcher.unsent(b), 2)
  local dropped = GrantBatcher.reject(b, bad.batchId)
  eq(dropped.batchId, bad.batchId)
  eq(GrantBatcher.unsent(b), 1)
  local nextBatch = GrantBatcher.tick(b, 5, 10)
  eq(nextBatch.batchId, 'ch1-b1-2')
  eq(nextBatch.grants[1].characterId, 2)
end

T['batcher: 한 묶음의 크기 상한을 지킨다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 1, maxBatch = 200 })
  for i = 1, 450 do GrantBatcher.add(b, { characterId = i, meso = 1 }) end
  local batch = GrantBatcher.tick(b, 1, 1)
  eq(#batch.grants, 200)
  eq(GrantBatcher.unsent(b), 450)
end

T['batcher: 재시작하면 순번이 같아도 batchId 가 겹치지 않는다'] = function()
  local before = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 1 })
  local after = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b2', flushInterval = 1 })
  GrantBatcher.add(before, { characterId = 1, meso = 1 })
  GrantBatcher.add(after, { characterId = 1, meso = 1 })
  local a = GrantBatcher.tick(before, 1, 1)
  local b = GrantBatcher.tick(after, 1, 1)
  assert(a.batchId ~= b.batchId, 'batchId collided: ' .. a.batchId)
end

T['batcher: 시작값을 받기 전에는 쌓기만 하고, 받으면 보낸다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', flushInterval = 1 })
  GrantBatcher.add(b, { characterId = 1, meso = 1 })
  eq(GrantBatcher.tick(b, 9, 9), nil)
  b.bootId = 'b1'
  eq(GrantBatcher.tick(b, 1, 10).batchId, 'ch1-b1-1')
end

T['batcher: 백엔드가 시작값을 모르면 묶음을 버리지 않고 새 시작값으로 다시 보낸다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 1 })
  GrantBatcher.add(b, { characterId = 1, meso = 10 })
  local first = GrantBatcher.tick(b, 1, 1)
  eq(first.bootId .. '/' .. first.seq, 'b1/1')
  GrantBatcher.forgetBoot(b)
  eq(GrantBatcher.tick(b, 9, 10), nil)
  b.bootId = 'b2'
  local again = GrantBatcher.tick(b, 1, 11)
  eq(again.batchId, 'ch1-b2-1')
  eq(again.bootId, 'b2')
  eq(again.grants[1].meso, 10)
  GrantBatcher.ack(b, again.batchId)
  eq(GrantBatcher.unsent(b), 0)
end

T['batcher: 같은 캐릭터의 보상은 합치고, 한 건의 상한을 넘으면 나눈다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 5 })
  for _ = 1, 500 do                                        -- 100명이 5초 동안 1초에 한 마리씩
    for id = 1, 100 do
      GrantBatcher.add(b, { characterId = id, meso = 3, exp = 2 })
      GrantBatcher.add(b, { characterId = id, itemCode = 7, quantity = 1 })
    end
  end
  local batch = GrantBatcher.tick(b, 5, 5)
  eq(#batch.grants, 200)
  eq(GrantBatcher.unsent(b), 200)
  eq(batch.grants[1].meso, 1500)
  eq(batch.grants[1].exp, 1000)
  eq(batch.grants[2].quantity, 500)

  local c = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1' })
  GrantBatcher.add(c, { characterId = 1, itemCode = 7, quantity = GrantBatcher.MAX_QUANTITY - 1 })
  GrantBatcher.add(c, { characterId = 1, itemCode = 7, quantity = 2 })
  eq(#c.pending, 2)
end

T['batcher: 보낸 묶음에는 더 합치지 않는다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', flushInterval = 5 })
  GrantBatcher.add(b, { characterId = 1, exp = 10 })
  local first = GrantBatcher.tick(b, 5, 5)
  GrantBatcher.add(b, { characterId = 1, exp = 3 })
  eq(first.grants[1].exp, 10)
  eq(GrantBatcher.unsentExp(b, 1), 13)
  eq(GrantBatcher.unsentCharacters(b)[1], true)
  GrantBatcher.ack(b, first.batchId)
  eq(GrantBatcher.unsentExp(b, 1), 3)
end

T['batcher: 나간 유저가 있거나 많이 밀렸으면 더 자주 보낸다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', maxBatch = 2 })
  GrantBatcher.add(b, { characterId = 1, meso = 1 })
  eq(GrantBatcher.tick(b, 2, 2, false), nil)
  assert(GrantBatcher.tick(b, 0, 2, true) ~= nil)
  local c = GrantBatcher.new({ instanceId = 'ch1', bootId = 'b1', maxBatch = 2 })
  for id = 1, 3 do GrantBatcher.add(c, { characterId = id, meso = 1 }) end
  assert(GrantBatcher.tick(c, 2, 2, false) ~= nil)
end

-- ---------- 저장되지 않은 보상 적어 두기, 되살리기 ----------
local function deepcopy(t)
  if type(t) ~= 'table' then return t end
  local o = {}
  for k, v in pairs(t) do o[k] = deepcopy(v) end
  return o
end

T['journal: 보내던 묶음은 예전 순번 그대로, 묶지 않은 보상은 그다음 순번부터 되살린다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 7, flushInterval = 1, maxBatch = 2 })
  for id = 1, 2 do GrantBatcher.add(b, { characterId = id, meso = id }) end
  local sent = GrantBatcher.tick(b, 1, 1)
  eq(sent.seq, 1)
  for id = 3, 7 do GrantBatcher.add(b, { characterId = id, exp = id }) end
  local snap = deepcopy(GrantBatcher.snapshot(b, 100))
  eq(snap.bootId, 7)
  eq(snap.seq, 1)
  eq(#snap.inflight.grants, 2)
  eq(#snap.pending, 5)
  eq(snap.legacy, nil)                                     -- 빈 표는 넣지 않는다

  local r = GrantBatcher.new({ instanceId = 'ch1', bootId = 8, flushInterval = 1, maxBatch = 2 })
  eq(GrantBatcher.restore(r, snap), 7)
  local ids = {}
  for i, old in ipairs(r.legacy) do ids[i] = old.batchId .. '=' .. #old.grants end
  eq(table.concat(ids, ' '), 'ch1-7-1=2 ch1-7-2=2 ch1-7-3=2 ch1-7-4=1')
  eq(r.legacy[1].old, true)
  eq(GrantBatcher.unsent(r), 7)
  eq(GrantBatcher.unsentExp(r, 5), 5)
  eq(GrantBatcher.unsentCharacters(r)[1], true)
  eq(r.seq, 0)                                             -- 지금 시작값의 순번은 따로 센다
end

T['journal: 되살린 묶음을 새 보상보다 먼저, 예전 번호로 하나씩 보낸다'] = function()
  local r = GrantBatcher.new({ instanceId = 'ch1', flushInterval = 5, urgentInterval = 2 })   -- 아직 시작값을 받지 못함
  GrantBatcher.restore(r, { v = 1, bootId = 7, seq = 3, inflight = { seq = 3, grants = { { characterId = 1, meso = 5 } } },
    pending = { { characterId = 2, meso = 6 } } })
  eq(GrantBatcher.tick(r, 1, 1), nil)
  local first = GrantBatcher.tick(r, 1, 2)                 -- 시작값이 없어도, 평소보다 짧은 간격으로 보낸다
  eq(first.bootId .. '/' .. first.seq, '7/3')
  eq(GrantBatcher.tick(r, 2, 4).batchId, first.batchId)    -- 답을 받기 전에는 같은 묶음
  GrantBatcher.ack(r, first.batchId)
  r.bootId = 9
  GrantBatcher.add(r, { characterId = 3, meso = 1 })
  local second = GrantBatcher.tick(r, 2, 6)
  eq(second.bootId .. '/' .. second.seq, '7/4')
  eq(GrantBatcher.reject(r, second.batchId).grants[1].meso, 6)
  local fresh = GrantBatcher.tick(r, 5, 11)
  eq(fresh.batchId, 'ch1-9-1')
  eq(fresh.grants[1].characterId, 3)
end

T['journal: 다시 적은 기록에는 되살린 묶음이 예전 번호 그대로 들어간다'] = function()
  local r = GrantBatcher.new({ instanceId = 'ch1', bootId = 9 })
  GrantBatcher.restore(r, { v = 1, bootId = 7, seq = 3, pending = { { characterId = 2, meso = 6 } } })
  GrantBatcher.add(r, { characterId = 3, meso = 1 })
  local snap = deepcopy(GrantBatcher.snapshot(r, 100))
  eq(snap.bootId, 9)
  eq(snap.legacy[1].bootId .. '/' .. snap.legacy[1].seq, '7/4')
  eq(snap.legacy[1].old, nil)
  local again = GrantBatcher.new({ instanceId = 'ch1', bootId = 10 })
  eq(GrantBatcher.restore(again, snap), 2)
  eq(again.legacy[1].batchId, 'ch1-7-4')
  eq(again.legacy[2].batchId, 'ch1-9-1')                   -- 9번 시작에서 묶지 못한 보상
end

T['journal: 나누는 크기는 기록에 적힌 값을 쓴다(재시작하면서 설정이 바뀌어도 번호가 어긋나지 않는다)'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 7, maxBatch = 3 })
  for id = 1, 7 do GrantBatcher.add(b, { characterId = id, meso = 1 }) end
  local r = GrantBatcher.new({ instanceId = 'ch1', bootId = 8, maxBatch = 2 })
  GrantBatcher.restore(r, deepcopy(GrantBatcher.snapshot(b, 100)))
  local sizes = {}
  for i, old in ipairs(r.legacy) do sizes[i] = old.seq .. ':' .. #old.grants end
  eq(table.concat(sizes, ' '), '1:3 2:3 3:1')
end

T['journal: 시작값이 없으면 적지 않고, 넘치면 묶지 않은 보상의 뒤쪽부터 뺀다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1' })
  GrantBatcher.add(b, { characterId = 1, meso = 1 })
  eq(GrantBatcher.snapshot(b, 100), nil)
  b.bootId = 7
  for id = 2, 10 do GrantBatcher.add(b, { characterId = id, meso = 1 }) end
  local snap = GrantBatcher.snapshot(b, 4)
  eq(#snap.pending, 4)
  eq(snap.pending[4].characterId, 4)
  eq(snap.truncated, 6)
  eq(GrantBatcher.snapshot(b, 0).pending, nil)
  eq(GrantBatcher.snapshot(b, 100).truncated, nil)
end

T['journal: 알아볼 수 없는 기록은 오류 없이 버린다'] = function()
  for _, bad in ipairs({ 'text', 5, {}, { v = 2, bootId = 1, seq = 1 }, { v = 1, seq = 1 }, { v = 1, bootId = 1 },
    { v = 1, bootId = 1, seq = 1, pending = 'x', inflight = 3, legacy = { 1, { bootId = 1 }, { bootId = 1, seq = 1, grants = { 'x' } } } },
    { v = 1, bootId = 1, seq = 1, inflight = { seq = 1, grants = { { meso = 5 } } } } }) do
    local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 2 })
    eq(GrantBatcher.restore(b, bad), 0)
    eq(GrantBatcher.unsent(b), 0)
    eq(b.version, 0)
  end
  eq(GrantBatcher.restore(GrantBatcher.new({ instanceId = 'ch1' }), nil), 0)
end

T['journal: 내용이 바뀔 때만 번호가 오른다'] = function()
  local b = GrantBatcher.new({ instanceId = 'ch1', bootId = 1, flushInterval = 1 })
  eq(b.version, 0)
  GrantBatcher.add(b, { characterId = 1, meso = 1 })
  local v1 = b.version
  assert(v1 > 0)
  local batch = GrantBatcher.tick(b, 1, 1)
  local v2 = b.version
  assert(v2 > v1)
  GrantBatcher.tick(b, 1, 2)                               -- 같은 묶음을 다시 보냄
  eq(b.version, v2)
  GrantBatcher.ack(b, 'other')
  eq(b.version, v2)
  GrantBatcher.ack(b, batch.batchId)
  assert(b.version > v2)
end

-- 백엔드의 규칙만 흉내 낸다: 시작값마다 마지막 순번 하나를 기억하고, 더 큰 순번만 반영한다.
local function fakeBackend()
  local boots, saved = {}, {}
  local function hashOf(grants)
    local parts = {}
    for i, g in ipairs(grants) do parts[i] = g.characterId .. ':' .. g.meso end
    return table.concat(parts, ',')
  end
  local function send(batch)
    local d = boots[batch.bootId] or { last = 0 }
    boots[batch.bootId] = d
    if batch.seq == d.last then return hashOf(batch.grants) == d.hash and 'applied' or 'changed' end
    if batch.seq < d.last then return 'stale' end
    for _, g in ipairs(batch.grants) do saved[g.characterId] = (saved[g.characterId] or 0) + g.meso end
    d.last, d.hash = batch.seq, hashOf(batch.grants)
    return 'applied'
  end
  return send, saved
end

-- 보상을 쌓고, 가끔 기록하고, 보내고(요청 유실, 응답 유실 포함), 가끔 죽었다가 기록에서 되살아난다.
-- fresh: 죽는 순간의 내용이 기록되어 있는가. false 면 기록이 실제보다 뒤처질 수 있다.
local function crashRun(seed, fresh, maxBatch)
  local rnd = seeded(seed)
  local send, saved = fakeBackend()
  local added, journal, boot, now = {}, nil, 1, 0
  local function start() return GrantBatcher.new({ instanceId = 'ch', bootId = boot, flushInterval = 1, urgentInterval = 1, maxBatch = maxBatch, budgetPerMinute = 1e9 }) end
  local b = start()
  local function deliver(batch)
    local res = send(batch)
    if res == 'changed' then GrantBatcher.reject(b, batch.batchId) else GrantBatcher.ack(b, batch.batchId) end
  end
  for _ = 1, 80 do
    now = now + 1
    for _ = 1, math.floor(rnd() * 5) do
      local id, amount = 1 + math.floor(rnd() * 6), 1 + math.floor(rnd() * 9)
      GrantBatcher.add(b, { characterId = id, meso = amount })
      added[id] = (added[id] or 0) + amount
    end
    if rnd() < 0.5 then journal = deepcopy(GrantBatcher.snapshot(b, 1000)) end
    local batch = GrantBatcher.tick(b, 1, now, false)
    if batch ~= nil then
      local mode = rnd()
      if mode < 0.2 then                                   -- 요청이 닿지 않음
      elseif mode < 0.4 then send(batch)                   -- 저장됐지만 응답을 못 받음
      else deliver(batch) end
    end
    if rnd() < 0.12 then
      if fresh then journal = deepcopy(GrantBatcher.snapshot(b, 1000)) end
      boot = boot + 1
      b = start()
      GrantBatcher.restore(b, deepcopy(journal))
    end
  end
  for _ = 1, 400 do
    if GrantBatcher.unsent(b) == 0 then break end
    now = now + 1
    local batch = GrantBatcher.tick(b, 1, now, false)
    if batch ~= nil then deliver(batch) end
  end
  eq(GrantBatcher.unsent(b), 0, 'seed ' .. seed .. ' drained')
  local lost = 0
  for id, amount in pairs(added) do
    local got = saved[id] or 0
    if got > amount then error(('seed %d: character %d was paid twice (%d > %d)'):format(seed, id, got, amount)) end
    lost = lost + amount - got
  end
  return lost
end

T['journal: 죽는 순간까지 기록되어 있으면 몇 번을 죽어도 하나도 잃지 않고 두 번 주지도 않는다'] = function()
  for _, maxBatch in ipairs({ 2, 3, 200 }) do
    for seed = 1, 200 do eq(crashRun(seed, true, maxBatch), 0, 'seed ' .. seed .. ' lost') end
  end
end

T['journal: 기록이 실제보다 뒤처져 있어도 두 번 주지 않는다'] = function()
  local lost = 0
  for _, maxBatch in ipairs({ 2, 3, 200 }) do
    for seed = 1, 200 do lost = lost + crashRun(seed, false, maxBatch) end
  end
  assert(lost > 0, '기록이 뒤처진 경우가 한 번도 만들어지지 않았다')
end

-- ---------- DataStorage 쓰기 크레딧 ----------
T['storage: 값 4,000바이트마다 1크레딧이고 빈 값도 1크레딧이다'] = function()
  eq(StorageBudget.cost(0), 1)
  eq(StorageBudget.cost(4000), 1)
  eq(StorageBudget.cost(4001), 2)
  eq(StorageBudget.cost(300000), 75)
end

T['storage: 최근 1분간 쓴 크레딧이 몫을 넘지 않는다'] = function()
  local s = StorageBudget.new(60)
  local spent, now = {}, 0
  for _ = 1, 600 do                                        -- 5분 동안 0.5초마다 7크레딧짜리 쓰기를 시도
    now = now + 0.5
    if StorageBudget.allows(s, now, 7) then
      StorageBudget.note(s, now, 7)
      spent[#spent + 1] = now
    end
  end
  for i = 1, #spent do
    local n = 0
    for j = i, #spent do if spent[j] - spent[i] < 60 then n = n + 7 end end
    assert(n <= 60, 'window ' .. n)
  end
  assert(#spent >= 5 * 8 - 1, 'writes ' .. #spent)         -- 몫이 있는 만큼은 쓴다
end

T['storage: 한 번에 몫보다 큰 쓰기는 1분에 한 번만 하고, 거절당하면 쉰다'] = function()
  local s = StorageBudget.new(60)
  eq(StorageBudget.allows(s, 0, 75), true)
  StorageBudget.note(s, 0, 75)
  eq(StorageBudget.allows(s, 30, 1), false)
  eq(StorageBudget.allows(s, 59.9, 75), false)
  eq(StorageBudget.allows(s, 60, 75), true)
  StorageBudget.backoff(s, 60, 30)
  eq(StorageBudget.allows(s, 89, 1), false)
  eq(StorageBudget.allows(s, 90, 1), true)
end

-- ---------- 보스 데미지 ----------
T['boss: 캐릭터별로 합쳐 간격마다 한 번 보고하고, 답을 받아야 다음으로 넘어간다'] = function()
  local b = BossDamageBatcher.new({ instanceId = 'ch1', bootId = 7 })
  BossDamageBatcher.add(b, 3, 's1', 11, 100)
  BossDamageBatcher.add(b, 3, 's1', 12, 40)
  BossDamageBatcher.add(b, 3, 's1', 11, 5)
  BossDamageBatcher.add(b, 3, 's1', 11, 0)
  BossDamageBatcher.add(b, 3, 's1', 11, -9)
  eq(BossDamageBatcher.tick(b, 2.9, false), nil)
  local r = BossDamageBatcher.tick(b, 0.1, false)
  eq(r.source, 'ch1-7') eq(r.seq, 1) eq(r.bossId, 3) eq(r.season, 's1')
  eq(#r.entries, 2)
  eq(r.entries[1].characterId, 11) eq(r.entries[1].damage, 105)
  eq(r.entries[2].damage, 40)
  -- 답을 못 받는 동안 쌓인 데미지는 다음 보고로 간다. 다시 보내는 보고는 번호도 내용도 그대로다.
  BossDamageBatcher.add(b, 3, 's1', 11, 1000)
  local again = BossDamageBatcher.tick(b, 3, false)
  eq(again, r) eq(again.entries[1].damage, 105)
  eq(BossDamageBatcher.unsent(b), 3)
  eq(BossDamageBatcher.ack(b, 1), true)
  eq(BossDamageBatcher.ack(b, 1), false)
  local nextReport = BossDamageBatcher.tick(b, 3, false)
  eq(nextReport.seq, 2) eq(nextReport.entries[1].damage, 1000)
  BossDamageBatcher.ack(b, 2)
  eq(BossDamageBatcher.unsent(b), 0)
  eq(BossDamageBatcher.tick(b, 10, false), nil)
end

T['boss: 시작값을 받기 전에는 쌓기만 하고, 다시 보내는 보고는 시작값이 바뀌어도 보낸 쪽 이름이 같다'] = function()
  local b = BossDamageBatcher.new({ instanceId = 'ch1' })
  BossDamageBatcher.add(b, 1, 's', 5, 10)
  eq(BossDamageBatcher.tick(b, 10, false), nil)
  b.bootId = 4
  local r = BossDamageBatcher.tick(b, 0, true)
  eq(r.source, 'ch1-4')
  b.bootId = 9
  eq(BossDamageBatcher.tick(b, 3, false).source, 'ch1-4')
  BossDamageBatcher.ack(b, r.seq)
  BossDamageBatcher.add(b, 1, 's', 5, 10)
  local later = BossDamageBatcher.tick(b, 3, false)
  eq(later.source, 'ch1-9') eq(later.seq, 2)
end

T['boss: 한 보고의 건수와 한 건의 상한을 지키고, 넘는 몫은 잃지 않고 다음 보고로 넘긴다'] = function()
  local b = BossDamageBatcher.new({ instanceId = 'ch1', bootId = 1, maxBatch = 3 })
  for id = 1, 7 do BossDamageBatcher.add(b, 1, 's', id, id) end
  BossDamageBatcher.add(b, 1, 's', 2, BossDamageBatcher.MAX_DAMAGE)
  local total, reports = 0, 0
  while BossDamageBatcher.unsent(b) > 0 do
    local r = BossDamageBatcher.tick(b, 3, false)
    assert(#r.entries <= 3, 'entries ' .. #r.entries)
    for _, e in ipairs(r.entries) do
      assert(e.damage >= 1 and e.damage <= BossDamageBatcher.MAX_DAMAGE, 'damage ' .. e.damage)
      total = total + e.damage
    end
    BossDamageBatcher.ack(b, r.seq)
    reports = reports + 1
    assert(reports < 20, 'does not finish')
  end
  eq(total, 28 + BossDamageBatcher.MAX_DAMAGE)
end

T['boss: 여러 보스가 동시에 맞으면 번갈아 보내고, 마감된 전투의 남은 데미지는 버린다'] = function()
  local b = BossDamageBatcher.new({ instanceId = 'ch1', bootId = 1, maxBatch = 1 })
  BossDamageBatcher.add(b, 1, 's', 10, 5)
  BossDamageBatcher.add(b, 1, 's', 11, 5)
  BossDamageBatcher.add(b, 2, 's', 10, 7)
  local first = BossDamageBatcher.tick(b, 3, false)
  eq(first.bossId, 1)
  BossDamageBatcher.ack(b, first.seq)
  local second = BossDamageBatcher.tick(b, 3, false)
  eq(second.bossId, 2)
  BossDamageBatcher.ack(b, second.seq)
  eq(BossDamageBatcher.close(b, 1, 's'), 1)
  eq(BossDamageBatcher.unsent(b), 0)
  eq(BossDamageBatcher.close(b, 1, 's'), 0)
end

-- ---------- 몬스터: 물리 이동, 배회 ----------
local function walker(over)
  local cfg = { spawnX = 0, maxHp = 100, aggroRange = 3, attackRange = 0.5, leashRange = 8, attackCooldown = 1, moveSpeed = 1, physical = true, wanderRange = 2, heightRange = 0.8, rng = seeded(3) }
  for k, v in pairs(over or {}) do cfg[k] = v end
  local m = MonsterAI.new(cfg)
  m.y = 0
  return m
end
-- 엔진의 물리를 흉내 낸다. 발판은 -edge ~ edge.
local function walk(m, seconds, players, edge)
  local seen = {}
  for _ = 1, math.floor(seconds / 0.1) do
    for _, a in ipairs(MonsterAI.update(m, 0.1, players)) do seen[#seen + 1] = a.type end
    local nextX = m.x + m.move * m.cfg.moveSpeed * 0.1
    m.blocked = math.abs(nextX) > edge
    if not m.blocked then m.x = nextX end
  end
  return seen
end

T['monster: 배회하는 동안 스폰 지점 근처와 발판을 벗어나지 않고, 실제로 움직인다'] = function()
  for _, edge in ipairs({ 1, 50 }) do
    local m = walker()
    local min, max = 0, 0
    for _ = 1, 600 do
      walk(m, 0.1, {}, edge)
      min, max = math.min(min, m.x), math.max(max, m.x)
    end
    assert(max - min > 0.8, 'did not move: ' .. (max - min))
    assert(max <= math.min(edge, 2.2) and min >= -math.min(edge, 2.2), 'out of range')
  end
end

T['monster: 먼저 덤비지 않는 몬스터는 닿으면 피해만 주고, 맞으면 쫓는다'] = function()
  local m = walker({ passive = true, wanderRange = nil })
  m.cfg.wanderRange = nil
  local seen = walk(m, 2.5, { { id = 'a', x = 0.3, y = 0, alive = true } }, 50)
  eq(#seen, 3)
  eq(m.state, MonsterAI.IDLE)
  MonsterAI.onDamaged(m, 'a', 10)
  walk(m, 1, { { id = 'a', x = 2, y = 0, alive = true } }, 50)
  assert(m.x > 0.7)
end

T['monster: 다른 높이의 플레이어는 알아채지 않고, 쫓다가 닿지 못하면 포기하고 돌아온다'] = function()
  local m = walker()
  m.cfg.wanderRange = nil
  walk(m, 1, { { id = 'a', x = 1, y = 2, alive = true } }, 50)
  eq(m.state, MonsterAI.IDLE)
  walk(m, 0.5, { { id = 'a', x = 2, y = 0, alive = true } }, 50)
  eq(m.state, MonsterAI.CHASE)
  walk(m, 4.5, { { id = 'a', x = 2, y = 3, alive = true } }, 50)
  eq(m.state, MonsterAI.RETURN)
  walk(m, 4, { { id = 'a', x = 2, y = 3, alive = true } }, 50)
  eq(m.state, MonsterAI.IDLE)
end

T['monster: 떨어져서 돌아갈 수 없으면 그 자리를 새 자리로 삼는다'] = function()
  local m = walker()
  m.cfg.wanderRange = nil
  m.state = MonsterAI.RETURN
  m.x, m.hp = 5, 40
  m.blocked = true
  local actions = MonsterAI.update(m, 0.1, {})
  eq(actions[1].type, 'reset')
  eq(m.hp, 100)
  eq(m.cfg.spawnX, 5)
end

T['monster: 맞으면 잠깐 멈춘다'] = function()
  local m = walker({ hitStun = 0.4 })
  local p = { { id = 'a', x = 2, y = 0, alive = true } }
  MonsterAI.update(m, 0.1, p)
  MonsterAI.onDamaged(m, 'a', 10)
  for _ = 1, 4 do MonsterAI.update(m, 0.1, p) eq(m.move, 0) end
  MonsterAI.update(m, 0.1, p)
  MonsterAI.update(m, 0.1, p)
  eq(m.move, 1)
end

-- ---------- 플레이어 ----------
T['stats: 레벨, 직업, 장비, 스킬이 오르면 능력치도 오른다'] = function()
  local base = PlayerStats.derive({ level = 10, job = 0, weaponAttack = 17 })
  local warrior = PlayerStats.derive({ level = 10, job = 100, weaponAttack = 28, equipDefense = 8, hpPercent = 20, buffDefense = 10 })
  eq(base.maxHp, 176)
  eq(warrior.maxHp, math.floor(376 * 1.2))
  assert(warrior.attack > base.attack)
  eq(warrior.defense, base.defense + 18)
  for level = 1, 199 do
    local a, b = PlayerStats.derive({ level = level, job = 0 }), PlayerStats.derive({ level = level + 1, job = 0 })
    assert(b.maxHp > a.maxHp and b.attack >= a.attack and b.maxMp > a.maxMp)
  end
  eq(PlayerStats.skillValue({ 160, 5 }, 3), 175)
  eq(PlayerStats.skillValue(nil, 3), 0)
end

T['stats: 스킬 포인트는 전직할 때 1, 그 뒤 레벨마다 3 이고 찍은 만큼 준다'] = function()
  eq(PlayerStats.skillPoints(0, 30, {}), 0)
  eq(PlayerStats.skillPoints(100, 10, {}), 1)
  eq(PlayerStats.skillPoints(100, 12, { { level = 3 }, { level = 1 } }), 3)
  eq(PlayerStats.skillPoints(100, 10, { { level = 5 } }), 0)
end

T['vitals: 맞은 직후에는 다시 맞지 않고, HP 가 다하면 죽었다가 부활한다'] = function()
  local v = Vitals.new(100, 50)
  eq(Vitals.damage(v, 30, 10), 30)
  eq(Vitals.damage(v, 30, 10.5), 0)
  eq(Vitals.damage(v, 0, 12), 0)
  eq(Vitals.damage(v, 30, 12), 30)
  eq(Vitals.damage(v, 500, 14), 40)
  eq(v.dead, true)
  eq(Vitals.damage(v, 5, 20), 0)
  eq(Vitals.heal(v, 50, 0), false)
  eq(Vitals.act(v, 30, 1, 0), 'DEAD')
  Vitals.revive(v, 30)
  eq(v.hp, 100)
  eq(Vitals.canBeHit(v, 31), false)
  eq(Vitals.canBeHit(v, 33), true)
end

T['vitals: 공격은 간격과 MP 를 지켜야 하고, 거절되면 MP 를 쓰지 않는다'] = function()
  local v = Vitals.new(100, 10)
  eq(Vitals.act(v, 1, 0.6, 6), nil)
  eq(Vitals.act(v, 1.3, 0.6, 1), 'TOO_FAST')
  eq(Vitals.act(v, 2, 0.6, 6), 'NO_MP')
  eq(v.mp, 4)
  eq(Vitals.act(v, 2, 0.6, 0), nil)
end

T['vitals: 가득하면 포션을 쓰지 않고, 강화 효과는 겹치지 않고 시간이 지나면 끝난다'] = function()
  local v = Vitals.new(100, 50)
  eq(Vitals.heal(v, 50, 0), false)
  v.hp = 80
  eq(Vitals.heal(v, 50, 0), true)
  eq(v.hp, 100)
  Vitals.addBuff(v, 1001003, 10, 60)
  Vitals.addBuff(v, 1001003, 12, 90)
  eq(Vitals.buffTotal(v, 70), 12)
  eq(Vitals.buffTotal(v, 90), 0)
  Vitals.setMax(v, 60, 20, false)
  eq(v.hp, 60)
  Vitals.setMax(v, 200, 90, true)
  eq(v.hp + v.mp, 290)
end

T['ground: 장비 칸이 가득 차면 장비만 건너뛰고 바닥에 남긴다'] = function()
  local g = GroundItems.new()
  GroundItems.add(g, { map = 'm', x = 0, y = 0, code = 1302000, quantity = 1 }, 'a', 0)
  local who = { userId = 'a', map = 'm', x = 0, y = 0, noEquip = true }
  eq(GroundItems.pick(g, who, 1), nil)
  eq(who.skipped, true)
  GroundItems.add(g, { map = 'm', x = 0.3, y = 0, code = 4000001, quantity = 1 }, 'a', 0)
  eq(GroundItems.pick(g, who, 1).code, 4000001)
  who = { userId = 'b', map = 'm', x = 0, y = 0, noEquip = true }
  eq(GroundItems.pick(g, who, 1), nil)
  eq(who.skipped, nil, '아직 주울 수 없는 남의 것은 알리지 않는다')
  eq(GroundItems.pick(g, { userId = 'a', map = 'm', x = 0, y = 0 }, 1).code, 1302000)
end

T['ground: 잡은 사람과 파티가 먼저 줍고, 한 번만 주워지고, 시간이 지나면 사라진다'] = function()
  local g = GroundItems.new()
  GroundItems.add(g, { map = 'm', x = 0, y = 0, meso = 10 }, 'a', 0)
  local other = { userId = 'b', map = 'm', x = 0.2, y = 0 }
  eq(GroundItems.pick(g, other, 5), nil)
  eq(GroundItems.pick(g, { userId = 'a', map = 'other', x = 0, y = 0 }, 5), nil)
  eq(GroundItems.pick(g, { userId = 'a', map = 'm', x = 3, y = 0 }, 5), nil)
  eq(GroundItems.pick(g, { userId = 'b', map = 'm', x = 0, y = 0, friends = { a = true } }, 5).meso, 10)
  eq(GroundItems.pick(g, { userId = 'a', map = 'm', x = 0, y = 0 }, 5), nil)
  GroundItems.add(g, { map = 'm', x = 0, y = 0, meso = 11 }, 'a', 0)
  eq(GroundItems.pick(g, other, 15).meso, 11)
  GroundItems.add(g, { map = 'm', x = 0, y = 0, meso = 12 }, 'a', 0)
  eq(#GroundItems.expire(g, 119), 0)
  eq(#GroundItems.expire(g, 120), 1)
  eq(#g.items, 0)
end

T['party: 초대를 받아야 맺어지고, 정원과 파티장을 지킨다'] = function()
  local p = Party.new()
  eq(Party.accept(p, 'b', 0), 'PARTY_NO_INVITE')
  eq(Party.invite(p, 'a', 'a', 0), 'PARTY_SELF')
  eq(Party.invite(p, 'a', 'b', 0), nil)
  eq(Party.accept(p, 'b', 31), 'PARTY_NO_INVITE')
  for _, id in ipairs({ 'b', 'c', 'd', 'e', 'f' }) do
    eq(Party.invite(p, 'a', id, 40), nil)
    eq(Party.accept(p, id, 41), nil)
  end
  eq(#Party.of(p, 'a').members, 6)
  eq(Party.invite(p, 'a', 'g', 42), 'PARTY_FULL')
  eq(Party.invite(p, 'b', 'g', 42), 'PARTY_NOT_LEADER')
  eq(Party.invite(p, 'x', 'b', 42), 'PARTY_ALREADY')
  eq(Party.friends(p, 'a').c, true)
  eq(Party.friends(p, 'a').a, nil)
end

T['party: 파티장이 나가면 이어받고, 혼자 남으면 없어지며, 나간 사람의 초대는 무효다'] = function()
  local p = Party.new()
  Party.invite(p, 'a', 'b', 0) Party.accept(p, 'b', 1)
  Party.invite(p, 'a', 'c', 0) Party.accept(p, 'c', 1)
  Party.invite(p, 'a', 'z', 2)
  eq(#Party.leave(p, 'a'), 2)
  eq(Party.of(p, 'b').leader, 'b')
  eq(Party.accept(p, 'z', 3), 'PARTY_NO_INVITE')
  eq(#Party.leave(p, 'b'), 1)
  eq(Party.of(p, 'c'), nil)
  eq(#Party.leave(p, 'c'), 0)
end

T['batcher: 쓴 포션도 합쳐 보내고, 저장 전의 가방 변화를 알려 준다'] = function()
  local b = GrantBatcher.new({ instanceId = 'i', bootId = '1' })
  GrantBatcher.add(b, { characterId = 1, itemCode = 5, quantity = 3 })
  GrantBatcher.add(b, { characterId = 1, itemCode = 5, used = 1 })
  local batch = GrantBatcher.tick(b, 10, 10, false)
  eq(#batch.grants, 1)
  eq(batch.grants[1].used, 1)
  GrantBatcher.add(b, { characterId = 1, itemCode = 5, used = 1 })
  eq(GrantBatcher.unsentItems(b, 1)[5], 1)
  eq(next(GrantBatcher.unsentItems(b, 2)), nil)
  GrantBatcher.add(b, { characterId = 1, meso = 7 })
  eq(GrantBatcher.unsentMeso(b, 1), 7)
  eq(GrantBatcher.unsentMeso(b, 2), 0)
  eq(GrantBatcher.isSending(b, 2), false)
end

local names = {}
for name in pairs(T) do names[#names + 1] = name end
table.sort(names)
return { tests = T, names = names }
