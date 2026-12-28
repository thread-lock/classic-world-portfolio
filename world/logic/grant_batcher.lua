-- 사냥 보상(메소, 아이템, 경험치) 모아 보내기.
--
-- MSW 월드 서버의 외부 HTTP 요청은 인스턴스당 분당 120회로 제한되고, 넘으면 30초간 요청이 막힌다.
-- 몬스터를 잡을 때마다 백엔드에 알리면 금방 한도를 넘으므로, 보상을 모았다가 일정 간격으로 한 묶음씩 보낸다.
--
-- - 모든 보상은 '지금 값'이 아니라 '늘어난 양'이다. 다른 채널의 보고와 겹치거나 순서가 바뀌어도 합계가 맞는다.
-- - 같은 캐릭터의 메소와 경험치, 같은 아이템은 보내기 전에 합친다. 처치 수가 아니라 접속자 수만큼만 쌓인다.
-- - 묶음마다 번호(시작값과 순번)를 붙인다. 응답을 못 받으면 같은 번호로 다시 보내고, 백엔드는 마지막 순번보다 클 때만 반영한다.
--   그래서 앞 묶음의 답을 받기 전에는 다음 묶음을 보내지 않는다. batchId(채널-시작값-순번)는 이 번호를 한 줄로 쓴 것이다.
-- - 보낸 묶음은 성공 응답을 받을 때까지 버리지 않는다.
-- - 아직 저장되지 않은 보상은 통째로 꺼내(snapshot) 월드 서버 밖에 적어 둘 수 있다. 월드 서버가 죽었다가 다시 시작하면
--   그 기록을 넣어(restore) 이어서 보낸다. 번호 규칙은 restore 의 설명에 있다.
-- - 1분 동안 쓴 요청 수를 세어, 다른 기능(거래소, 우편)이 쓸 몫을 남겨 둔다.
local GrantBatcher = {}

-- 한 건에 담을 수 있는 최대치. 백엔드의 상한(src/modules/grant.ts)과 같아야 한다. 넘으면 묶음 전체가 거절된다.
GrantBatcher.MAX_MESO = 10000000
GrantBatcher.MAX_EXP = 10000000
GrantBatcher.MAX_QUANTITY = 10000

--- opts: { instanceId, bootId, flushInterval = 5, urgentInterval = 2, maxBatch = 200, budgetPerMinute = 30 }
-- bootId 는 월드 서버가 시작될 때마다 백엔드에서 새로 받는 값이다. 받기 전에는 쌓기만 하고 묶지 않는다.
-- 순번은 재시작하면 1부터 다시 시작하므로, bootId 가 없으면 재시작 전의 묶음과 batchId 가 겹쳐
-- 백엔드가 새 묶음을 "이미 처리한 것"으로 보고 버리게 된다.
function GrantBatcher.new(opts)
  return {
    instanceId = opts.instanceId,
    bootId = opts.bootId,
    flushInterval = opts.flushInterval or 5,
    urgentInterval = opts.urgentInterval or 2,
    maxBatch = opts.maxBatch or 200,
    budgetPerMinute = opts.budgetPerMinute or 30,
    pending = {},      -- 아직 묶지 않은 보상
    merging = {},      -- 캐릭터와 아이템별로, pending 에서 더 합칠 수 있는 항목
    inflight = nil,    -- 보냈지만 응답을 못 받은 묶음 { bootId, seq, batchId, grants }
    legacy = {},       -- 재시작 전에 저장하지 못한 묶음 { old = true, bootId, seq, batchId, grants }. 예전 번호 그대로, 앞에서부터 하나씩 보낸다.
    version = 0,       -- 저장되지 않은 보상의 내용이 바뀔 때마다 오른다. 적어 둔 기록이 최신인지 비교하는 데 쓴다.
    seq = 0,
    sinceFlush = 0,
    sentTimes = {},    -- 최근 1분간 요청을 보낸 시각
  }
end

local function keyOf(grant)
  return tostring(grant.characterId) .. ':' .. tostring(grant.itemCode)
end

