-- 데미지 계산. 난수 함수(rng)를 밖에서 받기 때문에 같은 입력이면 항상 같은 결과가 나오고 테스트할 수 있다.
local Combat = {}

local function clamp(v, lo, hi)
  if v < lo then return lo end
  if v > hi then return hi end
  return v
end

--- 명중 확률. 명중과 회피가 같으면 100%, 회피가 1 높을 때마다 1%씩 떨어지고 최소 10%.
function Combat.hitChance(accuracy, avoid)
  return clamp(1 - (avoid - accuracy) / 100, 0.1, 1)
end

--- 한 번의 공격(스킬) 결과를 계산한다.
-- attacker: { attack, mastery(0~1), accuracy, critRate(0~1) }
-- defender: { defense, avoid }
-- skill:    { damagePercent, hitCount }
-- rng:      0 이상 1 미만의 수를 돌려주는 함수
-- 반환:     { hit = bool, lines = { {damage, critical} ... }, total = 합계 }
function Combat.calcDamage(attacker, defender, skill, rng)
  local result = { hit = false, lines = {}, total = 0 }
  if rng() >= Combat.hitChance(attacker.accuracy, defender.avoid) then
    return result
  end
  result.hit = true

  local maxDamage = attacker.attack * skill.damagePercent / 100
  local minDamage = maxDamage * clamp(attacker.mastery, 0.1, 0.9)

  for i = 1, skill.hitCount do
    local damage = minDamage + (maxDamage - minDamage) * rng()
    local critical = rng() < attacker.critRate
    if critical then damage = damage * 1.5 end
    damage = math.floor(damage - defender.defense * 0.5)
    if damage < 1 then damage = 1 end   -- 맞았으면 최소 1
    result.lines[i] = { damage = damage, critical = critical }
    result.total = result.total + damage
  end
  return result
end

return Combat
