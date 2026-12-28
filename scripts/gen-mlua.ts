// world/logic/*.lua, src/gamedata.ts → world/mlua/generated/*.mlua
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { generateGameData } from './gen-data.ts';
import { generate } from './mlua-gen.ts';

const logicDir = new URL('../world/logic/', import.meta.url);
const outDir = new URL('../world/mlua/generated/', import.meta.url);
mkdirSync(outDir, { recursive: true });

for (const file of readdirSync(logicDir).filter((f) => f.endsWith('.lua')).sort()) {
  const { scriptName, mlua } = generate(readFileSync(new URL(file, logicDir), 'utf8'), file);
  writeFileSync(new URL(`${scriptName}.mlua`, outDir), mlua);
  console.log(`${file} -> generated/${scriptName}.mlua`);
}
writeFileSync(new URL('GameData.mlua', outDir), generateGameData());
console.log('src/gamedata.ts -> generated/GameData.mlua');
