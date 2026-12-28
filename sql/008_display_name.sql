-- 화면에 보여 줄 이름. 월드 서버가 로그인 때마다 유저의 닉네임을 넘겨 맞춘다.
-- characters.name 은 지역 안에서 겹칠 수 없는 고정 이름(월드 서버는 유저 번호를 넣는다)이라 그대로 두고,
-- 닉네임은 바뀔 수 있고 겹칠 수도 있으므로 따로 둔다.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS display_name TEXT CHECK (char_length(display_name) BETWEEN 1 AND 32);
