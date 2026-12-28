-- 채널 접속자 명부.
--
-- 유저가 들어오면 백엔드에 로그인하고, 받은 세션과 캐릭터를 여기에 적어 둔다.
-- 백엔드 응답을 기다리는 동안에도 월드는 계속 돌아간다. 그 사이 유저가 나가거나 다시 들어올 수 있으므로,
-- 늦게 온 응답이 새 접속에 잘못 적용되지 않게 하는 것이 이 모듈의 일이다.
--
-- - 로그인을 시도할 때마다 새 번호표(ticket)를 준다. 응답이 왔을 때 번호표가 바뀌어 있으면 버린다.
-- - 생존 신호의 응답은 "보낼 때의 토큰"과 "지금 토큰"이 같을 때만 적용한다.
-- - 로그인은 1초에 한 명씩, 실패하면 5초 뒤에 다시 한다(MSW 외부 요청 한도: 인스턴스당 분당 120회).
-- - 다른 채널이 아직 이 유저의 값을 저장하는 중이면 2초 간격으로 기다리고, 세 번 기다려도 끝나지 않으면 밀어낸다.
-- - 나간 유저의 로그아웃은 그 유저의 보상이 저장된 뒤에만 내보낸다. 순서가 반대면 다음 채널이 옛 값으로 시작한다.
--   그래도 잃는 것은 없다. 경험치는 늘어난 양으로 저장되므로(grant_batcher.lua) 늦게 도착해도 더해진다.
local PlayerRegistry = {}

local JOIN_INTERVAL = 1
local JOIN_RETRY = 5
local BUSY_RETRY = 2
local MAX_BUSY = 3
local REFUSED_RETRY = 60

function PlayerRegistry.new()
  return { players = {}, leaving = {}, order = {}, ticket = 0, nextJoinAt = 0 }
end

