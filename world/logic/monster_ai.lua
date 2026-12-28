-- 몬스터 AI 상태 기계: 대기(배회) → 추적 → 공격 → 복귀, 그리고 사망 → 부활
-- 화면에 그리는 일은 하지 않고 "무엇을 할지"만 결정해 돌려준다. 실제 이동과 공격은 월드 쪽 컴포넌트가 수행한다.
local MonsterAI = {}

local ARRIVE_DISTANCE = 0.1
local RETURN_LIMIT = 5
local LOST_LIMIT = 4

MonsterAI.IDLE = 'IDLE'
MonsterAI.CHASE = 'CHASE'
MonsterAI.ATTACK = 'ATTACK'
MonsterAI.RETURN = 'RETURN'
MonsterAI.DEAD = 'DEAD'

--- cfg: { spawnX, maxHp, aggroRange, attackRange, leashRange, attackCooldown, moveSpeed, respawnDelay = 5 }
-- 더 정할 수 있는 것(없으면 쓰지 않는다)
--   physical     true 면 위치를 직접 바꾸지 않고 갈 방향(m.move: -1, 0, 1)만 정한다. 실제 이동은 엔진의 물리가 하고,
--                호출하는 쪽이 매번 실제 위치를 m.x, m.y 에, 앞이 막혔는지(발판 끝)를 m.blocked 에 넣어 준다.
--   wanderRange  대기 중에 스폰 지점에서 이 거리 안을 돌아다닌다. rng 가 필요하다.
--   passive      true 면 맞기 전에는 쫓지 않는다. 몸이 닿으면 피해는 준다.
--   heightRange  높이 차이가 이보다 크면 다른 발판으로 보고 쫓거나 때리지 않는다.
--   hitStun      맞은 뒤 움직이지 못하는 시간
function MonsterAI.new(cfg)
  return {
    cfg = cfg,
    state = MonsterAI.IDLE,
    x = cfg.spawnX,
    hp = cfg.maxHp,
    targetId = nil,
    cooldown = 0,
    lastAttackerId = nil,
    deathReported = false,
    respawnIn = 0,
    move = 0,
    blocked = false,
    stun = 0,
    lostFor = 0,
    returnFor = 0,
    wanderDir = 0,
    wanderFor = 0,
  }
end

-- 같은 높이(발판)에 있는가. 높이를 모르면 같은 것으로 본다.
local function sameHeight(m, p)
  if m.cfg.heightRange == nil or m.y == nil or p.y == nil then return true end
  return math.abs(p.y - m.y) <= m.cfg.heightRange
end

local function findPlayer(players, id)
  for _, p in ipairs(players) do
    if p.id == id and p.alive then return p end
  end
  return nil
end

local function nearestPlayer(m, players, range)
  local best, bestDist = nil, nil
  for _, p in ipairs(players) do
    local d = math.abs(p.x - m.x)
    if p.alive and d <= range and sameHeight(m, p) and (bestDist == nil or d < bestDist) then
      best, bestDist = p, d
    end
  end
  return best
end

local function moveToward(m, x, dt)
  local step = m.cfg.moveSpeed * dt
  local diff = x - m.x
  if m.cfg.physical then
    if math.abs(diff) <= ARRIVE_DISTANCE then return true end
    m.move = 1
    if diff < 0 then m.move = -1 end
    return false
  end
  if math.abs(diff) <= step then
    m.x = x
  elseif diff > 0 then
    m.x = m.x + step
  else
    m.x = m.x - step
  end
  return m.x == x
end

-- 대기 중의 배회. 몇 초마다 서 있을지 어느 쪽으로 걸을지 새로 정하고, 발판 끝에 닿으면 돌아선다.
local function wander(m, dt)
  local cfg = m.cfg
  m.wanderFor = m.wanderFor - dt
  if m.wanderFor <= 0 then
    m.wanderFor = 1 + cfg.rng() * 3
    local r = cfg.rng()
    m.wanderDir = 0
    if r < 0.35 then m.wanderDir = -1 elseif r < 0.7 then m.wanderDir = 1 end
  end
  if m.blocked then m.wanderDir = -m.wanderDir end
  if m.x - cfg.spawnX > cfg.wanderRange then m.wanderDir = -1 end
  if cfg.spawnX - m.x > cfg.wanderRange then m.wanderDir = 1 end
  m.move = m.wanderDir
  if not cfg.physical then m.x = m.x + m.wanderDir * cfg.moveSpeed * dt end
end

local function startReturn(m)
  m.state = MonsterAI.RETURN
  m.targetId = nil
  m.returnFor = 0
  m.lostFor = 0
end

