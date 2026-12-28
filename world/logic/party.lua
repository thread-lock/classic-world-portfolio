-- 파티. 같은 채널 안에서만 맺고, 월드 서버의 메모리에만 둔다. 채널을 옮기거나 나가면 파티에서 빠진다.
local Party = {}

Party.MAX_MEMBERS = 6
local INVITE_SECONDS = 30

function Party.new()
  return { nextId = 0, parties = {}, partyOf = {}, invites = {} }
end

--- 이 유저가 속한 파티 { id, leader, members = { userId ... } }. 없으면 nil.
function Party.of(p, userId)
  local id = p.partyOf[userId]
  if id == nil then return nil end
  return p.parties[id]
end

--- 초대한다. 파티가 없으면 초대가 받아들여질 때 만든다. 반환: nil(됐음) 또는 안 되는 이유.
function Party.invite(p, fromId, toId, now)
  if fromId == toId then return 'PARTY_SELF' end
  if p.partyOf[toId] ~= nil then return 'PARTY_ALREADY' end
  local party = Party.of(p, fromId)
  if party ~= nil then
    if party.leader ~= fromId then return 'PARTY_NOT_LEADER' end
    if #party.members >= Party.MAX_MEMBERS then return 'PARTY_FULL' end
  end
  p.invites[toId] = { fromId = fromId, untilTime = now + INVITE_SECONDS }
  return nil
end

--- 받은 초대를 받아들인다. 초대한 뒤 상황이 바뀌었을 수 있으므로 조건을 다시 본다.
function Party.accept(p, userId, now)
  local invite = p.invites[userId]
  p.invites[userId] = nil
  if invite == nil or now >= invite.untilTime then return 'PARTY_NO_INVITE' end
  if p.partyOf[userId] ~= nil then return 'PARTY_ALREADY' end
  local party = Party.of(p, invite.fromId)
  if party == nil then
    p.nextId = p.nextId + 1
    party = { id = p.nextId, leader = invite.fromId, members = { invite.fromId } }
    p.parties[party.id] = party
    p.partyOf[invite.fromId] = party.id
  end
  if party.leader ~= invite.fromId then return 'PARTY_NO_INVITE' end
  if #party.members >= Party.MAX_MEMBERS then return 'PARTY_FULL' end
  party.members[#party.members + 1] = userId
  p.partyOf[userId] = party.id
  return nil
end

--- 파티에서 나간다(접속 종료 포함). 한 명만 남으면 파티가 없어지고, 파티장이 나가면 다음 사람이 이어받는다.
-- 반환: 바뀐 소식을 알려야 할 나머지 사람들
function Party.leave(p, userId)
  p.invites[userId] = nil
  -- 나간 사람이 보낸 초대도 없앤다. 남겨 두면 없는 사람과 파티가 맺어진다.
  for toId, invite in pairs(p.invites) do
    if invite.fromId == userId then invite.untilTime = 0 end
  end
  local party = Party.of(p, userId)
  if party == nil then return {} end
  p.partyOf[userId] = nil
  local rest = {}
  for _, id in ipairs(party.members) do
    if id ~= userId then rest[#rest + 1] = id end
  end
  if #rest <= 1 then
    if rest[1] ~= nil then p.partyOf[rest[1]] = nil end
    p.parties[party.id] = nil
    return rest
  end
  party.members = rest
  if party.leader == userId then party.leader = rest[1] end
  return rest
end

--- 같은 파티원의 모음 { [userId] = true }. 자기 자신은 뺀다.
function Party.friends(p, userId)
  local set = {}
  local party = Party.of(p, userId)
  if party == nil then return set end
  for _, id in ipairs(party.members) do
    if id ~= userId then set[id] = true end
  end
  return set
end

return Party
