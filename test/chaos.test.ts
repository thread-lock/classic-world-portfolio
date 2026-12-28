import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LuaFactory } from 'wasmoon';
import { scriptToLua } from './msw-sim.ts';

// 무작위 장애 시험. 실제 월드 스크립트(world/mlua)를 돌리면서 요청 유실, 응답 유실, 지연, 입장·퇴장, 채널 이동을
// 무작위로 섞고, 끝난 뒤 얻은 만큼 정확히 저장되었는지 본다. 시드가 고정이라 매번 같은 결과가 나온다.
// 월드 서버가 죽었다가 같은 이름으로 다시 시작하는 경우도 섞는다(DataStorage 에 적어 둔 기록에서 되살아난다).
//
// 백엔드는 같은 규칙(멱등 묶음, 세션 하나, 늦은 로그아웃)을 Lua 로 짧게 흉내 낸 것이다. 수백 번을 몇 초 안에 돌리기 위해서다.
// 실제 백엔드에 붙이는 확인은 world.test.ts 가 한다.
const lua = await new LuaFactory().createEngine();
await lua.doString(`SCRIPTS={} BASE={}
function log_warning() end function log_error(m) ERR=(ERR or 0)+1 end
function isvalid(e) return e~=nil end function Vector2(x,y) return {x=x,y=y} end
HttpContentType={ApplicationJson=1} KickReason={WorldContent=1}
_DataService={GetCell=function() return 'k' end}
_HttpService={JSONEncode=function(_,t) return t end, JSONDecode=function(_,t) return t end,
 PostAndWait=function(_,url,body) local r=coroutine.yield(url:match('%.com(.*)'),body) if r==nil then error('timeout') end return r end}
_UserService={KickUser=function(_,u) KICK(u) end,GetUserEntityByUserId=function() return nil end}
function COPY(t) if type(t)~='table' then return t end local o={} for k,v in pairs(t) do o[k]=COPY(v) end return o end
STORE={}
_DataStorageService={GetGlobalDataStorage=function() return {
 GetAndWait=function(_,k) return 0,COPY(STORE[k]) end, SetAndWait=function(_,k,v) STORE[k]=COPY(v) return 0 end} end}`);
for (const dir of ['../world/mlua/generated/', '../world/mlua/']) { const base = new URL(dir, import.meta.url);
  for (const f of readdirSync(base).filter((n) => n.endsWith('.mlua'))) { const { name, lua: c } = scriptToLua(readFileSync(new URL(f, base), 'utf8')); await lua.doString(`SCRIPTS.${name}=(function()\n${c}\nend)()\n_G['_${name}']=SCRIPTS.${name}`); } }
