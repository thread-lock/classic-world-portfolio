-- 월드 보스 데미지. 순위에 따라 보상이 나가는 데이터라 Redis 가 아니라 여기에 저장한다.
-- (처음에는 Redis 정렬 집합에만 쌓아서, Redis 가 재시작하면 전투 기록이 통째로 사라졌다.)
CREATE TABLE IF NOT EXISTS boss_damage (
  region       TEXT        NOT NULL,
  boss_id      INT         NOT NULL,
  season       TEXT        NOT NULL,
  character_id BIGINT      NOT NULL REFERENCES characters(id),
  -- 상한은 src/modules/boss.ts 의 MAX_TOTAL_DAMAGE 와 같은 값이며, Node.js 숫자가 정확한 범위(2^53) 안에 머물게 한다.
  damage       BIGINT      NOT NULL CHECK (damage BETWEEN 1 AND 9000000000000000),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (region, boss_id, season, character_id)
);
-- 순위 조회(데미지가 큰 순, 같으면 캐릭터 번호가 작은 순)를 참가자 수와 관계없이 앞에서부터 읽기만 하면 되게 한다.
CREATE INDEX IF NOT EXISTS boss_damage_rank_idx ON boss_damage (region, boss_id, season, damage DESC, character_id);

-- 보낸 쪽(채널-시작값)마다 마지막으로 반영한 순번. 데미지와 같은 트랜잭션에서 바뀐다.
CREATE TABLE IF NOT EXISTS boss_damage_sources (
  region   TEXT   NOT NULL,
  boss_id  INT    NOT NULL,
  season   TEXT   NOT NULL,
  source   TEXT   NOT NULL,
  last_seq BIGINT NOT NULL,
  PRIMARY KEY (region, boss_id, season, source)
);
