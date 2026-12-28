import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { LuaFactory } from 'wasmoon';
import { generateGameData } from '../scripts/gen-data.ts';
import { generate, toRunnableLua } from '../scripts/mlua-gen.ts';
import { addExp, MAX_LEVEL, requiredExp } from '../src/modules/exp.ts';
import { MAX_BOSS_ENTRIES, MAX_DAMAGE_PER_ENTRY } from '../src/modules/boss.ts';
import { MAX_BATCH, MAX_EXP_PER_GRANT, MAX_MESO_PER_GRANT, MAX_QUANTITY_PER_GRANT } from '../src/modules/grant.ts';

// 인게임 로직을 실제 Lua 5.4 엔진에 올려 test/lua/spec.lua 의 테스트를 하나씩 실행한다.
// 같은 테스트를 두 번 돌린다.
//   1. 원본:   world/logic/*.lua
//   2. 생성물: world/mlua/generated/*.mlua  (원본에서 자동 생성한 MSW 스크립트)
// 생성 과정에서 함수 호출을 self 접근으로 바꾸는데, 그 뒤에도 동작이 원본과 같은지 확인하기 위해서다.
const logicDir = new URL('../world/logic/', import.meta.url);
const generatedDir = new URL('../world/mlua/generated/', import.meta.url);
const spec = readFileSync(new URL('./lua/spec.lua', import.meta.url), 'utf8');
const sources = readdirSync(logicDir).filter((f) => f.endsWith('.lua')).sort()
  .map((file) => ({ file, source: readFileSync(new URL(file, logicDir), 'utf8') }));

async function runSpec(label: string, modules: { file: string; lua: string }[]) {
  const factory = new LuaFactory();
  for (const m of modules) await factory.mountFile(m.file, m.lua);
  await factory.mountFile('spec.lua', spec);
  const lua = await factory.createEngine();
  await lua.doString(`package.path = './?.lua;' .. package.path; SPEC = require('spec')`);
  // 이름은 한 번에 받는다. wasmoon 의 doString 은 돌려받은 값을 스택에 남겨서, 값을 돌려받는 호출을 수십 번 하면 엔진의 메모리가 깨진다.
  const names = ((await lua.doString(`return table.concat(SPEC.names, '\\n')`)) as string).split('\n');
  names.forEach((name, i) => {
    test(`${label} ${name}`, async () => {
      await lua.doString(`SPEC.tests[SPEC.names[${i + 1}]]()`);
    });
  });
}

await runSpec('lua', sources.map((s) => ({ file: s.file, lua: s.source })));

const generated = sources.map((s) => ({ ...s, ...generate(s.source, s.file) }));

