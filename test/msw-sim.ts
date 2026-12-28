import { readdirSync, readFileSync } from 'node:fs';
import { LuaFactory, type LuaEngine } from 'wasmoon';

/**
 * world/mlua 의 스크립트를 일반 Lua 엔진에서 돌리는 최소한의 흉내.
 *
 * 흉내 내는 것: @Logic / @Component 의 메서드와 이벤트 처리기 호출, HTTP 와 JSON, DataStorage, 유저 입장·퇴장, 피격 이벤트, 보이기/숨기기.
 * HTTP 와 DataStorage 호출은 실제 MSW 처럼 응답이 올 때까지 그 실행만 멈추고, 그동안 다른 실행(다음 프레임)은 계속된다.
 * 흉내 내지 않는 것: 물리(몬스터는 정한 방향으로 곧게 움직인다), 발판, 이동 동기화, 충돌 판정(고른 대상은 모두 맞는다), 실행 공간(@ExecSpace) 구분, 요청 한도.
 * 즉 스크립트끼리의 연결과 백엔드와의 약속은 확인하지만, MSW 에서 그대로 움직인다는 증명은 아니다.
 */
export function scriptToLua(mlua: string): { name: string; lua: string } {
  let name = '';
  const lines = mlua.replaceAll('\r\n', '\n').split('\n').map((line) => {
    if (/^\s*@/.test(line)) return '';
    const script = /^script (\w+) extends \w+\s*$/.exec(line);
    if (script) { name = script[1]!; return 'local S = {}'; }
    if (/^end\s*$/.test(line)) return '';
    const prop = /^    property \w+ (\w+) = (.*)$/.exec(line);
    if (prop) return `S.${prop[1]} = ${prop[2]}`;
    const fn = /^    (?:method \w+|handler) (\w+)\((.*)\)\s*$/.exec(line);
    if (fn) {
      const params = fn[2]!.split(',').map((p) => p.trim()).filter(Boolean).map((p) => p.split(/\s+/)[1]);
      return `function S:${fn[1]}(${params.join(', ')})`;
    }
    return line.replace(/__base:(\w+)\(/g, 'BASE.$1(self, '); // 부모 메서드 호출
  });
  return { name, lua: `${lines.join('\n')}\nreturn S\n` };
}

const toLuaLiteral = (v: unknown): string => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `{${v.map(toLuaLiteral).join(',')}}`;
  return `{${Object.entries(v).map(([k, x]) => `[${JSON.stringify(k)}]=${toLuaLiteral(x)}`).join(',')}}`;
};

