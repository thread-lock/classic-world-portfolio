-- 경험치와 레벨업, 파티 경험치 분배.
local Exp = {}

Exp.MAX_LEVEL = 200

--- 해당 레벨에서 다음 레벨까지 필요한 경험치.
function Exp.required(level)
  return math.floor(15 * level ^ 2.2) + 10
end

--- 경험치를 더하고 레벨업을 처리한다. 한 번에 여러 레벨이 오를 수 있다.
-- char: { level, exp }  (직접 수정됨)
-- 반환: 오른 레벨 수
function Exp.add(char, amount)
  local gained = 0
  if char.level >= Exp.MAX_LEVEL then
    char.exp = 0
    return 0
  end
  char.exp = char.exp + amount
  while char.level < Exp.MAX_LEVEL and char.exp >= Exp.required(char.level) do
    char.exp = char.exp - Exp.required(char.level)
    char.level = char.level + 1
    gained = gained + 1
  end
  if char.level >= Exp.MAX_LEVEL then char.exp = 0 end
  return gained
end

--- 파티 경험치 분배.
-- 인원이 늘 때마다 총량에 5% 보너스를 주고, 레벨 비율대로 나눈다.
-- 몬스터보다 레벨이 너무 낮은 파티원(쩔 받는 캐릭터)은 받지 못한다.
-- members: { { id, level } ... } (같은 맵에 있는 파티원만)
-- 반환:    { [id] = 경험치 }
function Exp.partyShare(members, totalExp, monsterLevel, maxLevelGap)
  maxLevelGap = maxLevelGap or 20
  local eligible, sumLevel = {}, 0
  for _, mem in ipairs(members) do
    if mem.level >= monsterLevel - maxLevelGap then
      eligible[#eligible + 1] = mem
      sumLevel = sumLevel + mem.level
    end
  end
  local shares = {}
  if #eligible == 0 then return shares end
  local pool = totalExp * (1 + 0.05 * (#eligible - 1))
  for _, mem in ipairs(eligible) do
    local share = math.floor(pool * mem.level / sumLevel)
    if share < 1 then share = 1 end
    shares[mem.id] = share
  end
  return shares
end

return Exp
