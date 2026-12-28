-- 플레이어의 HP, MP, 죽음과 부활, 공격 간격, 강화 효과의 시간.
-- 클라이언트가 보낸 "공격했다"를 그대로 믿지 않고, 월드 서버가 이 값으로 간격과 MP를 확인한다.
local Vitals = {}

local INVINCIBLE_AFTER_HIT = 1.2
local INVINCIBLE_AFTER_REVIVE = 3
local REGEN_INTERVAL = 5

function Vitals.new(maxHp, maxMp)
  return { hp = maxHp, mp = maxMp, maxHp = maxHp, maxMp = maxMp, dead = false, nextActAt = 0, invincibleUntil = 0, regenIn = 5, buffs = {} }
end

--- 최대치를 바꾼다. 줄어들면 지금 값도 맞춰 줄인다. full 이면 가득 채운다(레벨업).
function Vitals.setMax(v, maxHp, maxMp, full)
  v.maxHp = maxHp
  v.maxMp = maxMp
  if v.dead then return end
  if full then
    v.hp = maxHp
    v.mp = maxMp
  end
  v.hp = math.min(v.hp, maxHp)
  v.mp = math.min(v.mp, maxMp)
end

--- 지금 맞을 수 있는가. 맞은 직후와 부활한 직후에는 잠깐 맞지 않는다.
function Vitals.canBeHit(v, now)
  return not v.dead and now >= v.invincibleUntil
end

--- 피해를 준다. 실제로 깎인 양을 돌려준다. 0 이하의 피해(빗나감)는 무적 시간을 만들지 않는다.
function Vitals.damage(v, amount, now)
  if amount <= 0 or not Vitals.canBeHit(v, now) then return 0 end
  local dealt = math.min(amount, v.hp)
  v.hp = v.hp - dealt
  v.invincibleUntil = now + INVINCIBLE_AFTER_HIT
  if v.hp <= 0 then
    v.dead = true
    v.buffs = {}
  end
  return dealt
end

--- 회복한다. 죽었거나 이미 가득하면 false(포션을 쓰지 않는다).
function Vitals.heal(v, hp, mp)
  if v.dead then return false end
  local useful = (hp > 0 and v.hp < v.maxHp) or (mp > 0 and v.mp < v.maxMp)
  if not useful then return false end
  v.hp = math.min(v.hp + hp, v.maxHp)
  v.mp = math.min(v.mp + mp, v.maxMp)
  return true
end

function Vitals.revive(v, now)
  v.dead = false
  v.hp = v.maxHp
  v.mp = v.maxMp
  v.invincibleUntil = now + INVINCIBLE_AFTER_REVIVE
end

--- 공격이나 스킬을 쓰려고 한다. 되면 MP를 쓰고 다음에 쓸 수 있는 시각을 정한다.
-- 반환: nil(됐음) 또는 안 되는 이유 'DEAD', 'TOO_FAST', 'NO_MP'
function Vitals.act(v, now, interval, mpCost)
  if v.dead then return 'DEAD' end
  if now < v.nextActAt then return 'TOO_FAST' end
  if v.mp < mpCost then return 'NO_MP' end
  v.mp = v.mp - mpCost
  v.nextActAt = now + interval
  return nil
end

--- 강화 효과를 건다. 같은 스킬을 다시 쓰면 시간만 새로 센다.
function Vitals.addBuff(v, code, value, untilTime)
  v.buffs[tostring(code)] = { value = value, untilTime = untilTime }
end

--- 지금 걸려 있는 효과의 합. 끝난 효과는 지운다.
function Vitals.buffTotal(v, now)
  local sum = 0
  local kept = {}
  for code, b in pairs(v.buffs) do
    if now < b.untilTime then
      kept[code] = b
      sum = sum + b.value
    end
  end
  v.buffs = kept
  return sum
end

--- 시간이 지나며 조금씩 회복한다.
function Vitals.regen(v, dt)
  if v.dead then return end
  v.regenIn = v.regenIn - dt
  if v.regenIn > 0 then return end
  v.regenIn = REGEN_INTERVAL
  v.hp = math.min(v.hp + 2 + math.floor(v.maxHp / 50), v.maxHp)
  v.mp = math.min(v.mp + 2 + math.floor(v.maxMp / 50), v.maxMp)
end

return Vitals
