-- 로그아웃 처리. 토큰이 현재 세션과 같을 때만 지운다.
-- 중복 로그인으로 밀려난 옛 접속이 뒤늦게 로그아웃을 보내도 새 접속의 세션은 지워지지 않는다.
-- 끝난 토큰은 잠시 기록해 둔다. 로그아웃보다 늦게 처리된 생존 신호가 이 세션을 되살리지 않게 하기 위해서다.
-- KEYS[1] 세션 키, KEYS[2] 채널 접두어, ARGV[1] 계정, ARGV[2] 토큰, ARGV[3] 끝난 토큰을 기억할 시간(초)
redis.call('SET', KEYS[1] .. ':closed:' .. ARGV[2], 1, 'EX', tonumber(ARGV[3]))
local cur = redis.call('HMGET', KEYS[1], 'token', 'channel')
if cur[1] ~= ARGV[2] then
  return 0
end
redis.call('ZREM', KEYS[2] .. cur[2], ARGV[1])
redis.call('DEL', KEYS[1])
return 1