// 월드를 여러 개 띄우는데 전역 이름은 하나뿐이다. 이 시험은 저장만 보므로, 화면과 캐릭터 상태를 맡는 GameServer 는 빈 대역으로 둔다.
await lua.doString(`_GameServer=setmetatable({},{__index=function() return function() end end})`);
const SIMULATION = `
local function copy(t) if type(t)~='table' then return t end local o={} for k,v in pairs(t) do o[k]=copy(v) end return o end
local function total(l,e) for i=1,l-1 do e=e+_ExpLogic:required(i) end return e end
local function run(seed, channels, maxDelay, crashRate, journalInterval)
  local s=seed*7919 local function rnd() s=(s*1103515245+12345)%2147483648 return s/2147483648 end
  local clock,calm,tok=0,false,0
  STORE={} local dead,crashes={},0
  local ch={level=1,exp=0} local sess,closed,batches,meso,boot=nil,{},{},0,0
  local api={}
  api['/v1/instances/boot']=function() boot=boot+1 return {bootId=tostring(boot)} end
  api['/v1/sessions/login']=function(b)
    if sess and sess.at+90<clock then sess=nil end
    if sess and b.takeover==false then return {busy=true} end
    tok=tok+1 sess={token='t'..tok,ch=b.channel,at=clock}
    return {accountId=1,token=sess.token,characters={{id=1,level=ch.level,exp=ch.exp}}} end
  api['/v1/sessions/heartbeat']=function(b) local ex={}
    if sess and sess.at+90<clock then sess=nil end
    for _,x in ipairs(b.sessions) do local c=not sess and closed[x.token]
      if not sess and not c then sess={token=x.token,ch=b.channel,at=clock} end
      if sess and sess.token==x.token and sess.ch==b.channel then sess.at=clock elseif not c then ex[#ex+1]=1 end end
    return {expired=ex} end
  api['/v1/sessions/logout/batch']=function(b) for _,x in ipairs(b.sessions) do closed[x.token]=true if sess and sess.token==x.token then sess=nil end end return {released=1} end
  api['/v1/grants/batch']=function(b) local d=batches[b.bootId] or {last=0} batches[b.bootId]=d if b.seq<d.last then return {applied=0,progress={}} end if b.seq>d.last then for _,g in ipairs(b.grants) do meso=meso+g.meso _ExpLogic:add(ch,g.exp) end d.last=b.seq d.res={applied=1,progress={{characterId=1,level=ch.level,exp=ch.exp}}} end return d.res end
  local jobs={}
  local function advance(w,co,...) local ok,path,body=coroutine.resume(co,...) if not ok then error('script error: '..tostring(path)) end
    if coroutine.status(co)=='dead' then return end
    local pre,post=0,0 if not calm then if rnd()<0.3 then pre=math.floor(rnd()*maxDelay) end if rnd()<0.2 then post=math.floor(rnd()*4) end end
    local mode=calm and 1 or rnd()
    jobs[#jobs+1]={w=w,co=co,path=path,body=copy(body),at=clock+pre,post=post,lost=mode<0.15,noreply=mode<0.3} end
  local W={}
  local function start(c) local w=setmetatable({InstanceId='c'..c,Channel=c,JournalInterval=journalInterval,JournalCreditsPerMinute=1e9},{__index=SCRIPTS.BackendClient}) w:OnBeginPlay() return w end
  for c=1,channels do W[c]=start(c) end
  local where=0 local gotE,gotM,kicks,takeovers=0,0,0,0
  local function go(w,f) advance(w,coroutine.create(f)) end
  KICK=function(u) kicks=kicks+1 if where>0 then local w=W[where] where=0 go(w,function() w:HandleUserLeaveEvent({UserId=u}) end) end end
  local function step() clock=clock+1
    local now=jobs jobs={}
    for _,j in ipairs(now) do
      if not j.done and j.at<=clock then j.done=true if not j.lost then j.res=copy(api[j.path](j.body)) end j.at=clock+j.post end
      -- 죽은 월드가 보낸 요청은 백엔드에 도착하지만, 응답을 받을 곳은 없다.
      if j.done and j.at<=clock then if not dead[j.w] then advance(j.w,j.co,(not j.noreply) and j.res or nil) end else jobs[#jobs+1]=j end end
    for _,w in ipairs(W) do go(w,function() w:OnUpdate(1) end) end end
  for i=1,250 do
    if rnd()<0.06 then
      if where>0 then local w=W[where] where=0 go(w,function() w:HandleUserLeaveEvent({UserId='u'}) end)
      else where=1+math.floor(rnd()*channels) local w=W[where] go(w,function() w:HandleUserEnterEvent({UserId='u'}) end) end end
    if where>0 and rnd()<0.4 and _PlayerRegistryLogic:characterOf(W[where].Registry,'u') then W[where]:RewardKill('u',3,{meso=2,items={}}) gotE=gotE+3 gotM=gotM+2 end
    step()
    -- 프레임이 끝난 뒤에 죽는다. 그 채널에 있던 유저는 끊기고, 같은 이름의 새 서버가 뜬다.
    if crashRate>0 and rnd()<crashRate then local c=1+math.floor(rnd()*channels) dead[W[c]]=true W[c]=start(c) crashes=crashes+1 if where==c then where=0 end end
    end
  calm=true if where>0 then local w=W[where] where=0 go(w,function() w:HandleUserLeaveEvent({UserId='u'}) end) end
  for i=1,150 do step() end
  local ghost=sess~=nil and sess.at+90>=clock
  -- 다시 들어와 한 마리 잡고 나면 화면의 값과 저장된 값이 같아야 한다.
  where=1 go(W[1],function() W[1]:HandleUserEnterEvent({UserId='u'}) end)
  for i=1,15 do step() end
  W[1]:RewardKill('u',3,{meso=2,items={}}) gotE=gotE+3 gotM=gotM+2
  for i=1,10 do step() end
  local shown=_PlayerRegistryLogic:characterOf(W[1].Registry,'u')
  return total(ch.level,ch.exp),gotE,meso,gotM,ghost,total(shown.level,shown.exp),crashes
end
local out,crashed,lost={},0,0
for seed=1,RUNS do
  local e,E,m,M,ghost,shown,crashes=run(seed,CHANNELS,MAX_DELAY,CRASH_RATE,JOURNAL_INTERVAL)
  crashed=crashed+crashes lost=lost+(E-e)+(M-m)
  -- EXACT 가 아니면 죽을 때 잃는 것은 허용하지만, 얻은 것보다 많이 저장되면 안 된다.
  local wrong=EXACT and (e~=E or m~=M) or (e>E or m>M)
  if wrong or ghost or shown~=e then
    out[#out+1]=('seed %d: exp %d/%d meso %d/%d ghost %s shown %d'):format(seed,e,E,m,M,tostring(ghost),shown)
  end
end
if CRASH_RATE>0 and crashed<RUNS then out[#out+1]='crashes '..crashed end
if CRASH_RATE>0 and not EXACT and lost==0 then out[#out+1]='기록이 뒤처진 채로 죽는 경우가 한 번도 없었다' end
return table.concat(out,'\\n')`;

