-- 보스 전투의 마감 기록. 한 보스 · 시즌은 한 번만 마감되고, 마감된 뒤에 온 데미지 보고는 받지 않는다.
-- 데미지 행을 지운 뒤에도 이 행은 남겨서, 늦게 온 보고가 지난 시즌을 다시 만들지 못하게 한다.
CREATE TABLE IF NOT EXISTS boss_settlements (
  region       TEXT        NOT NULL,
  boss_id      INT         NOT NULL,
  season       TEXT        NOT NULL,
  participants INT         NOT NULL DEFAULT 0,
  rewarded     INT         NOT NULL DEFAULT 0,   -- 보상 우편을 받은 캐릭터 수
  settled_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (region, boss_id, season)
);