const RUNTIME = `
-- Maker 에서 확인한 MSW 의 JSONEncode 동작을 그대로 따른다.
-- 안쪽에 빈 표가 있거나 배열과 이름 붙은 값이 섞인 표는 오류(LEA-3001 UnknownType)이고, 맨 바깥이 빈 표면 빈 문자열이 나온다.
local function encode(v, top)
  if type(v) == 'table' then
    local out = {}
    if next(v) == nil then
      if top then return '' end
      error("[LEA-3001] NotSupported : 'LuaTableToJsonType.UnknownType'")
    end
    local count = 0
    for _ in pairs(v) do count = count + 1 end
    if #v > 0 and count ~= #v then error("[LEA-3001] NotSupported : 'LuaTableToJsonType.UnknownType'") end
    if #v > 0 or next(v) == nil then
      for i, x in ipairs(v) do out[i] = encode(x) end
      return '[' .. table.concat(out, ',') .. ']'
    end
    for k, x in pairs(v) do out[#out + 1] = string.format('%q', k) .. ':' .. encode(x) end
    return '{' .. table.concat(out, ',') .. '}'
  elseif type(v) == 'string' then
    return '"' .. v:gsub('[\\\\"]', '\\\\%0') .. '"'
  end
  return tostring(v)
end

BASE = { IsAttackTarget = function() return true end } -- AttackComponent 의 기본 동작
LOGS = {}
KICKED = {}
function log_warning(m) LOGS[#LOGS + 1] = m end
function log_error(m) LOGS[#LOGS + 1] = m end
function isvalid(e) return e ~= nil and e.destroyed ~= true end
function Vector2(x, y) return { x = x, y = y } end
function Vector3(x, y, z) return { x = x, y = y, z = z } end
function Color(r, g, b, a) return { r = r, g = g, b = b, a = a } end
function wait(seconds) sleepFor(seconds):await() end
MapleAvatarItemCategory = { OneHandedWeapon = 'weapon', Cap = 'cap', Coat = 'coat', Pants = 'pants', Shoes = 'shoes' }
SpriteAnimClipPlayType = { Onetime = 0 }
SOUNDS = {}
_SoundService = { PlaySound = function(self, id, volume, userId) SOUNDS[#SOUNDS + 1] = { id = id, userId = userId } end }
_EffectService = { PlayEffect = function() end, PlayEffectAttached = function() end }
_TeleportService = {}
function _TeleportService:TeleportToMapPosition(entity, pos, map)
  entity.TransformComponent.WorldPosition = { x = pos.x, y = pos.y }
  entity.CurrentMapName = map
end
ENTITIES = {}
_EntityService = { GetEntity = function(self, id) return ENTITIES[id] end, Destroy = function(self, entity) entity.destroyed = true end }
_SpawnService = {}
function _SpawnService:SpawnByModelId(model, name, pos)
  return { name = name, SpriteRendererComponent = {}, TransformComponent = { WorldPosition = pos }, AddComponent = function() end }
end
HttpContentType = { ApplicationJson = 'json' }
KickReason = { WorldContent = 9 }

_DataService = {}
function _DataService:GetCell(name, row, column)
  assert(name == 'BackendSecret' and row == 1 and column == 'ServerKey')
  return SERVER_KEY
end

_HttpService = {}
function _HttpService:JSONEncode(t) return encode(t, true) end
function _HttpService:JSONDecode(s) return load('return ' .. jsonToLua(s))() end
function _HttpService:PostAndWait(url, content, contentType, headers)
  local r = httpPost(url, content, headers['x-server-key'], headers['idempotency-key'] or '', headers['x-error-in-body'] or ''):await()
  if r == '' then error('timeout') end
  return r
end
function _HttpService:GetAndWait(url, headers)
  local r = httpGet(url, headers['x-server-key'], headers['x-error-in-body'] or ''):await()
  if r == '' then error('timeout') end
  return r
end

-- GlobalDataStorage. 오류 코드와 값을 돌려준다(0 = 성공). 없는 키는 0 과 nil 이다.
_DataStorageService = {}
function _DataStorageService:GetGlobalDataStorage(name)
  local storage = {}
  function storage:GetAndWait(key)
    local r = storageCall('get', name, key, ''):await()
    local code, value = r:match('^(%d+)\\n(.*)$')
    if value == '' then value = nil end
    return tonumber(code), value
  end
  function storage:SetAndWait(key, value)
    assert(type(value) == 'string' and #value <= 300000, 'DataStorage value too large')
    return tonumber((storageCall('set', name, key, value):await():match('^(%d+)')))
  end
  return storage
end

USERS = {}
NICKNAMES = {}
_UserService = { UserEntities = USERS }
function _UserService:GetUsersByMapName(map)
  local out = {}
  for id, user in pairs(USERS) do if user.CurrentMapName == map then out[id] = user end end
  return out
end
function _UserService:GetUserEntityByUserId(userId) return USERS[userId] end
function _UserService:KickUser(userId) KICKED[#KICKED + 1] = userId; leaveWorld(userId) end

local function instance(script, props)
  local o = setmetatable({}, { __index = script })
  o.IsServer = function() return true end
  o.IsClient = function() return false end
  for k, v in pairs(props or {}) do o[k] = v end
  return o
end

function enterWorld(userId, x)
  local user = {
    Id = 'user-' .. userId, CurrentMapName = 'map1',
    PlayerComponent = { UserId = userId, Nickname = NICKNAMES[userId], ProcessDead = function() end, ProcessRevive = function() end },
    TransformComponent = { WorldPosition = { x = x, y = 0 } },
    CostumeManagerComponent = { worn = {}, SetEquip = function(self, category, ruid) self.worn[category] = ruid end },
  }
  ENTITIES[user.Id] = user
  user.BattleAttack = instance(SCRIPTS.BattleAttack, { Entity = user })
  -- 충돌 판정은 흉내 내지 않는다. 서버가 고른 대상(Allowed)이 모두 맞은 것으로 한다.
  function user.BattleAttack:AttackFrom()
    for _, m in ipairs(MONSTERS) do
      if self:IsAttackTarget(m.Entity, '') and m.Entity.HitComponent.Enable then
        m:HandleHitEvent({ AttackerEntity = user, TotalDamage = self:CalcDamage(user, m.Entity, '') })
      end
    end
  end
  user.PlayerCharacter = instance(SCRIPTS.PlayerCharacter, { Entity = user })
  for _, name in ipairs({ 'ShowEffect', 'ShowHit', 'Swing', 'Pushed' }) do user.PlayerCharacter[name] = function() end end
  user.PlayerCharacter:OnBeginPlay()
  USERS[userId] = user
  _BackendClient:HandleUserEnterEvent({ UserId = userId })
end
function leaveWorld(userId)
  USERS[userId] = nil
  _BackendClient:HandleUserLeaveEvent({ UserId = userId })
  _PartyManager:HandleUserLeaveEvent({ UserId = userId })
end

MONSTERS = {}
_GameData:Load()
_GameData.Monsters.test = { name = '시험', level = 1, hp = 50, attack = 1, defense = 5, avoid = 0, exp = 10, meso = { 7, 7 }, drops = { { itemCode = 4000001, chance = 1 } },
  speed = 2, passive = false, aggro = 5, leash = 10, respawn = 3, mesoChance = 1, size = { 0.6, 0.6 }, sprite = {}, sound = {} }
function spawnMonster(x, kind)
  local entity = { Id = 'monster-' .. (#MONSTERS + 1), CurrentMapName = 'map1', TransformComponent = { WorldPosition = { x = x, y = 0 } }, HitComponent = { Enable = true }, visible = true, attacks = 0,
    SpriteRendererComponent = {}, dir = 0 }
  ENTITIES[entity.Id] = entity
  entity.MovementComponent = { MoveToDirection = function(self, d) entity.dir = d.x end, Stop = function() entity.dir = 0 end }
  entity.RigidbodyComponent = { IsOnGround = function() return true end, PredictFootholdEnd = function() return true end, AddForce = function() end,
    SetWorldPosition = function(self, p) entity.TransformComponent.WorldPosition = { x = p.x, y = 0 } end }
  function entity:SetVisible(v) self.visible = v end
  entity.BattleAttack = instance(SCRIPTS.BattleAttack)
  entity.BattleAttack.Entity = entity
  function entity.BattleAttack:Attack(size) entity.attacks = entity.attacks + 1; entity.attackSize = size end
  local brain = instance(SCRIPTS.MonsterBrain, { Kind = kind or 'test' })
  brain.Entity = entity
  entity.MonsterBrain = brain
  brain:OnBeginPlay()
  MONSTERS[#MONSTERS + 1] = brain
end
-- 플레이어가 몬스터를 때린다. 데미지는 BattleAttack 이 계산한다.
function hitMonster(i, userId)
  local m = MONSTERS[i]
  if not m.Entity.HitComponent.Enable then return end
  local attacker = USERS[userId]
  local weapon = instance(SCRIPTS.BattleAttack, { AttackPower = 100 })
  m:HandleHitEvent({ AttackerEntity = attacker, TotalDamage = weapon:CalcDamage(attacker, m.Entity, 'melee') })
end
function frame(dt)
  for _, m in ipairs(MONSTERS) do
    local pos = m.Entity.TransformComponent.WorldPosition
    m.Entity.TransformComponent.WorldPosition = { x = pos.x + m.Entity.dir * m.Def.speed * dt, y = pos.y }
    m:OnUpdate(dt)
  end
  for _, user in pairs(USERS) do user.PlayerCharacter:OnUpdate(dt) end
  _DropManager:OnUpdate(dt)
  _BackendClient:OnUpdate(dt)
  _GameServer:OnUpdate(dt)
end
`;