--- 유저가 채널에 들어옴. 로그인 대기열에 넣는다.
function PlayerRegistry.enter(r, userId)
  r.players[userId] = { state = 'joining', ticket = 0, tryAt = 0, busy = 0 }
  r.order[#r.order + 1] = userId
end

--- 지금 로그인을 시도할 유저 한 명을 { userId, ticket, takeover } 로 돌려준다. 없으면 nil.
-- takeover 가 false 면 다른 채널의 접속을 밀어내지 말고 비었을 때만 로그인해야 한다.
function PlayerRegistry.nextJoin(r, now)
  if now < r.nextJoinAt then return nil end
  local waiting, picked = {}, nil
  for _, userId in ipairs(r.order) do
    local p = r.players[userId]
    if p ~= nil and p.state == 'joining' then
      waiting[#waiting + 1] = userId
      if picked == nil and now >= p.tryAt then picked = userId end
    end
  end
  r.order = waiting -- 들어왔거나 나간 유저는 대기열에서 뺀다
  if picked == nil then return nil end
  r.ticket = r.ticket + 1
  r.nextJoinAt = now + JOIN_INTERVAL
  r.players[picked].ticket = r.ticket
  r.players[picked].tryAt = now + JOIN_RETRY
  return { userId = picked, ticket = r.ticket, takeover = r.players[picked].busy >= MAX_BUSY }
end

--- 다른 채널이 아직 정리 중이라는 응답을 받음. 잠시 뒤 다시 시도한다.
function PlayerRegistry.waitForOther(r, userId, ticket, now)
  local p = r.players[userId]
  if p == nil or p.state ~= 'joining' or p.ticket ~= ticket then return end
  p.busy = p.busy + 1
  p.tryAt = now + BUSY_RETRY
end

--- 로그인은 됐지만 쓸 캐릭터가 없음(이름이 이미 쓰이고 있음). 곧바로 다시 해도 같으므로 한참 뒤에 다시 시도한다.
function PlayerRegistry.refused(r, userId, ticket, now)
  local p = r.players[userId]
  if p == nil or p.state ~= 'joining' or p.ticket ~= ticket then return end
  p.tryAt = now + REFUSED_RETRY
end

--- 로그인 성공 응답을 적용한다. info: { accountId, token, character = { id, level, exp, ... } }
-- 캐릭터의 나머지(장비, 스킬, 가방)는 state 에 받은 그대로 둔다.
-- 기다리는 동안 유저가 나갔거나 다시 들어왔으면 false. 이때 호출한 쪽은 받은 세션을 abandon 으로 넘겨야 한다.
function PlayerRegistry.joined(r, userId, ticket, info)
  local p = r.players[userId]
  if p == nil or p.state ~= 'joining' or p.ticket ~= ticket then return false end
  p.state = 'online'
  p.accountId = info.accountId
  p.token = info.token
  p.character = { id = info.character.id, level = info.character.level, exp = info.character.exp, state = info.character }
  -- 이 캐릭터의 옛 세션은 이미 끝난 것이므로 저장을 기다리지 않고 정리해도 된다.
  for _, s in ipairs(r.leaving) do
    if s.characterId == p.character.id then s.characterId = nil end
  end
  return true
end

--- 유저가 나감. 로그인된 상태였으면 로그아웃할 세션을 적어 둔다.
function PlayerRegistry.leave(r, userId)
  local p = r.players[userId]
  if p == nil then return end
  r.players[userId] = nil
  if p.state ~= 'online' then return end
  r.leaving[#r.leaving + 1] = { accountId = p.accountId, token = p.token, characterId = p.character.id }
end

--- 받았지만 쓸 곳이 없어진 세션을 로그아웃 대상에 넣는다.
function PlayerRegistry.abandon(r, accountId, token)
  r.leaving[#r.leaving + 1] = { accountId = accountId, token = token }
end

--- 로그아웃을 기다리는 세션이 있는가.
function PlayerRegistry.hasLeaving(r)
  return #r.leaving > 0
end

--- 지금 로그아웃해도 되는 세션을 최대 max 건 꺼낸다. 보상이 아직 저장되지 않은 캐릭터의 세션은 남겨 둔다.
-- unsaved: 저장이 확인되지 않은 캐릭터의 모음 { [characterId] = true } (GrantBatcher.unsentCharacters)
function PlayerRegistry.takeLogouts(r, max, unsaved)
  local ready, rest = {}, {}
  for _, s in ipairs(r.leaving) do
    local waiting = s.characterId ~= nil and unsaved[s.characterId] == true
    if not waiting and #ready < max then
      ready[#ready + 1] = { accountId = s.accountId, token = s.token }
    else
      rest[#rest + 1] = s
    end
  end
  r.leaving = rest
  return ready
end

--- 유저의 캐릭터 { id, level, exp }. 로그인이 끝나지 않았으면 nil.
function PlayerRegistry.characterOf(r, userId)
  local p = r.players[userId]
  if p == nil or p.state ~= 'online' then return nil end
  return p.character
end

--- 생존 신호에 담을 접속자 목록.
function PlayerRegistry.sessions(r)
  local list = {}
  for userId, p in pairs(r.players) do
    if p.state == 'online' then
      list[#list + 1] = { userId = userId, accountId = p.accountId, token = p.token }
    end
  end
  return list
end

--- 생존 신호 응답을 적용하고, 내보낼 유저의 목록을 돌려준다.
-- sent: 신호를 보낼 때의 sessions() 결과, expired: 백엔드가 밀려났다고 답한 계정 목록
function PlayerRegistry.applyExpired(r, sent, expired)
  local gone = {}
  for _, accountId in ipairs(expired) do gone[accountId] = true end
  local kick = {}
  for _, s in ipairs(sent) do
    local p = r.players[s.userId]
    if gone[s.accountId] and p ~= nil and p.state == 'online' and p.token == s.token then
      r.players[s.userId] = nil
      kick[#kick + 1] = s.userId
    end
  end
  return kick
end

--- 백엔드가 알려 준 레벨과 경험치로 맞추고 그 캐릭터를 돌려준다. 접속 중이 아니면 nil.
-- 아직 저장이 확인되지 않은 경험치는 호출한 쪽이 이어서 더한다.
function PlayerRegistry.sync(r, saved)
  for _, p in pairs(r.players) do
    if p.state == 'online' and p.character.id == saved.characterId then
      p.character.level = saved.level
      p.character.exp = saved.exp
      return p.character
    end
  end
  return nil
end

return PlayerRegistry
