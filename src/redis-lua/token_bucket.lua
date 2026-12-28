-- 토큰 버킷 방식의 요청 제한.
-- 읽기 → 계산 → 쓰기가 한 스크립트 안에서 끝나므로, 같은 캐릭터의 요청이 동시에 와도 토큰이 초과 사용되지 않는다.
-- 시각은 Redis 의 시계를 쓴다. API 서버마다 시계가 조금씩 달라서, 각자의 시각을 쓰면 번갈아 온 요청이 그 차이만큼 토큰을 채운다.
-- KEYS[1] 버킷 키
-- ARGV[1] 최대 토큰 수, ARGV[2] 초당 충전량, ARGV[3] 이번 요청이 쓰는 토큰 수
-- 반환: { 허용 여부(1/0), 남은 토큰(내림) }
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local time = redis.call('TIME') -- { 초, 마이크로초 }
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(capacity, tokens + elapsed * refill)

local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
-- 가득 찰 때까지 걸리는 시간이 지나면 키가 없어져도 결과가 같으므로 그만큼만 보관한다.
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refill * 1000) + 1000)
return { allowed, math.floor(tokens) }
