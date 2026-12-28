-- 내가 잡은 문지기일 때만 푼다. 시간이 지나 다른 요청이 새로 잡은 것을 실수로 푸는 일을 막는다.
-- KEYS[1] 문지기 키, ARGV[1] 소유자 식별값
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
