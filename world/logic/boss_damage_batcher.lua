-- 월드 보스 데미지 모아 보내기.
--
-- 때릴 때마다 백엔드에 알리면 외부 요청 한도(분당 120회)를 바로 넘는다. 캐릭터별로 합쳐 두었다가 몇 초에 한 번 보고한다.
--
-- - 보고마다 보낸 쪽(채널-시작값)과 순번을 붙인다. 응답을 못 받으면 같은 번호, 같은 내용으로 다시 보내고,
--   백엔드는 보낸 쪽마다 마지막 순번보다 클 때만 더한다. 두 번 더해지지 않는다.
-- - 앞 보고의 답을 받기 전에는 다음 보고를 보내지 않는다. 그동안의 데미지는 계속 합쳐진다.
-- - 한 보고는 보스 하나, 시즌 하나의 것이다. 여러 보스가 동시에 맞고 있으면 번갈아 보낸다.
-- - 이 내용은 월드 서버 밖에 적어 두지 않는다. 월드 서버가 죽으면 아직 보내지 않은 몇 초 분량의 데미지는 잃는다.
local BossDamageBatcher = {}

-- 한 건의 상한. 백엔드(src/modules/boss.ts 의 MAX_DAMAGE_PER_ENTRY)와 같아야 한다. 넘는 양은 다음 보고로 넘긴다.
BossDamageBatcher.MAX_DAMAGE = 1000000000000

--- opts: { instanceId, bootId, flushInterval = 3, maxBatch = 200 }
-- bootId 는 사냥 보상과 같은 시작값이다. 받기 전에는 쌓기만 한다.
function BossDamageBatcher.new(opts)
  return {
    instanceId = opts.instanceId,
    bootId = opts.bootId,
    flushInterval = opts.flushInterval or 3,
    maxBatch = opts.maxBatch or 200,
    fights = {},     -- 아직 보내지 않은 데미지. 보스 · 시즌마다 { bossId, season, order = { 캐릭터 번호 }, damage = { [캐릭터 번호] = 합 } }
    inflight = nil,  -- 보냈지만 답을 못 받은 보고 { bossId, season, source, seq, entries }
    seq = 0,
    sinceFlush = 0,
  }
end

local function fightOf(b, bossId, season)
  for _, f in ipairs(b.fights) do
    if f.bossId == bossId and f.season == season then return f end
  end
  return nil
end

--- 데미지를 쌓는다. 0 이하는 무시한다.
function BossDamageBatcher.add(b, bossId, season, characterId, damage)
  if damage == nil or damage <= 0 then return end
  local fight = fightOf(b, bossId, season)
  if fight == nil then
    fight = { bossId = bossId, season = season, order = {}, damage = {} }
    b.fights[#b.fights + 1] = fight
  end
  if fight.damage[characterId] == nil then
    fight.order[#fight.order + 1] = characterId
    fight.damage[characterId] = 0
  end
  fight.damage[characterId] = fight.damage[characterId] + math.floor(damage)
end

--- 매 프레임 호출. 지금 보낼 보고가 있으면 { bossId, season, source, seq, entries } 를 돌려주고, 없으면 nil.
-- force: 간격을 기다리지 않는다(유저가 나갈 때. 남은 유저가 없으면 인스턴스가 닫힌다).
function BossDamageBatcher.tick(b, dt, force)
  b.sinceFlush = b.sinceFlush + dt
  if not force and b.sinceFlush < b.flushInterval then return nil end
  if b.inflight == nil then
    local fight = b.fights[1]
    if fight == nil or b.bootId == nil then return nil end
    local entries, restOrder = {}, {}
    for _, id in ipairs(fight.order) do
      local amount = fight.damage[id]
      if #entries < b.maxBatch then
        local sent = math.min(amount, BossDamageBatcher.MAX_DAMAGE)
        entries[#entries + 1] = { characterId = id, damage = sent }
        amount = amount - sent
      end
      if amount > 0 then
        fight.damage[id] = amount
        restOrder[#restOrder + 1] = id
      else
        fight.damage[id] = nil
      end
    end
    fight.order = restOrder
    -- 보낸 보스는 줄의 맨 뒤로 보낸다. 남은 것이 없으면 뺀다.
    table.remove(b.fights, 1)
    if #restOrder > 0 then b.fights[#b.fights + 1] = fight end
    b.seq = b.seq + 1
    -- 보낸 쪽은 묶을 때 정한다. 다시 보내는 사이에 시작값이 바뀌어도 같은 이름으로 가야 백엔드가 같은 보고로 알아본다.
    b.inflight = { bossId = fight.bossId, season = fight.season, source = b.instanceId .. '-' .. b.bootId, seq = b.seq, entries = entries }
  end
  b.sinceFlush = 0
  return b.inflight
end

--- 백엔드가 답한 보고를 정리한다(더했음, 이미 받았음, 마감됨, 받을 수 없는 내용 모두).
function BossDamageBatcher.ack(b, seq)
  if b.inflight ~= nil and b.inflight.seq == seq then
    b.inflight = nil
    return true
  end
  return false
end

--- 마감된 보스 · 시즌의 남은 데미지를 버린다. 보내도 받지 않는다. 돌려주는 값은 버린 캐릭터 수.
function BossDamageBatcher.close(b, bossId, season)
  local kept, dropped = {}, 0
  for _, f in ipairs(b.fights) do
    if f.bossId == bossId and f.season == season then
      dropped = dropped + #f.order
    else
      kept[#kept + 1] = f
    end
  end
  b.fights = kept
  return dropped
end

--- 아직 백엔드에 반영되지 않은 건수(캐릭터 수).
function BossDamageBatcher.unsent(b)
  local n = 0
  for _, f in ipairs(b.fights) do n = n + #f.order end
  if b.inflight ~= nil then n = n + #b.inflight.entries end
  return n
end

return BossDamageBatcher