for (const [channels, maxDelay] of [[1, 4], [1, 25], [2, 4], [2, 25]] as const) {
  test(`채널 ${channels}개, 최대 ${maxDelay}초 지연: 무작위 장애 300회에도 얻은 만큼 정확히 저장된다`, async () => {
    await lua.doString(`RUNS=300 CHANNELS=${channels} MAX_DELAY=${maxDelay} CRASH_RATE=0 JOURNAL_INTERVAL=2 EXACT=true`);
    assert.equal(await lua.doString(SIMULATION), '');
  });
}

// 프레임마다 적고(간격 0) 프레임이 끝난 뒤에만 죽으면, 죽는 순간의 내용이 모두 기록되어 있다. 이때는 하나도 잃지 않아야 한다.
for (const [channels, maxDelay] of [[1, 4], [2, 25]] as const) {
  test(`채널 ${channels}개, 최대 ${maxDelay}초 지연, 서버가 계속 죽음: 죽는 순간까지 기록되어 있으면 300회 모두 얻은 만큼 정확히 저장된다`, async () => {
    await lua.doString(`RUNS=300 CHANNELS=${channels} MAX_DELAY=${maxDelay} CRASH_RATE=0.03 JOURNAL_INTERVAL=0 EXACT=true`);
    assert.equal(await lua.doString(SIMULATION), '');
  });
}

// 평소 설정(2초마다 적음)에서는 마지막으로 적은 뒤의 보상을 잃을 수 있다. 그래도 두 번 지급되면 안 된다.
for (const [channels, maxDelay] of [[1, 4], [2, 25]] as const) {
  test(`채널 ${channels}개, 최대 ${maxDelay}초 지연, 서버가 계속 죽음: 기록이 뒤처져 있어도 300회 모두 얻은 것보다 많이 저장되지 않는다`, async () => {
    await lua.doString(`RUNS=300 CHANNELS=${channels} MAX_DELAY=${maxDelay} CRASH_RATE=0.03 JOURNAL_INTERVAL=2 EXACT=false`);
    assert.equal(await lua.doString(SIMULATION), '');
  });
}
