-- 최저가를 캐시에 넣는다. 단, DB 를 읽는 사이에 매물이 바뀌었으면 넣지 않는다.
-- 매물이 바뀔 때마다 번호(KEYS[2])가 커진다. 읽기 전에 본 번호와 지금 번호가 다르면 읽은 값은 이미 옛 값이다.
-- KEYS[1] 최저가 키, KEYS[2] 번호 키
-- ARGV[1] DB 를 읽기 전에 본 번호, ARGV[2] 넣을 값, ARGV[3] 유지 시간(초)
-- 반환: 1 = 넣음, 0 = 그 사이 바뀌어 넣지 않음
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