--- 보상을 쌓는다. grant: { characterId, meso, exp } 또는 { characterId, itemCode, quantity, used }
-- used 는 월드에서 쓴 개수(포션)다. 얻은 것과 같은 번호 체계로 보내야 다시 보내도 두 번 빠지지 않는다.
-- 같은 종류가 이미 쌓여 있으면 합친다. 합친 양이 한 건의 상한을 넘으면 새 항목으로 나눈다.
function GrantBatcher.add(b, grant)
  local meso, exp, quantity, used = grant.meso or 0, grant.exp or 0, grant.quantity or 0, grant.used or 0
  b.version = b.version + 1
  local key = keyOf(grant)
  local into = b.merging[key]
  if into ~= nil and into.meso + meso <= GrantBatcher.MAX_MESO and into.exp + exp <= GrantBatcher.MAX_EXP
    and into.quantity + quantity <= GrantBatcher.MAX_QUANTITY and into.used + used <= GrantBatcher.MAX_QUANTITY then
    into.meso = into.meso + meso
    into.exp = into.exp + exp
    into.quantity = into.quantity + quantity
    into.used = into.used + used
    return
  end
  local entry = { characterId = grant.characterId, meso = meso, exp = exp, itemCode = grant.itemCode, quantity = quantity, used = used }
  b.pending[#b.pending + 1] = entry
  b.merging[key] = entry
end

local function usedInLastMinute(b, now)
  local kept = {}
  for _, t in ipairs(b.sentTimes) do
    if now - t < 60 then kept[#kept + 1] = t end
  end
  b.sentTimes = kept
  return #kept
end

--- 매 프레임 호출. 지금 보내야 할 묶음이 있으면 { bootId, seq, batchId, grants } 를 돌려주고, 없으면 nil.
-- urgent: 저장을 기다리는 나간 유저가 있으면 true. 이때와 한 묶음이 넘게 밀렸을 때는 더 짧은 간격으로 보낸다.
function GrantBatcher.tick(b, dt, now, urgent)
  b.sinceFlush = b.sinceFlush + dt
  local old = b.legacy[1]
  if old == nil and b.bootId == nil then return nil end
  local interval = b.flushInterval
  if (urgent or old ~= nil or #b.pending > b.maxBatch) and b.urgentInterval < interval then interval = b.urgentInterval end
  if b.sinceFlush < interval then return nil end
  if usedInLastMinute(b, now) >= b.budgetPerMinute then return nil end

  -- 재시작 전의 묶음이 남아 있으면 그것부터 보낸다. 예전 시작값의 번호라 지금 시작값이 없어도 보낼 수 있다.
  if old ~= nil then
    b.sinceFlush = 0
    b.sentTimes[#b.sentTimes + 1] = now
    return old
  end

  if b.inflight == nil then
    if #b.pending == 0 then return nil end
    local grants = {}
    local n = math.min(#b.pending, b.maxBatch)
    for i = 1, n do grants[i] = b.pending[i] end
    local rest = {}
    -- 묶음에 들어간 항목에는 더 합치지 않는다. 다시 보낼 때 내용이 달라지면 안 된다.
    b.merging = {}
    for i = n + 1, #b.pending do
      rest[#rest + 1] = b.pending[i]
      b.merging[keyOf(b.pending[i])] = b.pending[i]
    end
    b.pending = rest
    b.seq = b.seq + 1
    b.inflight = { seq = b.seq, grants = grants }
    b.version = b.version + 1
  end
  -- 시작값을 새로 받았으면(forgetBoot) 남아 있던 묶음도 새 시작값의 번호로 보낸다. 순번은 그대로 이어 간다.
  b.inflight.bootId = b.bootId
  b.inflight.batchId = b.instanceId .. '-' .. b.bootId .. '-' .. b.inflight.seq
  -- inflight 가 남아 있으면(이전 전송 실패) 새로 묶지 않고 같은 묶음을 같은 batchId 로 다시 보낸다.

  b.sinceFlush = 0
  b.sentTimes[#b.sentTimes + 1] = now
  return b.inflight
end

--- 백엔드가 성공 응답을 준 묶음을 정리한다.
function GrantBatcher.ack(b, batchId)
  if b.legacy[1] ~= nil and b.legacy[1].batchId == batchId then
    table.remove(b.legacy, 1)
    b.version = b.version + 1
  elseif b.inflight ~= nil and b.inflight.batchId == batchId then
    b.inflight = nil
    b.version = b.version + 1
  end
end

--- 백엔드가 "내용이 잘못되어 받을 수 없다"고 답한 묶음을 버린다.
-- 이런 묶음은 몇 번을 다시 보내도 결과가 같다. 붙잡고 있으면 그 뒤에 쌓인 다른 유저의 보상이 전부 막히므로
-- 버리고 다음 묶음으로 넘어간다. 버린 묶음은 돌려주므로 호출한 쪽이 기록을 남길 수 있다.
-- 응답을 못 받은 경우(네트워크 오류, 서버 장애)에는 쓰면 안 된다. 그때는 그대로 두면 다시 보낸다.
function GrantBatcher.reject(b, batchId)
  if b.legacy[1] ~= nil and b.legacy[1].batchId == batchId then
    b.version = b.version + 1
    return table.remove(b.legacy, 1)
  end
  if b.inflight ~= nil and b.inflight.batchId == batchId then
    local dropped = b.inflight
    b.inflight = nil
    b.version = b.version + 1
    return dropped
  end
  return nil
end

--- 백엔드가 "모르는 시작값"이라고 답함(백엔드 DB 를 백업으로 되돌린 경우 등). 시작값을 새로 받을 때까지 보내지 않는다.
-- 그 묶음은 반영되지 않은 것이므로 버리지 않는다. 새 시작값을 받으면 다시 나온다.
function GrantBatcher.forgetBoot(b)
  b.bootId = nil
end

--- 아직 저장이 확인되지 않은 보상이 있는 캐릭터의 모음 { [characterId] = true }.
function GrantBatcher.unsentCharacters(b)
  local set = {}
  for _, g in ipairs(b.pending) do set[g.characterId] = true end
  if b.inflight ~= nil then
    for _, g in ipairs(b.inflight.grants) do set[g.characterId] = true end
  end
  for _, old in ipairs(b.legacy) do
    for _, g in ipairs(old.grants) do set[g.characterId] = true end
  end
  return set
end

--- 한 캐릭터가 얻었지만 아직 저장이 확인되지 않은 경험치의 합.
function GrantBatcher.unsentExp(b, characterId)
  local sum = 0
  for _, g in ipairs(b.pending) do
    if g.characterId == characterId then sum = sum + g.exp end
  end
  if b.inflight ~= nil then
    for _, g in ipairs(b.inflight.grants) do
      if g.characterId == characterId then sum = sum + g.exp end
    end
  end
  for _, old in ipairs(b.legacy) do
    for _, g in ipairs(old.grants) do
      if g.characterId == characterId then sum = sum + (g.exp or 0) end
    end
  end
  return sum
end

--- 이 캐릭터의 보상이 지금 전송 중인가. 이때 백엔드에서 받은 캐릭터 값에는 그 보상이 들어 있을 수도, 아닐 수도 있다.
function GrantBatcher.isSending(b, characterId)
  local function has(grants)
    for _, g in ipairs(grants) do
      if g.characterId == characterId then return true end
    end
    return false
  end
  if b.inflight ~= nil and has(b.inflight.grants) then return true end
  return b.legacy[1] ~= nil and has(b.legacy[1].grants)
end

--- 한 캐릭터가 얻었지만 아직 저장이 확인되지 않은 메소의 합.
function GrantBatcher.unsentMeso(b, characterId)
  local sum = 0
  local function collect(grants)
    for _, g in ipairs(grants) do
      if g.characterId == characterId then sum = sum + (g.meso or 0) end
    end
  end
  collect(b.pending)
  if b.inflight ~= nil then collect(b.inflight.grants) end
  for _, old in ipairs(b.legacy) do collect(old.grants) end
  return sum
end

--- 한 캐릭터의 가방에서 아직 저장되지 않은 변화 { [itemCode] = 얻은 수 - 쓴 수 }. 저장된 수량에 더하면 지금 수량이 된다.
function GrantBatcher.unsentItems(b, characterId)
  local sum = {}
  local function collect(grants)
    for _, g in ipairs(grants) do
      if g.characterId == characterId and g.itemCode ~= nil then
        sum[g.itemCode] = (sum[g.itemCode] or 0) + (g.quantity or 0) - (g.used or 0)
      end
    end
  end
  collect(b.pending)
  if b.inflight ~= nil then collect(b.inflight.grants) end
  for _, old in ipairs(b.legacy) do collect(old.grants) end
  return sum
end

--- 아직 백엔드에 반영되지 않은 보상 건수(종료 전에 0 이 될 때까지 보내야 한다).
function GrantBatcher.unsent(b)
  local n = #b.pending
  if b.inflight ~= nil then n = n + #b.inflight.grants end
  for _, old in ipairs(b.legacy) do n = n + #old.grants end
  return n
end

--- 저장되지 않은 보상 전체를 적어 둘 수 있는 형태로 꺼낸다. 시작값을 받기 전이면 nil(적을 것이 없다).
-- maxEntries: 담을 최대 건수. 넘으면 아직 묶지 않은 보상의 뒤쪽부터 뺀다(앞쪽만 남아야 restore 의 번호 규칙이 맞는다).
-- 빈 표는 넣지 않는다. 문자열로 바꿨다가 되돌릴 때 목록인지 사전인지 알 수 없게 되기 때문이다.
function GrantBatcher.snapshot(b, maxEntries)
  if b.bootId == nil then return nil end
  local snap = { v = 1, instanceId = b.instanceId, bootId = b.bootId, seq = b.seq, maxBatch = b.maxBatch }
  local room = maxEntries
  if #b.legacy > 0 then
    snap.legacy = {}
    for i, old in ipairs(b.legacy) do
      snap.legacy[i] = { bootId = old.bootId, seq = old.seq, grants = old.grants }
      room = room - #old.grants
    end
  end
  if b.inflight ~= nil then
    snap.inflight = { seq = b.inflight.seq, grants = b.inflight.grants }
    room = room - #b.inflight.grants
  end
  local n = math.min(#b.pending, math.max(room, 0))
  if n > 0 then
    snap.pending = {}
    for i = 1, n do snap.pending[i] = b.pending[i] end
  end
  if n < #b.pending then snap.truncated = #b.pending - n end
  return snap
end

local function isId(v)
  return type(v) == 'number' or type(v) == 'string'
end

local function validGrants(grants)
  if type(grants) ~= 'table' or #grants == 0 then return false end
  for _, g in ipairs(grants) do
    if type(g) ~= 'table' or type(g.characterId) ~= 'number' then return false end
  end
  return true
end

--- 재시작 전에 적어 둔 기록(snapshot 의 결과)을 넣는다. 돌려주는 값은 되살린 보상 건수.
--
-- 되살린 보상은 지금 시작값이 아니라 "기록에 적힌 예전 시작값"의 번호로 보낸다.
--   보내던 묶음      → 예전 순번 그대로
--   묶지 않은 보상   → 그다음 순번부터, 앞에서부터 maxBatch 건씩
-- 죽기 전의 서버가 묶었을 번호와 같은 번호가 된다(나누는 크기도 지금 설정이 아니라 기록에 적힌 값을 쓴다).
-- 그래서 기록이 실제보다 뒤처져 있어도(기록한 뒤에 더 보내고 죽음)
-- 백엔드가 예전 시작값의 마지막 순번과 비교해, 이미 받은 것은 버리고 받지 않은 것만 반영한다. 두 번 지급되지 않는다.
-- 지금 시작값의 새 번호로 보내면 이 비교를 할 수 없어, 이미 저장된 보상을 한 번 더 지급하게 된다.
function GrantBatcher.restore(b, snap)
  if type(snap) ~= 'table' or snap.v ~= 1 or not isId(snap.bootId) or type(snap.seq) ~= 'number' then return 0 end
  local restored = 0
  local function push(bootId, seq, grants)
    if not isId(bootId) or type(seq) ~= 'number' or not validGrants(grants) then return end
    for _, g in ipairs(grants) do
      g.meso, g.exp, g.quantity, g.used = g.meso or 0, g.exp or 0, g.quantity or 0, g.used or 0
    end
    b.legacy[#b.legacy + 1] = { old = true, bootId = bootId, seq = seq, batchId = b.instanceId .. '-' .. bootId .. '-' .. seq, grants = grants }
    restored = restored + #grants
  end
  if type(snap.legacy) == 'table' then
    for _, old in ipairs(snap.legacy) do
      if type(old) == 'table' then push(old.bootId, old.seq, old.grants) end
    end
  end
  if type(snap.inflight) == 'table' then push(snap.bootId, snap.inflight.seq, snap.inflight.grants) end
  if type(snap.pending) == 'table' then
    local seq = snap.seq
    local size = b.maxBatch
    if type(snap.maxBatch) == 'number' and snap.maxBatch >= 1 then size = math.floor(snap.maxBatch) end
    for from = 1, #snap.pending, size do
      local grants = {}
      for i = from, math.min(from + size - 1, #snap.pending) do grants[#grants + 1] = snap.pending[i] end
      seq = seq + 1
      push(snap.bootId, seq, grants)
    end
  end
  if restored > 0 then b.version = b.version + 1 end
  return restored
end

return GrantBatcher
