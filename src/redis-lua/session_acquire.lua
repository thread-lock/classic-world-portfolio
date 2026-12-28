-- 로그인 처리. 같은 계정이 이미 접속 중이면 기존 접속을 끊고 새 접속을 등록한다(중복 로그인 방지).
-- "기존 세션 확인 → 채널 인원에서 제거 → 새 세션 등록"이 한 번에 실행되어, 동시에 두 곳에서 로그인해도 세션은 하나만 남는다.
-- KEYS[1] 세션 키 (계정당 하나), KEYS[2] 채널 접두어 (뒤에 채널 번호를 붙여 사용)
-- ARGV[1] 계정, ARGV[2] 새 토큰, ARGV[3] 채널, ARGV[4] 세션 유지 시간(초), ARGV[5] 현재 시각(ms)
-- ARGV[6] 1 = 기존 접속을 밀어낸다, 0 = 기존 접속이 있으면 아무것도 바꾸지 않는다
-- 반환: 기존 접속이 없었으면 nil, 밀어냈으면 { 'kicked', 그 채널 }, 밀어내지 않고 물러났으면 { 'busy', 그 채널 }
local old = redis.call('HMGET', KEYS[1], 'token', 'channel')
local kicked = nil
if old[1] and ARGV[6] == '0' then
  return { 'busy', old[2] }
end
if old[1] then
  redis.call('ZREM', KEYS[2] .. old[2], ARGV[1])
  kicked = { 'kicked', old[2] }
end
redis.call('HSET', KEYS[1], 'token', ARGV[2], 'channel', ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
-- 채널 인원은 "마지막 생존 신호 시각"을 점수로 한 정렬 집합으로 센다. 신호가 끊긴 접속은 조회할 때 걸러진다.
redis.call('ZADD', KEYS[2] .. ARGV[3], tonumber(ARGV[5]), ARGV[1])
return kicked
