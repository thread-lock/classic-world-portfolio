-- 피격 처리기: 반격·반사처럼 "맞으면 다시 때리는" 효과를 안전하게 처리한다.
--
-- 배경: 피격 함수 안에서 반격을 바로 실행하면, 반격을 가진 두 캐릭터가 싸울 때
--   A 피격 → A 반격 → B 피격 → B 반격 → A 피격 ...
-- 처럼 함수가 서로를 다시 부른다. 이때 바깥쪽 호출은 스킬 목록을 순회하는 중인데
-- 안쪽 호출이 그 목록에서 항목을 지우면, 순회 위치가 틀어져 잘못된 메모리를 참조할 수 있다.
--
-- 이 처리기는 세 가지 규칙으로 그 문제를 구조적으로 없앤다.
--   1. 피격을 바로 재귀 호출하지 않고 대기열에 넣어 하나씩 처리한다(호출이 깊어지지 않는다).
--   2. 패시브 목록은 복사본을 순회한다(처리 중 원본에서 항목이 지워져도 순회에 영향이 없다).
--   3. 반격으로 생긴 피격은 다시 반격을 일으키지 않는다(무한 반복이 없다). 만일을 위해 처리 건수 상한도 둔다.
local HitResolver = {}

local MAX_EVENTS = 64

local function snapshot(list)
  local copy = {}
  for i, v in ipairs(list) do copy[i] = v end
  return copy
end

local function removeValue(list, value)
  for i, v in ipairs(list) do
    if v == value then
      table.remove(list, i)
      return
    end
  end
end

--- 피격 하나를 시작으로 연쇄 효과까지 모두 처리한다.
-- first:     { attackerId, targetId, amount }
-- getEntity: id 를 받아 { id, hp, passives = { {type=..., ...} } } 를 돌려주는 함수
-- 반환:      실제로 적용된 피격 기록의 목록 { {attackerId, targetId, amount, counter, killed} ... }
function HitResolver.resolve(first, getEntity)
  local queue = { first }
  local head = 1
  local log = {}

  while head <= #queue and #log < MAX_EVENTS do
    local ev = queue[head]
    head = head + 1

    local target = getEntity(ev.targetId)
    if target ~= nil and target.hp > 0 and ev.amount > 0 then
      local amount = ev.amount

      -- 피격 전 패시브: 1회용 보호막은 피해를 막고 스스로 목록에서 사라진다.
      for _, passive in ipairs(snapshot(target.passives)) do
        if passive.type == 'shield_once' and amount > 0 then
          amount = 0
          removeValue(target.passives, passive)
        end
      end

      local dealt = math.min(amount, target.hp)
      target.hp = target.hp - dealt
      log[#log + 1] = {
        attackerId = ev.attackerId, targetId = ev.targetId, amount = dealt,
        counter = ev.counter == true, killed = target.hp == 0,
      }

      -- 피격 후 패시브: 반격. 살아 있고, 실제로 피해를 입었고, 이번 피격이 반격이 아닐 때만.
      if dealt > 0 and target.hp > 0 and not ev.counter then
        for _, passive in ipairs(snapshot(target.passives)) do
          if passive.type == 'counter' then
            queue[#queue + 1] = {
              attackerId = target.id, targetId = ev.attackerId,
              amount = math.floor(dealt * passive.ratio), counter = true,
            }
            if passive.charges ~= nil then
              passive.charges = passive.charges - 1
              if passive.charges <= 0 then removeValue(target.passives, passive) end
            end
          end
        end
      end
    end
  end

  return log
end

return HitResolver