test('생성된 MSW 스크립트가 원본과 맞는다 (다르면 npm run gen:mlua)', () => {
  for (const g of generated) {
    const path = new URL(`${g.scriptName}.mlua`, generatedDir);
    assert.ok(existsSync(path), `${g.scriptName}.mlua 가 없음`);
    assert.equal(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'), g.mlua, `${g.scriptName}.mlua 가 ${g.file} 와 다름`);
  }
  assert.equal(readFileSync(new URL('GameData.mlua', generatedDir), 'utf8').replaceAll('\r\n', '\n'), generateGameData(), 'GameData.mlua 가 src/gamedata.ts 와 다름');
  const expected = [...generated.map((g) => `${g.scriptName}.mlua`), 'GameData.mlua'].sort();
  assert.deepEqual(readdirSync(generatedDir).sort(), expected, '원본이 없는 생성 파일이 남아 있음');
});

test('월드와 백엔드의 경험치 곡선과 한 건의 상한이 같다', async () => {
  const factory = new LuaFactory();
  for (const s of sources) await factory.mountFile(s.file, s.source);
  const lua = await factory.createEngine();
  const amounts = (level: number) => [0, 1, requiredExp(level) - 1, requiredExp(level), 5_000_000];
  const mine: string[] = [];
  for (let level = 1; level < MAX_LEVEL; level++) {
    mine.push(`${level}=${requiredExp(level)}`);
    for (const amount of amounts(level)) { const r = addExp(level, 0, amount); mine.push(`${r.level}:${r.exp}`); }
  }
  const theirs = await lua.doString(`package.path = './?.lua;' .. package.path; Exp = require('exp'); Batcher = require('grant_batcher')
    local out = {}
    for level = 1, Exp.MAX_LEVEL - 1 do
      local need = Exp.required(level)
      out[#out + 1] = level .. '=' .. need
      for _, amount in ipairs({ 0, 1, need - 1, need, 5000000 }) do
        local c = { level = level, exp = 0 }
        Exp.add(c, amount)
        out[#out + 1] = c.level .. ':' .. c.exp
      end
    end
    return table.concat(out, ' ')`) as string;
  assert.deepEqual(theirs.split(' '), mine);
  assert.deepEqual(
    [await lua.doString('return Batcher.MAX_MESO'), await lua.doString('return Batcher.MAX_EXP'), await lua.doString('return Batcher.MAX_QUANTITY'), await lua.doString(`return Batcher.new({}).maxBatch`)],
    [MAX_MESO_PER_GRANT, MAX_EXP_PER_GRANT, MAX_QUANTITY_PER_GRANT, MAX_BATCH]);
  assert.deepEqual(
    [await lua.doString(`Boss = require('boss_damage_batcher') return Boss.MAX_DAMAGE`), await lua.doString(`return Boss.new({}).maxBatch`)],
    [MAX_DAMAGE_PER_ENTRY, MAX_BOSS_ENTRIES]);
});

// 백엔드와 월드가 화면에 보내는 오류 코드에 한글 문구가 하나라도 빠지면 유저에게 코드가 그대로 보인다.
test('유저가 받을 수 있는 오류 코드에는 모두 화면 문구가 있고, 아무도 보내지 않는 문구는 없다', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const client = read('world/mlua/GameClient.mlua');
  const table = client.slice(client.indexOf('method string ErrorText'), client.indexOf('local text = texts[code]'));
  const texts = [...table.matchAll(/^\s+([A-Z_]+) = "/gm)].map((m) => m[1]!);
  const codes = new Set<string>(['NOT_FOUND', 'NETWORK', 'RATE_LIMITED']);
  // 우편 발송처럼 운영 도구만 부르는 요청의 코드는 화면에 가지 않는다.
  const operatorOnly = new Set(['INVALID_MESO', 'INVALID_ATTACHMENT', 'INVALID_KEEP_DAYS']);
  for (const f of ['idempotency', 'modules/market', 'modules/mail', 'modules/wallet', 'modules/equipment', 'modules/progression']) {
    for (const line of read(`src/${f}.ts`).split('\n').filter((l) => /AppError\(|conflict\(|badRequest\(/.test(l))) {
      for (const m of line.matchAll(/'([A-Z][A-Z_]+)'/g)) if (!operatorOnly.has(m[1]!)) codes.add(m[1]!);
    }
  }
  for (const f of ['GameServer', 'DropManager', 'PartyManager', 'PlayerCharacter']) for (const m of read(`world/mlua/${f}.mlua`).matchAll(/error = "([A-Z_]+)"/g)) codes.add(m[1]!);
  for (const m of read('world/logic/party.lua').matchAll(/return '(PARTY_[A-Z_]+)'/g)) codes.add(m[1]!);
  assert.deepEqual([...codes].filter((c) => !texts.includes(c)), [], '문구가 없는 코드');
  assert.deepEqual(texts.filter((c) => !codes.has(c)), [], '아무도 보내지 않는 문구');
});

// 디스크에 있는 생성 파일을 일반 Lua 로 바꿔 같은 테스트를 돌린다.
await runSpec('mlua', generated.map((g) => ({
  file: g.file,
  lua: toRunnableLua(readFileSync(new URL(`${g.scriptName}.mlua`, generatedDir), 'utf8').replaceAll('\r\n', '\n')),
})));
