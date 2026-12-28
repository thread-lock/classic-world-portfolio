-- 바닥에 떨어진 메소와 아이템. 누가 언제 주울 수 있는지 정한다.
--
-- - 처음 15초는 잡은 사람(과 그 파티)만 줍는다. 그 뒤로는 누구나 줍는다.
-- - 2분이 지나면 사라진다.
-- - 주우면 목록에서 바로 빼므로, 두 사람이 같은 순간에 눌러도 한 사람만 얻는다.
local GroundItems = {}

local OWNER_SECONDS = 15
local LIFE_SECONDS = 120
local REACH_X = 0.6
local REACH_Y = 0.8

function GroundItems.new()
  return { items = {}, nextId = 0 }
end

--- item: { map, x, y, meso } 또는 { map, x, y, code, quantity }. ownerId 가 nil 이면 처음부터 누구나 줍는다.
function GroundItems.add(g, item, ownerId, now)
  g.nextId = g.nextId + 1
  item.id = g.nextId
  item.ownerId = ownerId
  item.freeAt = now + OWNER_SECONDS
  item.goneAt = now + LIFE_SECONDS
  g.items[#g.items + 1] = item
  return item
end

--- 이 자리에서 주울 수 있는 가장 가까운 것을 목록에서 빼서 돌려준다. 없으면 nil.
-- who: { userId, map, x, y, friends = { [userId] = true }, noEquip }
-- noEquip 이 true 면 장비(번호가 1로 시작하는 7자리)는 건너뛰고, 건너뛴 것이 있으면 who.skipped 를 true 로 해 준다.
function GroundItems.pick(g, who, now)
  local best, bestDist = nil, nil
  for index, item in ipairs(g.items) do
    local dx, dy = math.abs(item.x - who.x), math.abs(item.y - who.y)
    local mine = item.ownerId == nil or item.ownerId == who.userId or now >= item.freeAt
      or (who.friends ~= nil and who.friends[item.ownerId] == true)
    if item.map == who.map and mine and now < item.goneAt and dx <= REACH_X and dy <= REACH_Y then
      if who.noEquip == true and item.code ~= nil and math.floor(item.code / 1000000) == 1 then
        who.skipped = true
      elseif bestDist == nil or dx < bestDist then
        best, bestDist = index, dx
      end
    end
  end
  if best == nil then return nil end
  return table.remove(g.items, best)
end

--- 시간이 다 된 것을 빼서 돌려준다.
function GroundItems.expire(g, now)
  local kept, gone = {}, {}
  for _, item in ipairs(g.items) do
    if now >= item.goneAt then gone[#gone + 1] = item else kept[#kept + 1] = item end
  end
  if #gone > 0 then g.items = kept end
  return gone
end

return GroundItems
