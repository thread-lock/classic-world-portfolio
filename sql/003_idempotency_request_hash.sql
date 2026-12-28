-- 멱등 키에 요청 내용의 해시를 같이 저장한다. 같은 키로 내용이 다른 요청이 오면 남의 결과를 돌려주지 않고 거절한다.
-- 이 열이 생기기 전에 저장된 키는 NULL 이고, 내용 비교 없이 예전처럼 처리한다.
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS request_hash TEXT;
-- 로그인할 때 계정의 캐릭터를 찾는다.
CREATE INDEX IF NOT EXISTS characters_account_idx ON characters (account_id, id);
