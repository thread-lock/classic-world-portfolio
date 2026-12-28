// src/gamedata.ts → world/mlua/generated/GameData.mlua
//
// 월드 서버와 화면이 쓰는 게임 데이터다. 백엔드와 같은 원본에서 만들므로 화면에 보이는 가격과 실제 가격이 다를 수 없다.
import { ASSETS, ITEMS, MAX_EQUIPMENT, MONSTERS, QUESTS, SHOP, SKILLS } from '../src/gamedata.ts';

const key = (k: string) => (/^\d+$/.test(k) ? `[${k}]` : k);
const lua = (v: unknown): string => {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `{ ${v.map(lua).join(', ')} }`;
  return `{ ${Object.entries(v as object).filter(([, x]) => x !== undefined).map(([k, x]) => `${key(k)} = ${lua(x)}`).join(', ')} }`;
};
const rows = (name: string, table: object) =>
  [`        self.${name} = {}`, ...Object.entries(table).map(([k, v]) => `        self.${name}[${/^\d+$/.test(k) ? k : JSON.stringify(k)}] = ${lua(v)}`)];

export function generateGameData(): string {
  const tables = { Items: ITEMS, Quests: QUESTS, Skills: SKILLS, Monsters: MONSTERS, Assets: ASSETS };
  const getter = (method: string, table: string, arg: string) => [
    `    method any ${method}(any ${arg})`, '        if self.Ready ~= true then self:Load() end', `        return self.${table}[${arg}]`, '    end', ''];
  const list = (method: string, field: string) => [
    `    method any ${method}()`, '        if self.Ready ~= true then self:Load() end', `        return self.${field}`, '    end', ''];
  return [
    '-- 생성된 파일입니다. 직접 고치지 마세요. 원본: src/gamedata.ts',
    '-- 다시 만들기: npm run gen:mlua   (원본과 다르면 테스트가 실패합니다)',
    '@Logic', 'script GameData extends Logic', '',
    '    property boolean Ready = false',
    `    property integer MaxEquipment = ${MAX_EQUIPMENT}`,
    ...[...Object.keys(tables), 'ShopCodes', 'QuestIds', 'SkillCodes'].map((t) => `    property any ${t} = nil`), '',
    '    method void Load()',
    ...Object.entries(tables).flatMap(([name, table]) => rows(name, table)),
    `        self.ShopCodes = ${lua(SHOP)}`,
    `        self.QuestIds = ${lua(Object.keys(QUESTS).map(Number))}`,
    `        self.SkillCodes = ${lua(Object.keys(SKILLS).map(Number))}`,
    '        self.Ready = true',
    '    end', '',
    ...getter('Item', 'Items', 'code'), ...getter('Quest', 'Quests', 'id'), ...getter('Skill', 'Skills', 'code'),
    ...getter('Monster', 'Monsters', 'kind'), ...getter('Asset', 'Assets', 'name'),
    ...list('Shop', 'ShopCodes'), ...list('QuestList', 'QuestIds'), ...list('SkillList', 'SkillCodes'),
    'end', '',
  ].join('\n');
}