/** 요청을 처리해 응답 본문을 돌려준다. null 이면 월드 서버가 응답을 못 받은 것이 된다. */
export type HttpHandler = (path: string, body: string, headers: Record<string, string>, method?: 'GET' | 'POST') => Promise<string | null>;

/**
 * DataStorage 요청을 처리한다. 오류 코드(0 = 성공)와, 읽기라면 값을 돌려준다.
 * 월드를 새로 만들 때 같은 저장소를 넘기면 "월드 서버가 죽었다가 다시 시작함"이 된다.
 */
export type StorageHandler = (op: 'get' | 'set', key: string, value: string) => Promise<{ code: number; value?: string }>;

/** 메모리에 두는 저장소. data 를 들여다보거나 고칠 수 있다. */
export function memoryStorage(data = new Map<string, string>()): StorageHandler & { data: Map<string, string> } {
  const handler = async (op: 'get' | 'set', key: string, value: string) => {
    if (op === 'set') { data.set(key, value); return { code: 0 }; }
    return { code: 0, value: data.get(key) };
  };
  return Object.assign(handler, { data });
}

export interface World {
  lua: LuaEngine;
  /** 한 프레임을 진행하고, 그 프레임이 보낸 요청의 응답까지 기다린다. */
  frame(dt: number): Promise<void>;
  run(code: string): Promise<unknown>;
}

