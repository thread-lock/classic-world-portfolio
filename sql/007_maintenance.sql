-- 오래된 멱등 키를 지울 때(src/modules/maintenance.ts) 날짜로 찾는다.
CREATE INDEX IF NOT EXISTS idempotency_keys_created_idx ON idempotency_keys (created_at);
-- 수령했거나 기한이 지난 우편을 지울 때 쓴다.
CREATE INDEX IF NOT EXISTS mails_expires_idx ON mails (expires_at);
