-- MSW DataStorage 쓰기 한도 지키기.
--
-- DataStorage 는 횟수가 아니라 크레딧으로 센다(공식 문서 "DataStorage 사용량 제한 활용하기").
--   쓰기 크레딧: 1분마다 100 + 접속자 수 × 10 이 주어지고, 값 4,000바이트마다 1크레딧을 쓴다.
--   넘으면 그 호출이 실패한다(오류 코드 1000005).
-- 그래서 기록이 커지면 같은 간격으로 써도 크레딧을 더 많이 쓴다. 최근 1분간 쓴 크레딧을 세어 정해 둔 몫을 넘지 않게 한다.
-- 몫을 접속자 수와 무관한 값으로 두는 이유: 크레딧이 인스턴스마다 따로인지 월드 전체가 나눠 쓰는지 문서에 없다.
local StorageBudget = {}

StorageBudget.BYTES_PER_CREDIT = 4000

--- perMinute: 최근 1분간 쓸 수 있는 크레딧.
function StorageBudget.new(perMinute)
  return { perMinute = perMinute, spent = {}, blockedUntil = 0 }
end

--- 이 크기의 값을 한 번 쓰는 데 드는 크레딧. 빈 값도 1크레딧이다.
function StorageBudget.cost(bytes)
  return math.max(1, math.ceil(bytes / StorageBudget.BYTES_PER_CREDIT))
end

local function used(s, now)
  local kept, sum = {}, 0
  for _, e in ipairs(s.spent) do
    if now - e.at < 60 then
      kept[#kept + 1] = e
      sum = sum + e.credits
    end
  end
  s.spent = kept
  return sum
end

--- 지금 이만큼 써도 되는가. 한 번의 쓰기가 1분 몫보다 크면, 최근 1분간 아무것도 쓰지 않았을 때만 허용한다.
function StorageBudget.allows(s, now, credits)
  if now < s.blockedUntil then return false end
  local sum = used(s, now)
  return sum == 0 or sum + credits <= s.perMinute
end

function StorageBudget.note(s, now, credits)
  s.spent[#s.spent + 1] = { at = now, credits = credits }
end

--- 한도 초과로 거절당했다. 이 시간 동안은 쓰지 않는다.
function StorageBudget.backoff(s, now, seconds)
  s.blockedUntil = now + seconds
end

return StorageBudget
