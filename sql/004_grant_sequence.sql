-- 사냥 보상 묶음의 중복 확인. 묶음마다 멱등 키를 한 줄씩 남기지 않고, 월드 서버의 시작 기록에 마지막 순번 하나만 기억한다.
-- 월드 서버는 앞 묶음의 답을 받기 전에 다음 묶음을 보내지 않으므로 순번은 항상 커진다.
ALTER TABLE instance_boots ADD COLUMN IF NOT EXISTS last_seq BIGINT NOT NULL DEFAULT 0;
-- 마지막 묶음의 내용 해시와 결과. 답을 못 받아 다시 보낸 묶음에 처음과 같은 답을 준다.
ALTER TABLE instance_boots ADD COLUMN IF NOT EXISTS last_hash TEXT;
ALTER TABLE instance_boots ADD COLUMN IF NOT EXISTS last_response JSONB;
