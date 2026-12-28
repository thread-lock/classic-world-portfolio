-- 플레이어의 능력치. 레벨, 직업, 입은 장비, 스킬에서 계산한다. 저장하지 않으므로 장비나 레벨이 바뀌면 다시 계산하면 된다.
local PlayerStats = {}

PlayerStats.WARRIOR = 100
PlayerStats.WARRIOR_LEVEL = 10

--- p: { level, job, weaponAttack, equipDefense, hpPercent, buffDefense } (없는 값은 0)
function PlayerStats.derive(p)
  local level = p.level
  local maxHp = 50 + 14 * (level - 1)
  if p.job == PlayerStats.WARRIOR then
    maxHp = maxHp + 200 + 10 * math.max(level - PlayerStats.WARRIOR_LEVEL, 0)
  end
  maxHp = math.floor(maxHp * (100 + (p.hpPercent or 0)) / 100)
  return {
    maxHp = maxHp,
    maxMp = 30 + 8 * (level - 1),
    attack = math.floor(8 + level * 1.5 + (p.weaponAttack or 0) * (1 + level * 0.04)),
    defense = 2 + level + (p.equipDefense or 0) + (p.buffDefense or 0),
    accuracy = 10 + level,
    avoid = math.floor(level / 5),
    mastery = 0.5,
    critRate = 0.05,
  }
end

--- 스킬 값 { 기본값, 레벨마다 늘어나는 양 } 에서 이 레벨의 값을 구한다. 값이 없으면 0.
function PlayerStats.skillValue(pair, level)
  if pair == nil then return 0 end
  return math.floor(pair[1] + pair[2] * level)
end

--- 남은 스킬 포인트. 전직할 때 1, 그 뒤 레벨마다 3. 백엔드(character.ts 의 totalSp)와 같은 식이고, 실제 검사는 백엔드가 한다.
function PlayerStats.skillPoints(job, level, skills)
  if job ~= PlayerStats.WARRIOR then return 0 end
  local left = 1 + 3 * math.max(level - PlayerStats.WARRIOR_LEVEL, 0)
  for _, skill in ipairs(skills) do left = left - skill.level end
  return math.max(left, 0)
end

return PlayerStats
