-- 외부 요청 수 세기.
--
-- MSW 월드 서버의 외부 HTTP 요청은 인스턴스당 분당 120회로 제한되고, 넘으면 30초간 모든 요청이 막힌다.
-- 기능마다 간격을 따로 정해 두면 하나하나는 적어도 합계가 한도를 넘을 수 있다(여럿이 한꺼번에 들어오거나 나갈 때).
-- 그래서 최근 60초 동안 보낸 요청을 한곳에서 모두 세고, 합계가 TOTAL 에 닿으면 아무것도 보내지 않는다.
--
-- 합계만 지키면 한쪽이 몫을 다 쓸 수 있다. 그래서 유저가 누른 요청(거래소, 우편, 상점, 강화, 조회 등)과 뒤에서 도는 요청에 각각 상한을 둔다.
-- - 유저 요청이 아무리 많아도 USER 까지만 나간다. 생존 신호와 보상 저장이 멈추면 세션이 끊기고 잃을 수 있는 보상이 쌓인다.
-- - 한 유저는 USER_EACH 까지만 쓴다. 백엔드도 캐릭터별로 제한하지만, 거기서 거절된 요청도 이 채널의 몫은 이미 쓴 뒤다.
--   여기서 막지 않으면 버튼을 계속 누르는 한 명 때문에 채널의 다른 유저가 거래하지 못한다.
-- - 뒤에서 도는 요청이 아무리 많아도 BACKGROUND 까지만 나간다. 유저 요청이 쓸 몫이 남는다.
-- - 로그인은 줄을 서면 되므로 가장 먼저 멈춘다. 마지막 몫(JOIN_TOTAL 부터 TOTAL 까지)은 저장과 생존 신호의 것이다.
local RequestBudget = {}

RequestBudget.TOTAL = 115       -- 모든 요청의 합. 120 에 조금 못 미치게 잡는다.
RequestBudget.USER = 60         -- 유저가 누른 요청의 상한
RequestBudget.USER_EACH = 20    -- 그중 한 유저가 쓸 수 있는 몫(상점, 강화, 스킬처럼 이어서 누르는 일이 있다)
RequestBudget.BACKGROUND = 100  -- 뒤에서 도는 요청(로그인, 시작, 생존 신호, 보상, 로그아웃)의 상한
RequestBudget.JOIN = 70         -- 뒤에서 도는 요청이 이만큼 쌓이면 로그인은 기다린다
RequestBudget.JOIN_TOTAL = 105  -- 모든 요청이 이만큼 쌓이면 로그인은 기다린다

function RequestBudget.new()
  return { sent = {} }
end

--- 최근 60초 동안 보낸 요청 수 { total, user, background }.
function RequestBudget.used(b, now)
  local kept, user = {}, 0
  for _, r in ipairs(b.sent) do
    if now - r.at <= 60 then
      kept[#kept + 1] = r
      if r.who ~= nil then user = user + 1 end
    end
  end
  b.sent = kept
  return { total = #kept, user = user, background = #kept - user }
end

--- 유저가 누른 요청을 보내도 되는가. who: 누른 유저를 구분하는 값(캐릭터 번호)
function RequestBudget.allowsUser(b, now, who)
  local used = RequestBudget.used(b, now)
  local mine = 0
  for _, r in ipairs(b.sent) do
    if r.who == who then mine = mine + 1 end
  end
  return used.total < RequestBudget.TOTAL and used.user < RequestBudget.USER and mine < RequestBudget.USER_EACH
end

--- 뒤에서 도는 요청을 보내도 되는가.
function RequestBudget.allowsBackground(b, now)
  local used = RequestBudget.used(b, now)
  return used.total < RequestBudget.TOTAL and used.background < RequestBudget.BACKGROUND
end

--- 로그인 요청을 보내도 되는가.
function RequestBudget.allowsJoin(b, now)
  local used = RequestBudget.used(b, now)
  return used.total < RequestBudget.JOIN_TOTAL and used.background < RequestBudget.JOIN
end

--- 요청을 하나 보냈음을 기록한다. who: 유저가 누른 요청이면 그 유저, 뒤에서 도는 요청이면 nil
function RequestBudget.note(b, now, who)
  b.sent[#b.sent + 1] = { at = now, who = who }
end

return RequestBudget
