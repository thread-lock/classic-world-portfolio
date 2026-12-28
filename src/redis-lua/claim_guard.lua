-- 우편 수령처럼 "한 번만" 처리해야 하는 작업 앞에 두는 빠른 문지기.
-- 이미 누가 처리 중이면 DB 까지 가지 않고 바로 거절한다. 최종 판정은 PostgreSQL 이 한다.
-- KEYS[1] 문지기 키, ARGV[1] 소유자 식별값, ARGV[2] 보관 시간(초)
-- 반환: 1 = 내가 잡음, 0 = 다른 요청이 이미 잡고 있음
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[2])) then
  return 1
end
return 0
