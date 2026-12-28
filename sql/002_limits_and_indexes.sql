-- 메소 상한. src/modules/wallet.ts 의 MAX_MESO 와 같은 값이며, Node.js 숫자가 정확한 범위(2^53) 안에 머물게 한다.
ALTER TABLE characters DROP CONSTRAINT IF EXISTS characters_meso_check;
ALTER TABLE characters ADD CONSTRAINT characters_meso_check CHECK (meso BETWEEN 0 AND 9000000000000000);
ALTER TABLE mails DROP CONSTRAINT IF EXISTS mails_meso_check;
ALTER TABLE mails ADD CONSTRAINT mails_meso_check CHECK (meso BETWEEN 0 AND 9000000000000000);

-- 판매자별 열린 매물 수를 셀 때(등록 개수 제한) 쓴다.
CREATE INDEX IF NOT EXISTS market_seller_open_idx
  ON market_listings (seller_id) WHERE status = 'open';
-- 아이템 이동 경로 추적: 어떤 캐릭터가 그 아이템을 누구에게 팔았는지 찾는다.
CREATE INDEX IF NOT EXISTS market_seller_sold_idx
  ON market_listings (seller_id, item_code, closed_at) WHERE status = 'sold';
