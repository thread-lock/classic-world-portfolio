-- 성장: 직업, 스킬, 장비, 퀘스트.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS job INT NOT NULL DEFAULT 0;

-- 장비는 하나하나의 능력치와 남은 강화 횟수가 다르므로, 겹쳐지는 아이템(inventory_items)과 달리 한 개가 한 행이다.
CREATE TABLE IF NOT EXISTS equipment (
  id           BIGSERIAL PRIMARY KEY,
  character_id BIGINT NOT NULL REFERENCES characters(id),
  item_code    INT    NOT NULL CHECK (item_code BETWEEN 1000000 AND 1999999),
  slot         TEXT,                                   -- 입고 있는 자리. NULL 이면 가방에 있다.
  attack       INT    NOT NULL DEFAULT 0 CHECK (attack >= 0),
  defense      INT    NOT NULL DEFAULT 0 CHECK (defense >= 0),
  upgrades     INT    NOT NULL DEFAULT 0 CHECK (upgrades >= 0),   -- 성공한 횟수
  slots_left   INT    NOT NULL DEFAULT 0 CHECK (slots_left >= 0), -- 남은 강화 횟수
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS equipment_character_idx ON equipment (character_id, id);
-- 한 자리에 하나만 입는다. 요청이 겹쳐도 DB 가 막는다.
CREATE UNIQUE INDEX IF NOT EXISTS equipment_worn_idx ON equipment (character_id, slot) WHERE slot IS NOT NULL;

CREATE TABLE IF NOT EXISTS character_skills (
  character_id BIGINT NOT NULL REFERENCES characters(id),
  skill_code   INT    NOT NULL,
  level        INT    NOT NULL CHECK (level >= 1),
  PRIMARY KEY (character_id, skill_code)
);

CREATE TABLE IF NOT EXISTS character_quests (
  character_id BIGINT NOT NULL REFERENCES characters(id),
  quest_id     INT    NOT NULL,
  state        TEXT   NOT NULL CHECK (state IN ('active', 'done')),
  accepted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (character_id, quest_id)
);
