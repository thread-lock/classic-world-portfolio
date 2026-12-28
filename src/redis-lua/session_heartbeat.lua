-- 채널 단위 생존 신호. 한 채널에 접속 중인 계정 전체를 한 번에 확인하고 갱신한다.
--
-- 계정마다 요청을 따로 보내면 MSW 의 외부 요청 한도(인스턴스당 분당 120회)를 생존 신호만으로 넘긴다.
-- 그래서 채널이 자기 접속자 목록을 한 번에 보내고, 응답으로 "다른 곳에서 로그인해 밀려난 계정"을 받는다.
-- 월드 서버는 이 목록의 유저를 내보내면 된다.
--
-- 세션 기록이 아예 없는 계정은 밀려난 것이 아니다. Redis 가 재시작했거나 신호가 오래 끊겼던 것이므로 다시 등록한다.
-- 이것을 밀려난 것으로 보면 Redis 가 한 번 재시작할 때 접속자 전원이 쫓겨난다.
-- 단, 이미 로그아웃한 토큰이면 되살리지 않는다. 로그아웃보다 늦게 처리된 신호이고 그 유저는 이미 나갔다.
-- 두 채널이 같은 계정을 동시에 되살리려 해도 먼저 온 쪽만 등록되고 나중 쪽은 밀려난 것으로 답하므로, 세션은 하나다.
--
-- 확인과 갱신이 한 스크립트 안에 있어서, 그 사이에 로그인이 끼어들어 옛 채널 인원에 다시 잡히는 일이 없다.
--
-- KEYS[1] 채널 접두어, KEYS[2..] 계정별 세션 키 (ARGV 의 계정 순서와 같음)
-- ARGV[1] 세션 유지 시간(초), ARGV[2] 현재 시각(ms), ARGV[3] 보고하는 채널
-- ARGV[4..] 계정, 토큰, 계정, 토큰 ...
-- 반환: 밀려난 계정의 목록
local ttl = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local channel = ARGV[3]
local expired = {}

for i = 4, #ARGV, 2 do
  local account = ARGV[i]
  local token = ARGV[i + 1]
  local sessionKey = KEYS[(i - 4) / 2 + 2]
  local cur = redis.call('HMGET', sessionKey, 'token', 'channel')
  local closed = not cur[1] and redis.call('EXISTS', sessionKey .. ':closed:' .. token) == 1
  if not cur[1] and not closed then
    redis.call('HSET', sessionKey, 'token', token, 'channel', channel)
    cur = { token, channel }
  end
  if cur[1] == token and cur[2] == channel then
    redis.call('EXPIRE', sessionKey, ttl)
    redis.call('ZADD', KEYS[1] .. channel, now, account)
  elseif not closed then
    expired[#expired + 1] = account
  end
end
return expired
