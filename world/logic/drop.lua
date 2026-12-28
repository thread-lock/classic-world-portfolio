-- 드롭 판정. 난수 함수를 밖에서 받아 결과를 재현할 수 있게 한다.
local Drop = {}

local function randInt(rng, min, max)
  return min + math.floor(rng() * (max - min + 1))
end

--- dropTable: { meso = { chance, min, max }, items = { { code, chance, min, max } ... } }
-- opts:       { dropRate = 1.0 }  이벤트(핫타임) 등으로 아이템 드롭 확률에 곱해지는 배율
-- 반환:       { meso = n, items = { { code, quantity } ... } }
function Drop.roll(dropTable, rng, opts)
  local rate = (opts and opts.dropRate) or 1.0
  local out = { meso = 0, items = {} }

  local m = dropTable.meso
  if m ~= nil and rng() < m.chance then
    out.meso = randInt(rng, m.min, m.max)
  end

  for _, item in ipairs(dropTable.items or {}) do
    local chance = item.chance * rate
    if chance > 1 then chance = 1 end
    if rng() < chance then
      out.items[#out.items + 1] = { code = item.code, quantity = randInt(rng, item.min or 1, item.max or 1) }
    end
  end
  return out
end

return Drop
