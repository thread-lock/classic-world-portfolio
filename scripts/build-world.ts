// 월드를 조립한다: 맵 3개, 플레이어 모델, 스크립트, 화면을 Maker 작업 폴더에 넣는다.
//
//   node scripts/build-world.ts <가져온 맵 폴더> <Maker 작업 폴더>
//
// 맵의 지형과 그림은 넥슨이 MSW 로 제공하는 메이플스토리 맵이다. 이 저장소에는 넣지 않았다(어떤 맵인지 번호만 적는다).
// Maker 의 맵 가져오기로 아래 번호의 맵을 받아 <번호>.map 으로 저장해 두면, 이 스크립트가 거기에 이 게임의 몬스터, NPC, 포탈을 얹는다.
// 손으로 배치하지 않는 이유: 몬스터 20마리의 컴포넌트를 하나씩 바꾸면 빠뜨린 것을 찾기 어렵고, 맵을 다시 받을 때마다 되풀이해야 한다.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MONSTERS } from '../src/gamedata.ts';

const [mapsDir, workspace] = process.argv.slice(2);
if (!mapsDir || !workspace) {
  console.error('사용법: node scripts/build-world.ts <가져온 맵 폴더> <Maker 작업 폴더>');
  process.exit(1);
}

interface Component { '@type': string; [key: string]: unknown }
interface Entity { id: string; path: string; componentNames: string; jsonString: { name: string; path: string; modelId: string | null; origin: object; '@components': Component[] } }
interface MapFile { EntryKey: string; ContentProto: { Entities: Entity[] } }
interface Npc { from: string; role: string; name: string; sprite: string }
interface Plan {
  source: string;
  /** 처음 시작하는 자리의 x. 다른 시작 지점은 뺀다. */
  spawnX?: number;
  npcs?: Npc[];
  /** 원래 있던 포탈 중 쓸 것과 가는 곳 */
  portals: { from: string; to: string; x: number; y: number }[];
  /** 원래 있던 몬스터 자리마다 어떤 종류를 둘지. null 이면 비운다. */
  monster(name: string, x: number, y: number, index: number): string | null;
}

// Maker 의 시작 맵은 map01 이다. 마을을 그 이름으로 둔다.
const MAPS: Record<string, Plan> = {
  map01: {
    source: '100000000', // 헤네시스
    spawnX: 28.46,
    npcs: [
      { from: 'npc-1048', role: 'shop', name: '루나', sprite: 'd13820785c7e4c708cec24a3aa60cd9d' },
      { from: 'npc-790', role: 'job', name: '만지', sprite: 'bca064deec44429fa759fe1aab464d00' },
      { from: 'npc-2009', role: 'quest', name: '장로 스탄', sprite: 'fb46d593bfef4942ad6a113f85eddfe2' },
    ],
    portals: [{ from: 'Portal', to: 'hill', x: 15.2, y: -4.3 }],
    monster: () => null,
  },
  hill: {
    source: '100010000', // 헤네시스 북쪽 언덕
    portals: [{ from: 'Portal_2', to: 'map01', x: 28.9, y: -3.1 }, { from: 'Portal_1', to: 'mushmom', x: -8.9, y: 4.4 }],
    // 아래층은 달팽이, 가운데는 슬라임, 위층은 주황버섯. 올라갈수록 강하다.
    monster: (_name, _x, y, i) => (y < -4 ? (i % 2 === 0 ? 'snail' : 'bluesnail') : y < 1 ? 'slime' : 'mushroom'),
  },
  mushmom: {
    source: '100020101',
    portals: [{ from: 'Portal', to: 'hill', x: -3.1, y: 3.2 }],
    monster: (name) => (name === 'monster-2416_6' ? 'mushmom' : null),
  },
};

