-- 거래소의 시세 화면과 거래 완료 화면. 팔린 매물은 계속 쌓이므로, 최근 몇 건만 읽어도 되도록 닫힌 시각 순서의 인덱스를 둔다.
CREATE INDEX IF NOT EXISTS market_item_sold_idx
  ON market_listings (region, item_code, closed_at DESC) WHERE status = 'sold';
CREATE INDEX IF NOT EXISTS market_seller_done_idx
  ON market_listings (seller_id, closed_at DESC) WHERE status = 'sold';
CREATE INDEX IF NOT EXISTS market_buyer_done_idx
  ON market_listings (buyer_id, closed_at DESC) WHERE status = 'sold';