--- 한 프레임 진행. players: { {id, x, alive} ... }
-- 반환: 이번 프레임에 일어난 일의 목록. 예: { {type='attack', targetId=3}, {type='reset'} }
function MonsterAI.update(m, dt, players)
  local actions = {}
  local cfg = m.cfg
  m.move = 0

  if m.state == MonsterAI.DEAD then
    -- 사망은 정확히 한 번만 알린다. 보상을 주는 쪽이 이 신호만 보고 지급하므로 두 번 나오면 두 번 지급된다.
    if not m.deathReported then
      m.deathReported = true
      actions[#actions + 1] = { type = 'dead', killerId = m.lastAttackerId }
    end
    m.respawnIn = m.respawnIn - dt
    if m.respawnIn <= 0 then
      m.state = MonsterAI.IDLE
      m.x = cfg.spawnX
      m.hp = cfg.maxHp
      m.cooldown = 0
      m.stun = 0
      m.lostFor = 0
      m.lastAttackerId = nil
      m.deathReported = false
      actions[#actions + 1] = { type = 'respawn' }
    end
    return actions
  end

  if m.cooldown > 0 then m.cooldown = m.cooldown - dt end
  if m.stun > 0 then
    m.stun = m.stun - dt
    return actions
  end

  -- 스폰 지점에서 너무 멀어지면 어떤 상태든 복귀한다. 몬스터를 멀리 끌고 가서 일방적으로 때리는 것을 막는다.
  if m.state ~= MonsterAI.RETURN and math.abs(m.x - cfg.spawnX) > cfg.leashRange then
    startReturn(m)
  end

  if m.state == MonsterAI.RETURN then
    -- 복귀 중에는 주변 플레이어를 무시한다. 도착하면 체력을 모두 회복하고 대기로 돌아간다.
    -- 낮은 발판으로 떨어졌으면 걸어서는 돌아갈 수 없다. 5초 안에 닿지 못하거나 앞이 막히면 그 자리를 새 자리로 삼는다.
    m.returnFor = m.returnFor + dt
    local arrived = moveToward(m, cfg.spawnX, dt)
    if not arrived and cfg.physical and (m.blocked or m.returnFor > RETURN_LIMIT) then
      cfg.spawnX = m.x
      arrived = true
    end
    if arrived then
      m.move = 0
      m.hp = cfg.maxHp
      m.state = MonsterAI.IDLE
      m.lastAttackerId = nil
      actions[#actions + 1] = { type = 'reset' }
    end
    return actions
  end

  if m.state == MonsterAI.IDLE then
    if cfg.passive then
      -- 먼저 덤비지 않는 몬스터도 몸이 닿으면 아프다.
      local near = nearestPlayer(m, players, cfg.attackRange)
      if near ~= nil and m.cooldown <= 0 then
        m.cooldown = cfg.attackCooldown
        actions[#actions + 1] = { type = 'attack', targetId = near.id }
      end
      if cfg.wanderRange ~= nil then wander(m, dt) end
      return actions
    end
    local p = nearestPlayer(m, players, cfg.aggroRange)
    if p == nil and cfg.wanderRange ~= nil then wander(m, dt) end
    if p then
      m.targetId = p.id
      m.state = MonsterAI.CHASE
    end
    return actions
  end

  -- 추적/공격 중: 대상이 죽었거나 사라졌으면 가까운 다른 대상을 찾고, 없으면 복귀한다.
  local target = findPlayer(players, m.targetId)
  if target == nil then
    local p = nearestPlayer(m, players, cfg.aggroRange)
    if p then
      m.targetId = p.id
      m.state = MonsterAI.CHASE
      target = p
    else
      startReturn(m)
      return actions
    end
  end

  -- 다른 발판에 있거나 발판 끝에 막혀 닿지 못하면 잠깐 기다렸다가 포기한다.
  local dist = math.abs(target.x - m.x)
  local reachable = sameHeight(m, target)
  if not reachable or (m.blocked and dist > cfg.attackRange) then
    m.lostFor = m.lostFor + dt
    if m.lostFor > LOST_LIMIT then
      startReturn(m)
      return actions
    end
  else
    m.lostFor = 0
  end
  if reachable and dist <= cfg.attackRange then
    m.state = MonsterAI.ATTACK
    if m.cooldown <= 0 then
      m.cooldown = cfg.attackCooldown
      actions[#actions + 1] = { type = 'attack', targetId = target.id }
    end
  else
    m.state = MonsterAI.CHASE
    moveToward(m, target.x, dt)
    if m.blocked and cfg.physical then m.move = 0 end
  end
  return actions
end

--- 피격 통보. 인식 범위 밖에서 맞아도 때린 대상을 쫓아간다. 복귀 중이거나 이미 죽었으면 무시한다.
-- 마지막으로 때린 플레이어를 처치한 사람으로 본다. 공격자를 모르는 피해로 죽으면 그 전에 때린 플레이어다.
function MonsterAI.onDamaged(m, attackerId, damage)
  if m.state == MonsterAI.RETURN or m.state == MonsterAI.DEAD then return 0 end
  local dealt = math.min(damage, m.hp)
  m.hp = m.hp - dealt
  if attackerId ~= nil then m.lastAttackerId = attackerId end
  if m.cfg.hitStun ~= nil and dealt > 0 then m.stun = m.cfg.hitStun end
  if m.hp <= 0 then
    m.state = MonsterAI.DEAD
    m.targetId = nil
    m.respawnIn = m.cfg.respawnDelay or 5
    return dealt
  end
  -- 공격자를 알 수 없는 피해(함정, 지속 피해)는 체력만 깎고, 쫓을 대상은 정하지 않는다.
  if m.state == MonsterAI.IDLE and attackerId ~= nil then
    m.targetId = attackerId
    m.state = MonsterAI.CHASE
  end
  return dealt
end

return MonsterAI
