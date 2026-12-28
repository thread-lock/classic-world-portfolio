-- 클래식 월드 백엔드 스키마
-- 원칙: 재화와 아이템 수량은 음수가 될 수 없다는 것을 애플리케이션이 아니라 DB 제약으로 보장한다.

CREATE TABLE IF NOT EXISTS accounts (
  id          BIGSERIAL PRIMARY KEY,
  region      TEXT        NOT NULL,           -- 'kr', 'tw' ...
  external_id TEXT        NOT NULL,           -- 플랫폼(월드)에서 넘어오는 유저 식별자
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (region, external_id)
);

CREATE TABLE IF NOT EXISTS characters (
  id         BIGSERIAL PRIMARY KEY,
  account_id BIGINT      NOT NULL REFERENCES accounts(id),
  region     TEXT        NOT NULL,
  name       TEXT        NOT NULL,
  level      INT         NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 200),
  exp        BIGINT      NOT NULL DEFAULT 0 CHECK (exp >= 0),
  meso       BIGINT      NOT NULL DEFAULT 0 CHECK (meso >= 0),
  restricted BOOLEAN     NOT NULL DEFAULT false,  -- 비정상 플레이 의심: 거래소 이용 차단
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (region, name)
);

-- 겹쳐지는(스택형) 아이템만 다룬다. 장비처럼 개체마다 옵션이 다른 아이템은 범위 밖.
CREATE TABLE IF NOT EXISTS inventory_items (
  character_id BIGINT NOT NULL REFERENCES characters(id),
  item_code    INT    NOT NULL,
  quantity     INT    NOT NULL CHECK (quantity >= 0),
  PRIMARY KEY (character_id, item_code)
);

-- 재화/아이템이 변한 모든 기록. 잔액은 characters/inventory_items 에 있고, 원장은 추적과 대사용.
CREATE TABLE IF NOT EXISTS ledger (
  id           BIGSERIAL PRIMARY KEY,
  character_id BIGINT      NOT NULL REFERENCES characters(id),
  delta_meso   BIGINT      NOT NULL DEFAULT 0,
  item_code    INT,
  delta_qty    INT         NOT NULL DEFAULT 0,
  reason       TEXT        NOT NULL,          -- 'grant', 'market_buy', 'market_sell', 'market_escrow', 'mail_claim' ...
  ref_id       BIGINT,                        -- 거래소 등록 번호, 우편 번호 등
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_character_idx ON ledger (character_id, id);

-- 같은 요청이 두 번 와도 한 번만 처리하기 위한 키. 처리 결과를 같이 저장해 재전송에 같은 응답을 준다.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key        TEXT        PRIMARY KEY,
  scope      TEXT        NOT NULL,
  response   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS market_listings (
  id         BIGSERIAL PRIMARY KEY,
  region     TEXT        NOT NULL,
  seller_id  BIGINT      NOT NULL REFERENCES characters(id),
  item_code  INT         NOT NULL,
  quantity   INT         NOT NULL CHECK (quantity > 0),
  unit_price BIGINT      NOT NULL CHECK (unit_price > 0),
  status     TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sold', 'cancelled')),
  buyer_id   BIGINT      REFERENCES characters(id),
  fee        BIGINT      NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at  TIMESTAMPTZ
);
-- 열려 있는 매물만 가격순으로 찾는다. 부분 인덱스라 팔린 매물이 쌓여도 커지지 않는다.
CREATE INDEX IF NOT EXISTS market_open_idx
  ON market_listings (region, item_code, unit_price, id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS mails (
  id           BIGSERIAL PRIMARY KEY,
  character_id BIGINT      NOT NULL REFERENCES characters(id),
  title        TEXT        NOT NULL,
  meso         BIGINT      NOT NULL DEFAULT 0 CHECK (meso >= 0),
  item_code    INT,
  quantity     INT         NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  status       TEXT        NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'claimed')),
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mails_character_idx ON mails (character_id, status, id);

-- 월드 서버 인스턴스의 시작 기록. id 가 묶음 번호에 들어가는 시작값이다.
CREATE TABLE IF NOT EXISTS instance_boots (
  id          BIGSERIAL   PRIMARY KEY,
  instance_id TEXT        NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