export async function createWorld(serverKey: string, http: HttpHandler, props: Record<string, string | number> = {}, storage: StorageHandler = memoryStorage()): Promise<World> {
  const lua = await new LuaFactory().createEngine();
  lua.global.set('SERVER_KEY', serverKey);
  lua.global.set('jsonToLua', (s: string) => {
    // Maker 에서 확인한 동작: MSW 의 JSONDecode 는 날짜 형식 문자열이 들어 있으면 실패한다.
    const parsed = JSON.parse(s, (key, value) => {
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) throw new Error(`[LEA-3001] UnknownToken(${key}/Date)`);
      return value;
    });
    return toLuaLiteral(parsed);
  });
  lua.global.set('httpPost', async (url: string, body: string, key: string, idem: string, errorInBody: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-server-key': key };
    if (idem !== '') headers['idempotency-key'] = idem;
    if (errorInBody !== '') headers['x-error-in-body'] = errorInBody;
    return (await http(new URL(url).pathname, body, headers, 'POST')) ?? '';
  });
  lua.global.set('httpGet', async (url: string, key: string, errorInBody: string) => {
    const headers: Record<string, string> = { 'x-server-key': key };
    if (errorInBody !== '') headers['x-error-in-body'] = errorInBody;
    const u = new URL(url);
    return (await http(u.pathname + u.search, '', headers, 'GET')) ?? '';
  });
  lua.global.set('storageCall', async (op: 'get' | 'set', name: string, key: string, value: string) => {
    const r = await storage(op, `${name}/${key}`, value);
    return `${r.code}\n${r.value ?? ''}`;
  });
  lua.global.set('sleepFor', (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 20)));
  await lua.doString('SCRIPTS = {}');
  for (const dir of ['../world/mlua/generated/', '../world/mlua/']) {
    const base = new URL(dir, import.meta.url);
    for (const f of readdirSync(base).filter((n) => n.endsWith('.mlua'))) {
      const { name, lua: code } = scriptToLua(readFileSync(new URL(f, base), 'utf8'));
      await lua.doString(`SCRIPTS.${name} = (function()\n${code}\nend)()\n_G['_${name}'] = SCRIPTS.${name}`);
    }
  }
  await lua.doString(RUNTIME);
  // 화면(클라이언트)은 여기에 없다. 화면을 보는 테스트는 Receive 를 바꿔 쓴다.
  await lua.doString('_GameClient.Receive = function() end');
  for (const [k, v] of Object.entries(props)) await lua.doString(`_BackendClient.${k} = ${toLuaLiteral(v)}`);
  await lua.doString('_BackendClient:OnBeginPlay() _DropManager:OnBeginPlay() _PartyManager:OnBeginPlay()');
  // wasmoon 의 doString 은 돌려받은 값을 스택에서 치우지 않고, 실행이 겹치면 다른 실행의 자리를 지운다.
  // 수십 번 부르면 엔진의 메모리가 깨지므로, 실행마다 스레드를 따로 붙잡아 두었다가 직접 놓아준다.
  const REGISTRY = -1_001_000; // LUA_REGISTRYINDEX
  const run = async (code: string): Promise<unknown> => {
    const main = lua.global;
    const thread = main.newThread();
    const ref = main.lua.luaL_ref(main.address, REGISTRY);
    try {
      thread.loadString(code);
      return (await thread.run(0))[0];
    } finally {
      main.lua.luaL_unref(main.address, REGISTRY, ref);
    }
  };
  return {
    lua,
    run,
    async frame(dt) { await run(`frame(${dt})`); },
  };
}