const idOf = (key: string): string => {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const MAP_OBJECT = { type: 'Model', entry_id: 'MapObject', sub_entity_id: null, root_entity_id: null, replaced_model_id: null };
const find = (e: Entity, type: string) => e.jsonString['@components'].find((c) => c['@type'] === type);
const need = (e: Entity, type: string): Component => {
  const c = find(e, type);
  if (c === undefined) throw new Error(`${e.path}: ${type} 없음`);
  return c;
};
const drop = (e: Entity, ...types: string[]) => { e.jsonString['@components'] = e.jsonString['@components'].filter((c) => !types.includes(c['@type'])); };
const put = (e: Entity, type: string, props: object = {}) => { e.jsonString['@components'].push({ '@type': type, ...props, Enable: true }); };

function buildMap(name: string, plan: Plan): string {
  let text = readFileSync(join(mapsDir!, `${plan.source}.map`), 'utf8');
  // 가져온 맵은 모두 이름이 map01 이고 뿌리의 번호도 같다. 한 월드에 같이 두려면 맵마다 달라야 한다.
  const ids = (JSON.parse(text) as MapFile).ContentProto.Entities.map((e) => e.id);
  for (const id of ids) text = text.replaceAll(id, idOf(`${name}/${id}`));
  text = text.replaceAll('/maps/map01', `/maps/${name}`);
  const map = JSON.parse(text) as MapFile;
  map.EntryKey = `map://${name}`;
  map.ContentProto.Entities[0]!.jsonString.name = name;

  const used = new Set<string>();
  let monsters = 0;
  const kept = map.ContentProto.Entities.filter((e) => {
    const label = e.jsonString.name;
    const pos = find(e, 'MOD.Core.TransformComponent')?.Position as { x: number; y: number } | undefined;
    if (find(e, 'MOD.Core.SpawnLocationComponent') !== undefined) return pos!.x === plan.spawnX;
    if (find(e, 'MOD.Core.PortalComponent') !== undefined) {
      const to = plan.portals.find((p) => p.from === label);
      if (to === undefined) return false;
      used.add(label);
      drop(e, 'MOD.Core.PortalComponent');
      put(e, 'script.MapPortal', { TargetMap: to.to, TargetX: to.x, TargetY: to.y });
      return true;
    }
    if (find(e, 'MOD.Core.HitComponent') !== undefined) {
      const kind = plan.monster(label, pos!.x, pos!.y, monsters++);
      if (kind === null) return false;
      // 이동과 그림은 MonsterBrain 이 정한다. 기본 AI 와 상태 애니메이션이 남아 있으면 서로 덮어쓴다.
      drop(e, 'MOD.Core.AIChaseComponent', 'MOD.Core.AIWanderComponent', 'MOD.Core.StateAnimationComponent');
      // 원본 모델(ChaseMonster)을 그대로 두면 실행할 때 위에서 뺀 부품이 다시 붙어 그림과 이동을 덮어쓴다(Maker 에서 확인).
      e.jsonString.modelId = 'mapobject';
      e.jsonString.origin = MAP_OBJECT;
      Object.assign(need(e, 'MOD.Core.SpriteRendererComponent'), { RenderSetting: 0, EndFrameIndex: 2147483647, SpriteRUID: MONSTERS[kind]!.sprite.stand });
      put(e, 'script.BattleAttack');
      put(e, 'script.MonsterBrain', { Kind: kind });
      return true;
    }
    if (e.jsonString.modelId === 'staticnpc') {
      const npc = plan.npcs?.find((n) => n.from === label);
      if (npc === undefined) return false;
      used.add(label);
      need(e, 'MOD.Core.SpriteRendererComponent').SpriteRUID = npc.sprite;
      need(e, 'MOD.Core.StateAnimationComponent').ActionSheet = { stand: npc.sprite };
      need(e, 'MOD.Core.NameTagComponent').Name = npc.name;
      put(e, 'MOD.Core.TouchReceiveComponent', { AutoFitToSize: true });
      put(e, 'script.NpcTalk', { Role: npc.role, NpcName: npc.name });
      return true;
    }
    return true;
  });
  const missing = [...plan.portals, ...(plan.npcs ?? [])].filter((x) => !used.has(x.from));
  if (missing.length > 0) throw new Error(`${name}: 맵에 없는 이름 ${missing.map((x) => x.from).join(', ')}`);
  // 체력 막대는 자식 엔티티에 둔다. 보스의 체력은 화면 위쪽에 보여 주므로 막대가 없다.
  for (const m of kept.filter((e) => find(e, 'script.MonsterBrain') !== undefined)) {
    if (MONSTERS[need(m, 'script.MonsterBrain').Kind as string]!.bossId !== undefined) continue;
    const path = `${m.path}/HpBar`;
    const bar = structuredClone(m);
    Object.assign(bar, { id: idOf(path), path });
    Object.assign(bar.jsonString, {
      name: 'HpBar', path, pathConstraints: '////', displayOrder: 0, modelId: 'mapobject',
      origin: MAP_OBJECT,
      '@components': [],
    });
    put(bar, 'MOD.Core.TransformComponent', { Position: { x: 0, y: MONSTERS[need(m, 'script.MonsterBrain').Kind as string]!.size[1] + 0.25, z: 0 }, QuaternionRotation: { x: 0, y: 0, z: 0, w: 1 } });
    put(bar, 'MOD.Core.PixelRendererComponent', { Width: 24, Height: 3, SortingLayer: 'MapLayer7', OrderInLayer: 10 });
    kept.push(bar);
  }
  for (const e of kept) e.componentNames = e.jsonString['@components'].map((c) => c['@type']).join(',');
  map.ContentProto.Entities = kept;
  writeFileSync(join(workspace!, 'map', `${name}.map`), JSON.stringify(map, null, 2));
  return `${name}: 엔티티 ${kept.length}개, 몬스터 ${kept.filter((e) => find(e, 'script.MonsterBrain')).length}마리`;
}

for (const [name, plan] of Object.entries(MAPS)) console.log(buildMap(name, plan));

// 플레이어 모델에 우리 컴포넌트를 붙인다. 이미 있으면 그대로 둔다.
// Maker 가 아직 모르는 스크립트를 모델에 적어 두면 새로 고칠 때 조용히 빠진다(Maker 에서 확인). 그래서 처음에는 스크립트만 넣고, 새로 고친 뒤 한 번 더 실행하게 한다.
const known = existsSync(join(workspace, 'RootDesk', 'MyDesk', 'PlayerCharacter.codeblock'));
const modelPath = join(workspace, 'Global', 'DefaultPlayer.model');
const model = JSON.parse(readFileSync(modelPath, 'utf8')) as { ContentProto: { Json: { Components: string[] } } };
for (const c of known ? ['script.BattleAttack', 'script.PlayerCharacter'] : []) if (!model.ContentProto.Json.Components.includes(c)) model.ContentProto.Json.Components.push(c);
writeFileSync(modelPath, JSON.stringify(model, null, 2));

const world = fileURLToPath(new URL('../world/', import.meta.url));
let scripts = 0;
for (const dir of ['mlua/generated', 'mlua']) {
  for (const f of readdirSync(join(world, dir)).filter((n) => n.endsWith('.mlua'))) {
    cpSync(join(world, dir, f), join(workspace, 'RootDesk', 'MyDesk', f));
    scripts++;
  }
}
cpSync(join(world, 'ui', 'GameUI.ui'), join(workspace, 'ui', 'GameUI.ui'));
console.log(`스크립트 ${scripts}개와 화면을 넣었습니다. Maker 에서 새로 고침하세요.${known ? '' : ' 그다음 이 명령을 한 번 더 실행하고 다시 새로 고쳐야 플레이어 모델이 완성됩니다.'}`);
