// 유저 화면(world/ui/GameUI.ui)을 만든다.  실행: npm run gen:ui
//
// MSW 의 UI 파일은 엔티티 목록을 담은 JSON 이다. Maker 에서 손으로 배치하면 줄 8개의 위치를 하나씩 맞춰야 하고
// 무엇이 바뀌었는지 비교하기도 어렵다. 그래서 배치를 여기 코드로 적어 두고 파일을 생성한다.
// 화면의 이름(경로)은 world/mlua/GameClient.mlua 가 찾는 이름과 같아야 한다.
//
// 좌표는 1920x1080 기준이고, 부모의 가운데가 (0, 0), 오른쪽과 위쪽이 +다.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

const CORE_VERSION = '26.11.0.0';

type Color = [number, number, number, number];
interface Box { x: number; y: number; w: number; h: number }
interface Opts {
  color?: Color;
  text?: string;
  fontSize?: number;
  fontColor?: Color;
  bold?: boolean;
  /** 3 = 왼쪽, 4 = 가운데, 5 = 오른쪽 (TextAlignmentType) */
  align?: number;
  button?: boolean;
  /** 왼쪽 끝을 기준으로 폭이 늘어나게 한다(경험치 막대). x 는 왼쪽 끝의 위치가 된다. */
  growFromLeft?: boolean;
  /** 아래 끝을 기준으로 키가 자라게 한다(시세 막대). y 는 아래 끝의 위치가 된다. */
  growUp?: boolean;
  enable?: boolean;
  /** 그림 자원(RUID). 주면 단색 대신 이 그림을 칸 크기에 맞춰 늘려 그린다. */
  ruid?: string;
  /** 내 캐릭터의 모습을 그린다(장비창). */
  avatar?: boolean;
  /** 누르는 것을 가로채지 않는다(버튼 위에 얹는 그림). */
  passive?: boolean;
  /** 글자에 검은 테두리를 두른다(그림이나 맵 위에 바로 놓이는 글자). */
  outline?: boolean;
  /** 누르고 끄는 것을 받는다(스크롤바). */
  touch?: boolean;
}

const entities: object[] = [];
const orders = new Map<string, number>();

// 이름이 같으면 번호도 같게 한다. 다시 생성해도 파일이 바뀌지 않아야 비교할 수 있다.
const idOf = (path: string): string => {
  const h = createHash('sha256').update(path).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const rgba = ([r, g, b, a]: Color) => ({ r, g, b, a });

function transform(box: Box, growFromLeft: boolean, growUp: boolean) {
  const px = growFromLeft ? 0 : 0.5, py = growUp ? 0 : 0.5;
  return {
    '@type': 'MOD.Core.UITransformComponent',
    AlignmentOption: 0, AnchorsMax: { x: 0.5, y: 0.5 }, AnchorsMin: { x: 0.5, y: 0.5 }, MobileOnly: false,
    OffsetMax: { x: box.x + box.w * (1 - px), y: box.y + box.h * (1 - py) }, OffsetMin: { x: box.x - box.w * px, y: box.y - box.h * py },
    Pivot: { x: px, y: py }, RectSize: { x: box.w, y: box.h }, UIMode: 1, UIScale: { x: 1, y: 1, z: 1 }, UIVersion: 2,
    anchoredPosition: { x: box.x, y: box.y }, Rotation: { x: 0, y: 0, z: 0 }, Position: { x: box.x, y: box.y, z: 0 },
    QuaternionRotation: { x: 0, y: 0, z: 0, w: 1 }, Scale: { x: 1, y: 1, z: 1 }, ZRotation: 0, Enable: true,
  };
}

const sprite = (color: Color, raycast: boolean, ruid = '') => ({
  '@type': 'MOD.Core.SpriteGUIRendererComponent',
  AnimClipPlayType: 0, EndFrameIndex: 2147483647, ImageRUID: { DataId: ruid }, LocalPosition: { x: 0, y: 0 }, LocalScale: { x: 1, y: 1 },
  OverrideSorting: false, PlayRate: 1, PreserveSprite: 0, StartFrameIndex: 0, Color: rgba(color),
  DropShadow: false, DropShadowAngle: 30, DropShadowColor: rgba([0, 0, 0, 0.72]), DropShadowDistance: 32,
  FillAmount: 1, FillCenter: true, FillClockWise: true, FillMethod: 0, FillOrigin: 0, FlipX: false, FlipY: false,
  FrameColumn: 1, FrameRate: 0, FrameRow: 1, Outline: false, OutlineColor: rgba([0, 0, 0, 1]), OutlineWidth: 3,
  RaycastTarget: raycast, Type: ruid ? 0 : 1, Enable: true,
});

const button = () => ({
  '@type': 'MOD.Core.ButtonComponent',
  Colors: {
    NormalColor: rgba([1, 1, 1, 1]), HighlightedColor: rgba([0.85, 0.9, 1, 1]), PressedColor: rgba([0.65, 0.7, 0.8, 1]),
    SelectedColor: rgba([1, 1, 1, 1]), DisabledColor: rgba([0.78, 0.78, 0.78, 0.5]), ColorMultiplier: 1, FadeDuration: 0.1,
  },
  ImageRUIDs: { HighlightedSprite: null, PressedSprite: null, SelectedSprite: null, DisabledSprite: null },
  KeyCode: 0, OverrideSorting: false, Transition: 1, Enable: true,
});

const text = (o: Opts) => ({
  '@type': 'MOD.Core.TextComponent',
  Alignment: o.align ?? 4, Bold: o.bold ?? false, DropShadow: false, DropShadowAngle: 30, DropShadowColor: rgba([0, 0, 0, 0.72]),
  DropShadowDistance: 32, Font: 0, FontColor: rgba(o.fontColor ?? [1, 1, 1, 1]), FontSize: o.fontSize ?? 22, MaxSize: 40, MinSize: 10,
  OutlineColor: rgba(o.outline ? [0.08, 0.08, 0.1, 1] : [0.7, 0.7, 0.7, 1]), OutlineDistance: { x: 1, y: -1 }, OutlineWidth: 1, Overflow: 0, OverrideSorting: false,
  Padding: { left: 0, right: 0, top: 0, bottom: 0 }, SizeFit: false, Text: o.text ?? '', UseOutLine: o.outline ?? false, Enable: true,
});

/** 엔티티 하나를 더한다. path 는 /ui/GameUI 아래의 경로다(예: Panel/Row1/Text). */
function add(path: string, box: Box, o: Opts = {}): void {
  const full = `/ui/GameUI/${path}`;
  const parent = full.slice(0, full.lastIndexOf('/'));
  const order = orders.get(parent) ?? 0;
  orders.set(parent, order + 1);
  const hasText = o.text !== undefined;
  const model = o.button ? ['UIButton', 'uibutton'] : hasText ? ['UIText', 'uitext'] : ['UISprite', 'uisprite'];
  const components: { '@type': string }[] = [transform(box, o.growFromLeft ?? false, o.growUp ?? false), sprite(o.color ?? (o.ruid ? [1, 1, 1, 1] : [0, 0, 0, 0]), !o.passive && (o.button === true || (!hasText && (o.color !== undefined || o.ruid !== undefined))), o.ruid)];
  if (o.avatar) {
    components.push({ '@type': 'MOD.Core.CostumeManagerComponent', Enable: true } as { '@type': string },
      { '@type': 'MOD.Core.AvatarGUIRendererComponent', Color: rgba([1, 1, 1, 1]), PlayRate: 1, PreserveAvatar: 1, RaycastTarget: false, Enable: true } as { '@type': string });
  }
  if (o.button) components.push(button());
  if (o.touch) components.push({ '@type': 'MOD.Core.UITouchReceiveComponent', Enable: true } as { '@type': string });
  if (hasText) components.push(text(o));
  entities.push({
    id: idOf(full), path: full, componentNames: components.map((c) => c['@type']).join(','),
    jsonString: {
      name: full.slice(full.lastIndexOf('/') + 1), path: full, nameEditable: true, enable: o.enable ?? true, visible: true, localize: false,
      displayOrder: order, pathConstraints: '/'.repeat(full.split('/').length - 1), revision: 0,
      origin: { type: 'Model', entry_id: model[0], sub_entity_id: null, root_entity_id: null, replaced_model_id: null },
      modelId: model[1], '@components': components, '@version': 1,
    },
  });
}

// ---------- 그림 자원 ----------
// 넥슨이 MSW 리소스 저장소로 제공하는 메이플스토리 원본 UI 스프라이트다(공개 리소스 검색 API 로 찾았다. docs/adr/0015 참고).
// 저장소에 있는 것은 기능별 창의 조각이라, 글자가 박혀 있지 않은 것만 골라 썼다.
const R = {
  window: '6ed323ede8c24a32bc70736ba7fc750d',   // ui/uiwindow7.img AccessoryAugment/Augment/backgrnd (464x332) 어두운 틀 + 흰 본문
  mesoBox: '894cf57f3e0f4351b5df387290929e68',  // ui/uiwindow2.img Shop2/mesoBox (112x16) 메소 칸
  button: '0475a7004a5547a3af34d6e4cac81d76',   // ui/uiwindow4.img characterPreset/button:preset1 (80x20) 글자 없는 버튼
  track: '8f7a034b30f64b15b4ade730aa1214c4',    // ui/uiwindowevent.img glory_lef/base (92x16) 어두운 칸
  narrow: 'cb59d5d32767404fb1803305a54c40ea',   // ui/uiwindow4.img Equip/CoordiPreset/backgrnd (236x356) 장비창 계열의 좁은 틀
  tabOff: '0d2ef0f2be7846d9a1d69e95e871cd3e',   // ui/uiwindow4.img characterPreset/button:preset1/disabled (80x20) 꺼진 탭
  orange: '0eae25782610411cb7dbd1eab236896f',   // ui/uiwindow7.img MobHPRatioInfo/mob/8880909/backgrnd (40x20) 주황 칸
  green: '675f5e0a99f44d0b971c9452fc234ff2',    // ui/uiwindow4.img AbilitySetting/BtAbility/legendary (232x20) 초록 칸
  skillPoint: '1700d53160134848b70bd75192d0b3c5', // ui/uiwindow2.img SkillEx/main/skillPoint (100x20) SKILL POINT 칸
  close: 'de1f1f756096440b9068c91c7edb691f',    // ui/uiwindowevent.img 2023midnightParty/button:close (24x24) 닫기
  // 상태 바 버튼의 그림. 모두 아이템 아이콘이다.
  iconMarket: 'ee54373fe3ae46cdaa922b229f1b3f55',  // item/cash/0520.img 05200002 메소 주머니
  iconMail: '0c14d258825f4f9f9dba4f2bfe4cd5bc',    // item/etc/0403.img 편지 봉투
  iconRanking: '8a113217a8554205a99b87e9dfdee56d', // item/etc/0400.img 04000038 우승컵
  iconChannel: '1519a35e36f9476ab95d801a88ec0db2', // item/install/030155.img 03015567 지구
  iconEquip: '265cc78237e34859ae16bb96b0001335',   // item/consume/0263.img 02633212 투구
  iconBag: '617b8c926c164cb1892f69f86673a2f6',     // item/etc/0433.img 04330016 가방
  iconSkill: 'de50476474584842b6cb9590fa46436a',   // item/etc/0403.img 04031508 책
  iconQuest: '03368c9282a443539ba9055311ab9f45',   // item/consume/0204.img 두루마리
  iconParty: '7509d786422e4ec8889264a772b83c4d',   // item/install/03018.img 03018862 두 사람
};

// ---------- 색 ----------
const HEADER: Color = [0.04, 0.05, 0.04, 1];
const ROW: Color = [0.87, 0.9, 0.94, 1];
const ORANGE: Color = [0.82, 0.45, 0.16, 1];
const GREY: Color = [0.72, 0.76, 0.8, 1];
const WHITE: Color = [1, 1, 1, 1];
const SLOT: Color = [0.74, 0.79, 0.85, 1];
const DARK: Color = [0.19, 0.23, 0.28, 1];
const SELECT: Color = [1, 0.9, 0.55, 1];
const INK: Color = [0.13, 0.15, 0.2, 1];
const DIM: Color = [0.38, 0.42, 0.5, 1];
const GOLD: Color = [1, 0.85, 0.35, 1];
const CELL: Color = [0.79, 0.79, 0.79, 1];   // 목록 한 줄과 빈 장비 칸의 회색
const TILE: Color = [0.95, 0.95, 0.95, 1];   // 아이템 그림이 놓이는 밝은 칸
const LINE: Color = [1, 0.6, 0.1, 1];        // 탭 아래의 주황 줄
const MUTED: Color = [0.55, 0.55, 0.55, 1];
const LIME: Color = [0.72, 0.9, 0.1, 1];

// ---------- 뿌리 ----------
const rootId = idOf('/ui/GameUI');
entities.push({
  id: rootId, path: '/ui/GameUI', componentNames: 'MOD.Core.UITransformComponent,MOD.Core.UIGroupComponent,MOD.Core.CanvasGroupComponent',
  jsonString: {
    name: 'GameUI', path: '/ui/GameUI', nameEditable: true, enable: true, visible: true, localize: false, displayOrder: 3, pathConstraints: '//', revision: 0,
    origin: { type: 'Model', entry_id: 'UIGroup', sub_entity_id: null, root_entity_id: null, replaced_model_id: null }, modelId: 'uigroup',
    '@components': [
      {
        '@type': 'MOD.Core.UITransformComponent', AlignmentOption: 15, AnchorsMax: { x: 1, y: 1 }, AnchorsMin: { x: 0, y: 0 }, MobileOnly: false,
        OffsetMax: { x: 0, y: 0 }, OffsetMin: { x: 0, y: 0 }, Pivot: { x: 0.5, y: 0.5 }, RectSize: { x: 1920, y: 1080 }, UIMode: 1,
        UIScale: { x: 1, y: 1, z: 1 }, UIVersion: 2, anchoredPosition: { x: 0, y: 0 }, Rotation: { x: 0, y: 0, z: 0 }, Position: { x: 0, y: 0, z: 0 },
        QuaternionRotation: { x: 0, y: 0, z: 0, w: 1 }, Scale: { x: 1, y: 1, z: 1 }, ZRotation: 0, Enable: true,
      },
      { '@type': 'MOD.Core.UIGroupComponent', DefaultShow: true, GroupOrder: 3, GroupType: 1, Enable: true },
      { '@type': 'MOD.Core.CanvasGroupComponent', BlocksRaycasts: true, GroupAlpha: 1, Interactable: true, Enable: true },
    ],
    '@version': 1,
  },
});

// 구성은 메이플스타의 화면을 보고 맞췄다: 아래 상태 바(레벨, HP/MP 와 경험치 두 줄, 메뉴 두 줄, 퀵슬롯), 좁은 장비·아이템·스킬 창, 두 쪽짜리 상점, 화면 전체를 덮는 거래소.
// 그림은 위 R 의 원본 스프라이트를 쓴다.

// ---------- 아래: 상태 바 ----------
// 메이플스타의 하단 바와 같은 구성이다. 은색 바탕의 왼쪽에 알림 줄과 레벨 칸, HP/MP/EXP 막대,
// 가운데에 큰 버튼 4개와 그 위의 작은 버튼 5개, 오른쪽 끝에 4칸 두 줄의 퀵슬롯이 있다.
// 저장소에 글자 없는 버튼 그림이 없어서, 색 띠를 여러 겹 쌓아 윤기 있는 둥근 버튼을 만든다.
const mix = (a: Color, b: Color, t: number): Color => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
/** 위에서 아래로 색이 변하는 띠. 모서리를 한 단계 깎으려면 cut 을 준다. */
function bands(path: string, w: number, h: number, colors: Color[], cut = 0): void {
  const step = h / colors.length;
  colors.forEach((color, i) => {
    const edge = i === 0 || i === colors.length - 1;
    add(`${path}/Band${i + 1}`, { x: 0, y: h / 2 - step * (i + 0.5), w: edge ? w - cut : w, h: step }, { color, passive: true });
  });
}
/** 모서리를 깎은 네모. */
function round(path: string, box: Box, color: Color, o: Opts = {}): void {
  add(path, { ...box, w: box.w - 4 }, { ...o, color });
  add(`${path}/Side`, { x: 0, y: 0, w: box.w, h: box.h - 4 }, { color, passive: true });
}
/** 윤기 있는 버튼. 위쪽 절반은 밝고 아래쪽 절반은 진하다. */
function glossy(path: string, box: Box, light: Color, deep: Color): void {
  round(path, box, mix(deep, [0, 0, 0, 1], 0.45), { text: '', button: true });
  const n = 8;
  bands(path, box.w - 4, box.h - 4, Array.from({ length: n }, (_, i) => (i < n / 2 ? mix([1, 1, 1, 1], light, 0.55 + i * 0.12) : mix(deep, light, (i - n / 2) * 0.14))), 4);
}

add('Hud', { x: 0, y: -482, w: 1920, h: 116 }, { color: [0.72, 0.73, 0.75, 1] });
bands('Hud', 1920, 116, [[0.42, 0.43, 0.46, 1], ...Array.from({ length: 28 }, (_, i): Color => mix([0.93, 0.94, 0.95, 1], [0.62, 0.63, 0.66, 1], i / 27))]);
round('Hud/Notice', { x: -431, y: 32, w: 1044, h: 38 }, [0.2, 0.21, 0.24, 1]);
add('Hud/Unsent', { x: -431, y: 32, w: 1012, h: 32 }, { text: '', fontSize: 17, align: 3, fontColor: [0.86, 0.88, 0.9, 1] });
round('Hud/LevelBox', { x: -741, y: -22, w: 424, h: 62 }, [0.09, 0.09, 0.1, 1]);
round('Hud/LevelTile', { x: -870, y: -22, w: 154, h: 54 }, [0.02, 0.02, 0.03, 1]);
add('Hud/Level', { x: -870, y: -22, w: 150, h: 50 }, { text: '접속 중', fontSize: 29, bold: true, fontColor: GOLD });
add('Hud/Job', { x: -658, y: -9, w: 240, h: 26 }, { text: '', fontSize: 18, bold: true, align: 3, fontColor: GOLD });
add('Hud/Name', { x: -658, y: -35, w: 240, h: 26 }, { text: '...', fontSize: 19, bold: true, align: 3 });
// HP 와 MP 는 윗줄, 경험치는 아랫줄이다. 막대의 길이(폭 - 6)는 GameClient 의 DrawHud 와 같아야 한다.
const gauges: [string, string, number, number, number, number, Color][] = [
  ['Hp', 'HP', -497, -344, -7, 256, [0.88, 0.1, 0.32, 1]], ['Mp', 'MP', -188, -35.5, -7, 253, [0.2, 0.66, 0.95, 1]], ['Exp', 'EXP', -497, -190.5, -38, 563, [0.6, 0.83, 0.08, 1]],
];
for (const [name, label, lx, x, y, w, fill] of gauges) {
  add(`Hud/${name}Label`, { x: lx, y, w: 48, h: 26 }, { text: label, fontSize: 18, bold: true, fontColor: [0.24, 0.25, 0.29, 1] });
  round(`Hud/${name}Back`, { x, y, w, h: 27 }, [0.24, 0.25, 0.28, 1]);
  add(`Hud/${name}Back/Fill`, { x: -(w - 6) / 2, y: 0, w: w - 6, h: 21 }, { color: fill, growFromLeft: true, passive: true });
  add(`Hud/${name}Back/Shine`, { x: 0, y: 5, w: w - 6, h: 9 }, { color: [1, 1, 1, 0.22], passive: true });
  add(`Hud/${name}Text`, { x: x - 6, y, w: w - 20, h: 26 }, { text: '', fontSize: 16, bold: true, align: 5, outline: true });
}

// ---------- 상태 바 안: 메뉴 두 줄과 퀵슬롯 ----------
// 윗줄은 자주 여는 창(단축키 E I K Q P), 아랫줄은 마을 기능이다.
add('Menu', { x: 0, y: -482, w: 10, h: 10 }, {});
([['Equip', '장비', R.iconEquip], ['Bag', '아이템', R.iconBag], ['Skill', '스킬', R.iconSkill], ['Quest', '퀘스트', R.iconQuest], ['Party', '파티', R.iconParty]] as const).forEach(([name, label, icon], i) => {
  glossy(`Menu/${name}`, { x: 165 + i * 117.4, y: 32, w: 112, h: 38 }, [0.72, 0.88, 0.2, 1], [0.44, 0.68, 0.06, 1]);
  add(`Menu/${name}/Icon`, { x: -34, y: 0, w: 28, h: 28 }, { ruid: icon, passive: true });
  add(`Menu/${name}/Label`, { x: 17, y: 0, w: 72, h: 30 }, { text: label, fontSize: 17, bold: true, outline: true });
});
([['Market', '거래소', R.iconMarket], ['Mail', '우편함', R.iconMail], ['Ranking', '랭킹', R.iconRanking], ['Channel', '채널', R.iconChannel]] as const).forEach(([name, label, icon], i) => {
  if (i === 0) glossy(`Menu/${name}`, { x: 180 + i * 146.5, y: -22, w: 142, h: 62 }, [0.95, 0.35, 0.45, 1], [0.76, 0.06, 0.2, 1]);
  else glossy(`Menu/${name}`, { x: 180 + i * 146.5, y: -22, w: 142, h: 62 }, [0.35, 0.72, 0.93, 1], [0.06, 0.45, 0.75, 1]);
  add(`Menu/${name}/Icon`, { x: 0, y: 9, w: 36, h: 36 }, { ruid: icon, passive: true });
  add(`Menu/${name}/Label`, { x: 0, y: -18, w: 134, h: 24 }, { text: label, fontSize: 18, bold: true, outline: true });
});
// 시험용 버튼. 서버가 DebugActions 를 켰을 때만 보인다.
add('Menu/Hunt', { x: 60, y: 84, w: 180, h: 36 }, { color: ORANGE, text: '사냥 (시험)', fontSize: 17, bold: true, button: true, enable: false });
add('Menu/Boss', { x: 230, y: 84, w: 150, h: 36 }, { color: ORANGE, text: '보스 (시험)', fontSize: 17, bold: true, button: true, enable: false });
// 칸의 그림과 수량은 GameClient 가 채운다. 왼쪽 위의 글자는 누르는 키다. 여덟째 칸은 비어 있다.
add('Quick', { x: 828, y: -476, w: 10, h: 10 }, {});
round('Quick/Back', { x: 0, y: 0, w: 262, h: 128 }, [0.17, 0.18, 0.21, 1]);
['Ctrl', '1', '2', '3', '4', '5', 'Z', ''].forEach((label, i) => {
  const slot = `Quick/Slot${i + 1}`, box = { x: -94.5 + (i % 4) * 63, y: 30.5 - Math.floor(i / 4) * 61, w: 59, h: 57 };
  round(slot, box, [0.86, 0.87, 0.89, 1], label === '' ? {} : { text: '', button: true });
  if (label === '') return;
  add(`${slot}/Icon`, { x: 0, y: -1, w: 44, h: 44 }, { color: [1, 1, 1, 0], passive: true });
  add(`${slot}/Key`, { x: 1, y: 19, w: 53, h: 18 }, { text: label, fontSize: 14, bold: true, align: 3, outline: true });
  add(`${slot}/Count`, { x: 0, y: -18, w: 53, h: 20 }, { text: '', fontSize: 16, bold: true, align: 5, outline: true });
});

// ---------- 왼쪽 위: 맵 이름과 파티, 위 가운데: 보스 체력, 오른쪽 아래: 획득 기록 ----------
add('MapBox', { x: -500, y: 490, w: 280, h: 44 }, { ruid: R.track });
add('MapBox/Text', { x: 0, y: 0, w: 260, h: 36 }, { text: '', fontSize: 20, bold: true });
for (let i = 1; i <= 6; i++) {
  const m = `Member${i}`;
  add(m, { x: -840, y: 370 - (i - 1) * 46, w: 200, h: 42 }, { color: [0.05, 0.07, 0.1, 0.7], enable: false });
  add(`${m}/Name`, { x: 0, y: 8, w: 184, h: 22 }, { text: '', fontSize: 15, bold: true, align: 3 });
  add(`${m}/Fill`, { x: -92, y: -11, w: 184, h: 10 }, { color: [0.86, 0.16, 0.2, 1], growFromLeft: true, passive: true });
}
add('BossBar', { x: 60, y: 470, w: 720, h: 64 }, { color: [0.05, 0.07, 0.1, 0.8], enable: false });
add('BossBar/Name', { x: 0, y: 15, w: 680, h: 26 }, { text: '', fontSize: 20, bold: true, fontColor: GOLD });
add('BossBar/Back', { x: 0, y: -13, w: 680, h: 22 }, { color: [0.2, 0.05, 0.06, 1] });
add('BossBar/Back/Fill', { x: -340, y: 0, w: 680, h: 22 }, { color: [0.86, 0.16, 0.2, 1], growFromLeft: true, passive: true });
add('Log', { x: 700, y: -326, w: 480, h: 150 }, { text: '', fontSize: 18, align: 5, outline: true });

// ---------- 가운데: 창 ----------
// Panel 은 창을 모아 두는 자리일 뿐이고, 틀은 창마다 다르다.
//   넓은 틀(Frame)   퀘스트, 파티, 우편함, 랭킹, 채널, 주문서 강화
//   좁은 틀          장비, 능력치, 아이템, 스킬, 상점(두 쪽)
//   화면 전체        거래소
add('Panel', { x: 0, y: 60, w: 10, h: 10 }, {});

// 틀 그림의 머리줄에는 원래 창의 영문 제목이 박혀 있어서, 그 자리를 어두운 띠로 덮고 우리 제목을 쓴다.
/** 좁은 틀. 안쪽에 쓸 수 있는 범위를 돌려준다(틀의 가운데가 0, 0). */
function narrow(path: string, box: Box, title: string, close: boolean, enable = true) {
  const kx = box.w / 236, ky = box.h / 356;
  add(path, { x: box.x, y: box.y, w: 10, h: 10 }, { enable });
  add(`${path}/Frame`, { x: 0, y: 0, w: box.w, h: box.h }, { ruid: R.narrow });
  add(`${path}/Bar`, { x: 0, y: box.h / 2 - 11.5 * ky, w: box.w * 0.62, h: 13 * ky }, { color: [0.06, 0.06, 0.07, 1] });
  add(`${path}/Title`, { x: 0, y: box.h / 2 - 11.5 * ky, w: box.w * 0.62, h: 28 }, { text: title, fontSize: 17, bold: true, fontColor: GOLD });
  if (close) add(`${path}/Close`, { x: box.w / 2 - 14 * kx, y: box.h / 2 - 11.5 * ky, w: 24, h: 24 }, { ruid: R.close, text: '', button: true });
  return { top: box.h / 2 - 20 * ky, foot: box.h / 2 - 304 * ky, bottom: box.h / 2 - 346 * ky, left: -box.w / 2 + 6 * kx, right: box.w / 2 - 7 * kx };
}

/** 세로 스크롤바. 위아래 단추와 그 사이의 길, 길 위의 손잡이다. 움직임은 GameClient 의 FitScroll 이 맡는다. */
function scrollBar(path: string, x: number, top: number, bottom: number): void {
  const w = 24, h = top - bottom;
  add(path, { x, y: (top + bottom) / 2, w: 10, h: 10 }, {});
  add(`${path}/Track`, { x: 0, y: 0, w, h: h - 2 * w - 4 }, { color: [0.8, 0.81, 0.83, 1], touch: true });
  round(`${path}/Track/Thumb`, { x: 0, y: 0, w: w - 2, h: 48 }, [0.47, 0.5, 0.56, 1], { passive: true });
  add(`${path}/Track/Thumb/Face`, { x: 0, y: 0, w: w - 6, h: 44 }, { color: [0.93, 0.94, 0.96, 1], passive: true });
  for (let i = -1; i <= 1; i++) add(`${path}/Track/Thumb/Grip${i + 2}`, { x: 0, y: i * 5, w: 10, h: 2 }, { color: [0.55, 0.58, 0.64, 1], passive: true });
  (['Up', 'Down'] as const).forEach((name, i) => {
    round(`${path}/${name}`, { x: 0, y: (i === 0 ? 1 : -1) * (h / 2 - w / 2), w, h: w }, [0.47, 0.5, 0.56, 1], { text: '', button: true });
    add(`${path}/${name}/Face`, { x: 0, y: 0, w: w - 4, h: w - 4 }, { color: [0.93, 0.94, 0.96, 1], passive: true });
    add(`${path}/${name}/Arrow`, { x: 0, y: 0, w, h: w }, { text: i === 0 ? '▲' : '▼', fontSize: 12, bold: true, fontColor: [0.3, 0.33, 0.4, 1] });
  });
}

add('Panel/Frame', { x: 0, y: 0, w: 908, h: 608 }, { ruid: R.window });
add('Panel/Bar', { x: 0, y: 281, w: 240, h: 24 }, { color: HEADER });
add('Panel/Title', { x: 0, y: 281, w: 236, h: 26 }, { text: '', fontSize: 19, bold: true, fontColor: GOLD });
add('Panel/Close', { x: 424, y: 286, w: 26, h: 26 }, { ruid: R.close, text: '', button: true });
add('Panel/Hint', { x: 0, y: 236, w: 840, h: 30 }, { text: '', fontSize: 17, align: 3, fontColor: DIM });
// 줄은 카드 모양이다: 왼쪽에 그림 칸, 그 옆에 이름(굵게)과 설명(작게), 오른쪽에 버튼.
for (let i = 1; i <= 6; i++) {
  const row = `Panel/Row${i}`;
  add(row, { x: 0, y: 182 - (i - 1) * 70, w: 852, h: 64 }, { color: ROW });
  add(`${row}/Slot`, { x: -390, y: 0, w: 56, h: 56 }, { color: SLOT, passive: true });
  add(`${row}/Icon`, { x: -390, y: 0, w: 44, h: 44 }, { color: [1, 1, 1, 0], passive: true });
  add(`${row}/Text`, { x: -76, y: 13, w: 540, h: 28 }, { text: '', fontSize: 20, bold: true, align: 3, fontColor: INK });
  add(`${row}/Sub`, { x: -76, y: -14, w: 540, h: 24 }, { text: '', fontSize: 16, align: 3, fontColor: DIM });
  add(`${row}/Gauge`, { x: 290, y: 0, w: 250, h: 26 }, { color: SLOT, enable: false });
  add(`${row}/Gauge/Fill`, { x: -125, y: 0, w: 250, h: 26 }, { color: [0.25, 0.72, 0.42, 1], growFromLeft: true, passive: true });
  add(`${row}/Gauge/Text`, { x: 0, y: 0, w: 246, h: 24 }, { text: '', fontSize: 15, bold: true, fontColor: INK });
  add(`${row}/BtnA`, { x: 246, y: 0, w: 108, h: 36 }, { ruid: R.button, color: GREY, text: '', fontSize: 17, bold: true, button: true });
  add(`${row}/BtnB`, { x: 362, y: 0, w: 112, h: 36 }, { ruid: R.button, text: '', fontSize: 17, bold: true, button: true });
}
for (let i = 1; i <= 3; i++) {
  add(`Panel/Foot${i}`, { x: -346 + (i - 1) * 170, y: -254, w: 160, h: 38 }, { ruid: i === 1 ? R.orange : R.button, text: '', fontSize: 19, bold: true, button: true });
}

// ---------- 아이템 창 ----------
// 종류 탭 5개와 4칸짜리 격자. 8줄이 보이고 나머지는 오른쪽 스크롤바로 내려 본다. 칸을 누르면 오른쪽에 설명 창(Tip)이 뜬다.
const bag = narrow('Panel/Grid', { x: 44, y: 0, w: 352, h: 682 }, '아이템', true, false);
['장비', '소비', '기타', '설치', '캐시'].forEach((label, i) => {
  add(`Panel/Grid/Tab${i + 1}`, { x: -132 + i * 66, y: bag.top - 17, w: 63, h: 30 }, { ruid: R.tabOff, text: label, fontSize: 16, bold: true, button: true });
});
add('Panel/Grid/Line', { x: 0, y: bag.top - 34, w: 331, h: 4 }, { color: LINE });
for (let i = 0; i < 32; i++) {
  const slot = `Panel/Grid/Slot${i + 1}`;
  add(slot, { x: -128 + (i % 4) * 74, y: bag.top - 68 - Math.floor(i / 4) * 63, w: 70, h: 59 }, { color: [0.88, 0.88, 0.88, 1], text: '', button: true });
  add(`${slot}/Icon`, { x: 0, y: 2, w: 46, h: 46 }, { color: [1, 1, 1, 0], passive: true });
  add(`${slot}/Count`, { x: 1, y: -19, w: 62, h: 20 }, { text: '', fontSize: 16, bold: true, align: 5, fontColor: INK });
}
add('Panel/Grid/MesoBox', { x: 0, y: (bag.foot + bag.bottom) / 2, w: 270, h: 38 }, { ruid: R.mesoBox });
add('Panel/Grid/Meso', { x: 14, y: (bag.foot + bag.bottom) / 2, w: 216, h: 32 }, { text: '', fontSize: 19, bold: true, align: 5, fontColor: INK });
scrollBar('Panel/Grid/Scroll', 148, bag.top - 38.5, bag.top - 538.5);

// ---------- 아이템 설명 창 (장비 창과 아이템 창이 같이 쓴다) ----------
// 반투명한 남색 바탕에 이름, 그림, 요구 레벨, 직업, 성능의 순서로 적는다.
const TIP: Color = [0.1, 0.25, 0.42, 0.95];
add('Panel/Tip', { x: 432, y: 110, w: 10, h: 10 }, { enable: false });
add('Panel/Tip/Edge', { x: 0, y: 0, w: 400, h: 464 }, { color: [0.62, 0.74, 0.86, 0.95] });
add('Panel/Tip/Back', { x: 0, y: 0, w: 394, h: 458 }, { color: TIP });
add('Panel/Tip/Name', { x: 0, y: 198, w: 370, h: 40 }, { text: '', fontSize: 22, bold: true, fontColor: [0.62, 0.86, 1, 1] });
add('Panel/Tip/Tile', { x: -122, y: 104, w: 112, h: 112 }, { color: [0.86, 0.88, 0.9, 1] });
add('Panel/Tip/Icon', { x: -122, y: 104, w: 84, h: 84 }, { color: [1, 1, 1, 0], passive: true });
add('Panel/Tip/Req', { x: 66, y: 104, w: 230, h: 124 }, { text: '', fontSize: 17, bold: true, align: 3 });
add('Panel/Tip/Jobs', { x: 0, y: 22, w: 370, h: 28 }, { text: '', fontSize: 16, bold: true });
add('Panel/Tip/Line', { x: 0, y: 2, w: 376, h: 2 }, { color: WHITE });
add('Panel/Tip/Body', { x: 0, y: -80, w: 356, h: 150 }, { text: '', fontSize: 18, align: 3 });
for (let i = 1; i <= 3; i++) add(`Panel/Tip/Act${i}`, { x: -127 + (i - 1) * 127, y: -196, w: 120, h: 40 }, { ruid: i === 1 ? R.orange : R.button, text: '', fontSize: 17, bold: true, button: true });

// ---------- 장비 창 ----------
// 5칸 7줄. 칸의 자리와 영문 이름은 원래 장비 창을 따랐다. 가운데 위쪽은 비워 두고 내 캐릭터를 세운다.
const equip = narrow('Panel/Equip', { x: -330, y: 0, w: 452, h: 682 }, '장비', true, false);
add('Panel/Equip/Tab', { x: equip.left + 46, y: equip.top - 17, w: 86, h: 32 }, { ruid: R.orange, text: '장비', fontSize: 17, bold: true });
add('Panel/Equip/Line', { x: 0, y: equip.top - 34, w: 426, h: 4 }, { color: LINE });
const LABEL: Color = [0.6, 0.6, 0.6, 1];
const cells: [string, string, number, number][] = [
  ['', 'BADGE', 0, 0], ['cap', 'CAP', 1, 0], ['', 'EMBLEM', 3, 0], ['', 'HEART', 4, 0],
  ['', 'MEDAL', 0, 1], ['face', 'FOREHEAD', 1, 1], ['', 'RING', 3, 1], ['', 'RING', 4, 1],
  ['', 'POCKET', 0, 2], ['', 'EYE ACC', 1, 2], ['ear', 'EAR ACC', 3, 2], ['', 'SHOULDER', 4, 2],
  ['cape', 'MANTLE', 0, 3], ['coat', 'CLOTHES', 1, 3], ['', 'PENDANT', 2, 3], ['shield', 'SHIELD', 3, 3], ['weapon', 'WEAPON', 4, 3],
  ['glove', 'GLOVES', 0, 4], ['pants', 'PANTS', 1, 4], ['', 'BELT', 2, 4], ['', 'RING', 3, 4], ['', 'RING', 4, 4],
  ['shoes', 'SHOES', 2, 5], ['', 'PET', 4, 5], ['', 'TAMING MOB', 0, 6], ['', 'SADDLE', 1, 6], ['', 'MOB EQUIP', 2, 6],
];
for (const [key, label, col, row] of cells) {
  const slot = `Panel/Equip/${key || `Cell${col}${row}`}`;
  const usable = key === 'weapon' || key === 'cap';
  add(slot, { x: -170 + col * 85, y: equip.top - 72 - row * 71, w: 82, h: 68 }, { color: CELL, ...(usable ? { text: '', button: true } : {}) });
  add(`${slot}/Label`, { x: 0, y: 22, w: 76, h: 18 }, { text: label, fontSize: 11, bold: true, align: 3, fontColor: LABEL });
  if (usable) add(`${slot}/Icon`, { x: 0, y: -2, w: 56, h: 56 }, { color: [1, 1, 1, 0], passive: true });
}
add('Panel/Equip/Avatar', { x: 0, y: equip.top - 150, w: 130, h: 150 }, { avatar: true });
add('Panel/Equip/Name', { x: 0, y: equip.top - 232, w: 120, h: 24 }, { text: '', fontSize: 14, bold: true, fontColor: INK });
add('Panel/Equip/Choose', { x: 116, y: (equip.foot + equip.bottom) / 2, w: 180, h: 40 }, { ruid: R.orange, text: '장비 고르기', fontSize: 18, bold: true, button: true });
add('Panel/Equip/Foot', { x: -100, y: (equip.foot + equip.bottom) / 2, w: 210, h: 40 }, { text: '칸을 누르면 설명이 보입니다', fontSize: 14, fontColor: DIM });

// 능력치 창. 장비 창 오른쪽에 붙는다.
const stat = narrow('Panel/Stat', { x: 62, y: 101, w: 316, h: 480 }, '능력치', false, false);
for (let i = 1; i <= 9; i++) {
  const row = `Panel/Stat/Stat${i}`;
  add(row, { x: 0, y: stat.top - 24 - (i - 1) * 42, w: 290, h: 38 }, { color: CELL });
  add(`${row}/Tag`, { x: -92, y: 0, w: 102, h: 34 }, { color: i <= 4 ? [0.55, 0.72, 0.1, 1] : [0.45, 0.48, 0.53, 1] });
  add(`${row}/Name`, { x: -92, y: 0, w: 100, h: 30 }, { text: '', fontSize: 15, bold: true });
  add(`${row}/Box`, { x: 52, y: 0, w: 180, h: 34 }, { color: WHITE });
  add(`${row}/Value`, { x: 50, y: 0, w: 166, h: 30 }, { text: '', fontSize: 17, bold: true, align: 5, fontColor: INK });
}

// ---------- 스킬 창 ----------
const skill = narrow('Panel/Skill', { x: 0, y: 0, w: 430, h: 620 }, '스킬', true, false);
add('Panel/Skill/Head', { x: 0, y: skill.top - 38, w: 402, h: 66 }, { color: [0.13, 0.5, 0.68, 1] });
add('Panel/Skill/Head/Shine', { x: 0, y: 16, w: 398, h: 30 }, { color: [0.2, 0.6, 0.78, 1] });
add('Panel/Skill/Head/Tile', { x: -164, y: 0, w: 54, h: 54 }, { color: TILE });
add('Panel/Skill/Head/Icon', { x: -164, y: 0, w: 44, h: 44 }, { color: [1, 1, 1, 0], passive: true });
add('Panel/Skill/Head/Text', { x: 30, y: 0, w: 320, h: 40 }, { text: '', fontSize: 22, bold: true });
for (let i = 1; i <= 4; i++) {
  const row = `Panel/Skill/Row${i}`;
  add(row, { x: 0, y: skill.top - 114 - (i - 1) * 78, w: 402, h: 72 }, { color: TILE });
  add(`${row}/Icon`, { x: -164, y: 0, w: 56, h: 56 }, { color: [1, 1, 1, 0], passive: true });
  add(`${row}/Cell`, { x: 35, y: 0, w: 328, h: 68 }, { color: CELL });
  add(`${row}/Line`, { x: 35, y: 0, w: 318, h: 1 }, { color: MUTED });
  add(`${row}/Name`, { x: 26, y: 17, w: 300, h: 28 }, { text: '', fontSize: 18, bold: true, align: 3, fontColor: INK });
  add(`${row}/Note`, { x: 6, y: -17, w: 260, h: 28 }, { text: '', fontSize: 15, align: 3, fontColor: INK });
  add(`${row}/Up`, { x: 178, y: -17, w: 30, h: 28 }, { ruid: R.green, text: '+', fontSize: 22, bold: true, button: true });
}
add('Panel/Skill/Hint', { x: 0, y: skill.foot + 40, w: 390, h: 60 }, { text: '', fontSize: 15, fontColor: DIM });
add('Panel/Skill/Point', { x: 84, y: (skill.foot + skill.bottom) / 2, w: 230, h: 46 }, { ruid: R.skillPoint, color: [0.75, 0.75, 0.78, 1] });
add('Panel/Skill/PointText', { x: 161, y: (skill.foot + skill.bottom) / 2, w: 54, h: 30 }, { text: '', fontSize: 19, bold: true, fontColor: INK });

// ---------- 상점 ----------
// 왼쪽은 상인의 물건, 오른쪽은 내 가방. 줄을 눌러 고르고 위의 버튼으로 사고판다.
add('Panel/Shop', { x: 0, y: 0, w: 10, h: 10 }, { enable: false });
(['Buy', 'Own'] as const).forEach((side, k) => {
  const root = `Panel/Shop/${side}`;
  const win = narrow(root, { x: k === 0 ? -212 : 212, y: 0, w: 416, h: 650 }, k === 0 ? '잡화 상점' : '내 아이템', k === 1);
  if (k === 0) add(`${root}/Face`, { x: -120, y: win.top - 56, w: 86, h: 100 }, { color: [1, 1, 1, 0], passive: true });
  else add(`${root}/Avatar`, { x: -120, y: win.top - 60, w: 120, h: 130 }, { avatar: true });
  add(`${root}/Split`, { x: -40, y: win.top - 56, w: 1, h: 90 }, { color: CELL });
  add(`${root}/Go`, { x: 80, y: win.top - 34, w: 200, h: 38 }, { ruid: R.orange, text: k === 0 ? '아이템 사기' : '아이템 팔기', fontSize: 17, bold: true, button: true });
  if (k === 0) add(`${root}/Many`, { x: 80, y: win.top - 78, w: 200, h: 38 }, { ruid: R.button, text: '10개 사기', fontSize: 17, bold: true, button: true });
  else {
    add(`${root}/MesoBox`, { x: 80, y: win.top - 78, w: 216, h: 36 }, { ruid: R.mesoBox });
    add(`${root}/Meso`, { x: 90, y: win.top - 78, w: 176, h: 30 }, { text: '', fontSize: 17, bold: true, align: 5, fontColor: INK });
  }
  (k === 0 ? ['전체'] : ['장비', '소비', '기타', '설치', '캐시']).forEach((label, i) => {
    add(`${root}/Tab${i + 1}`, { x: -156 + i * 78, y: win.top - 126, w: 74, h: 30 }, { ruid: k === 0 ? R.orange : R.tabOff, text: label, fontSize: 16, bold: true, button: k === 1 });
  });
  add(`${root}/Line`, { x: 0, y: win.top - 143, w: 390, h: 4 }, { color: LINE });
  for (let i = 1; i <= 5; i++) {
    const row = `${root}/Row${i}`;
    add(row, { x: -14, y: win.top - 180 - (i - 1) * 70, w: 362, h: 66 }, { color: CELL, text: '', button: true });
    add(`${row}/Tile`, { x: -148, y: 0, w: 62, h: 62 }, { color: TILE, passive: true });
    add(`${row}/Icon`, { x: -148, y: 0, w: 48, h: 48 }, { color: [1, 1, 1, 0], passive: true });
    add(`${row}/Line`, { x: 32, y: 0, w: 288, h: 1 }, { color: MUTED, passive: true });
    add(`${row}/Name`, { x: 34, y: 16, w: 284, h: 28 }, { text: '', fontSize: 17, bold: true, align: 3, fontColor: INK });
    add(`${row}/Price`, { x: 34, y: -16, w: 284, h: 28 }, { text: '', fontSize: 16, align: 3, fontColor: INK });
  }
  scrollBar(`${root}/Scroll`, 183, win.top - 147, win.top - 493);
  add(`${root}/Empty`, { x: 0, y: 40, w: 340, h: 40 }, { text: '', fontSize: 16, fontColor: DIM });
  const y = (win.foot + win.bottom) / 2;
  if (k === 1) add(`${root}/Many`, { x: 146, y, w: 104, h: 36 }, { ruid: R.button, text: '모두 팔기', fontSize: 15, bold: true, button: true });
});

// ---------- 거래소 ----------
// 화면 전체를 덮는 어두운 경매장. 탭은 검색, 시세, 판매, 완료이고 검색과 시세는 왼쪽 아이템 목록을 같이 쓴다.
const BOARD: Color = [0.15, 0.15, 0.15, 1], BOX: Color = [0.2, 0.2, 0.2, 1], STRIP: Color = [0.27, 0.27, 0.27, 1], TEAL: Color = [0.13, 0.53, 0.58, 1];
const LIGHT: Color = [0.92, 0.92, 0.92, 1];
const A = 'Panel/Auction';
add(A, { x: 0, y: -60, w: 10, h: 10 }, { enable: false });
add(`${A}/Board`, { x: 0, y: 0, w: 1920, h: 1080 }, { color: BOARD });
add(`${A}/Top`, { x: 0, y: 462, w: 1920, h: 156 }, { color: [0.22, 0.22, 0.22, 1] });
add(`${A}/Title`, { x: -530, y: 494, w: 160, h: 50 }, { text: '거래소', fontSize: 38, bold: true, align: 3, fontColor: LIME });
add(`${A}/Sub`, { x: -330, y: 490, w: 220, h: 36 }, { text: 'MAPLE AUCTION', fontSize: 22, bold: true, align: 3, fontColor: LIGHT });
add(`${A}/Close`, { x: -110, y: 492, w: 170, h: 50 }, { ruid: R.tabOff, text: '나가기 >', fontSize: 21, bold: true, button: true });
add(`${A}/Name`, { x: 230, y: 492, w: 240, h: 40 }, { text: '', fontSize: 21, bold: true, align: 5, fontColor: GOLD });
add(`${A}/MesoBox`, { x: 520, y: 492, w: 300, h: 42 }, { ruid: R.mesoBox });
add(`${A}/Meso`, { x: 536, y: 492, w: 240, h: 36 }, { text: '', fontSize: 21, bold: true, align: 5, fontColor: INK });
['검색', '시세', '판매', '완료'].forEach((label, i) => add(`${A}/Tab${i + 1}`, { x: -585 + i * 390, y: 418, w: 380, h: 60 }, { ruid: R.tabOff, text: label, fontSize: 25, bold: true, button: true }));
add(`${A}/TabLine`, { x: 0, y: 387, w: 1920, h: 3 }, { color: [0.4, 0.4, 0.4, 1] });

// 왼쪽 아이템 목록. 번호의 순서는 GameClient 의 TradeItems 와 같다.
add(`${A}/Side`, { x: -738, y: 0, w: 10, h: 10 }, { enable: false });
let sideRow = 0, sideItem = 0;
for (const [group, count] of [['소비 아이템', 3], ['주문서', 3], ['기타 아이템', 5]] as const) {
  add(`${A}/Side/Group${sideRow}`, { x: 0, y: 346 - sideRow * 58, w: 372, h: 52 }, { color: [0.2, 0.36, 0.47, 1] });
  add(`${A}/Side/Group${sideRow}/Text`, { x: 10, y: 0, w: 330, h: 40 }, { text: group, fontSize: 20, bold: true, align: 3 });
  sideRow++;
  for (let i = 0; i < count; i++) {
    const item = `${A}/Side/Item${++sideItem}`;
    add(item, { x: 0, y: 346 - sideRow * 58, w: 372, h: 52 }, { color: BOX, text: '', button: true });
    add(`${item}/Tile`, { x: -152, y: 0, w: 44, h: 44 }, { color: [0.82, 0.82, 0.82, 1], passive: true });
    add(`${item}/Icon`, { x: -152, y: 0, w: 36, h: 36 }, { color: [1, 1, 1, 0], passive: true });
    add(`${item}/Name`, { x: 26, y: 0, w: 290, h: 40 }, { text: '', fontSize: 17, bold: true, align: 3, fontColor: LIGHT });
    sideRow++;
  }
}

/** 어두운 표. 열은 [이름, 머리글, 가운데 x, 폭, 정렬]. 그림 칸은 줄의 왼쪽 끝에 놓인다. */
function table(path: string, title: string, x: number, w: number, top: number, rows: number, pitch: number, columns: [string, string, number, number, number][], action?: { x: number; w: number }) {
  add(`${path}/Heading`, { x: x - w / 2 + 210, y: top, w: 400, h: 40 }, { text: title, fontSize: 23, bold: true, align: 3, fontColor: LIGHT });
  add(`${path}/Head`, { x, y: top - 46, w, h: 42 }, { color: STRIP });
  for (const [key, label, cx, cw, align] of columns) add(`${path}/Head/${key}`, { x: cx, y: 0, w: cw, h: 36 }, { text: label, fontSize: 18, bold: true, align: key === 'Name' ? 4 : align, fontColor: LIGHT });
  for (let i = 1; i <= rows; i++) {
    const row = `${path}/Row${i}`, h = pitch - 6;
    add(row, { x, y: top - 70 - pitch / 2 - (i - 1) * pitch, w, h }, { color: BOX, text: '', button: true });
    add(`${row}/Tile`, { x: -w / 2 + h / 2 + 4, y: 0, w: h - 8, h: h - 8 }, { color: [0.82, 0.82, 0.82, 1], passive: true });
    add(`${row}/Icon`, { x: -w / 2 + h / 2 + 4, y: 0, w: h - 22, h: h - 22 }, { color: [1, 1, 1, 0], passive: true });
    for (const [key, , cx, cw, align] of columns) add(`${row}/${key}`, { x: cx, y: 0, w: cw, h: h - 4 }, { text: '', fontSize: key === 'Name' ? 20 : 18, bold: true, align, fontColor: LIGHT });
    if (action !== undefined) add(`${row}/Act`, { x: action.x, y: 0, w: action.w, h: 38 }, { ruid: R.button, text: '', fontSize: 17, bold: true, button: true });
  }
  add(`${path}/Empty`, { x, y: top - 220, w: 800, h: 60 }, { text: '', fontSize: 22, fontColor: MUTED });
}

add(`${A}/Find`, { x: 0, y: 0, w: 10, h: 10 }, { enable: false });
table(`${A}/Find`, '검색 결과', 194, 1450, 346, 8, 80, [['Name', '아이템 이름', -400, 480, 3], ['Seller', '판매자', -40, 220, 4], ['Count', '수량', 150, 120, 4], ['Unit', '개당 가격', 340, 220, 4], ['Total', '합계', 590, 240, 4]]);
add(`${A}/Find/Refresh`, { x: 840, y: 346, w: 150, h: 42 }, { ruid: R.tabOff, text: '새로 고침', fontSize: 18, bold: true, button: true });
add(`${A}/Find/Picked`, { x: 270, y: -454, w: 780, h: 50 }, { text: '', fontSize: 21, bold: true, align: 5, fontColor: GOLD });
add(`${A}/Find/Buy`, { x: 794, y: -454, w: 250, h: 66 }, { ruid: R.green, text: '구매하기', fontSize: 26, bold: true, button: true });

add(`${A}/Price`, { x: 0, y: 0, w: 10, h: 10 }, { enable: false });
['평균 가격', '가장 싼 거래', '가장 비싼 거래', '최근 거래'].forEach((label, i) => {
  const card = `${A}/Price/Card${i + 1}`;
  add(card, { x: -348 + i * 361, y: 306, w: 350, h: 130 }, { color: BOX });
  add(`${card}/Label`, { x: 0, y: 34, w: 320, h: 34 }, { text: label, fontSize: 19, bold: true, fontColor: LIME });
  add(`${card}/Value`, { x: 0, y: -18, w: 330, h: 50 }, { text: '', fontSize: 28, bold: true });
});
add(`${A}/Price/Chart`, { x: 194, y: -130, w: 1450, h: 700 }, { color: BOX });
add(`${A}/Price/Heading`, { x: -230, y: 184, w: 560, h: 40 }, { text: '', fontSize: 22, bold: true, align: 3, fontColor: LIGHT });
for (let i = 0; i < 4; i++) add(`${A}/Price/Grid${i}`, { x: 194, y: -340 + i * 140, w: 1390, h: 1 }, { color: [0.35, 0.35, 0.35, 1] });
for (let i = 1; i <= 12; i++) {
  const bar = `${A}/Price/Bar${i}`, x = -438 + (i - 1) * 115;
  add(bar, { x, y: -340, w: 66, h: 420 }, { color: TEAL, growUp: true });
  add(`${A}/Price/Cost${i}`, { x, y: -364, w: 112, h: 30 }, { text: '', fontSize: 17, bold: true, fontColor: GOLD });
  add(`${A}/Price/When${i}`, { x, y: -400, w: 112, h: 44 }, { text: '', fontSize: 15, fontColor: LIGHT });
}
add(`${A}/Price/Empty`, { x: 194, y: -110, w: 800, h: 60 }, { text: '', fontSize: 22, fontColor: MUTED });

// 판매 탭: 위 왼쪽에서 가방의 물건을 고르고, 위 오른쪽에서 수량과 가격을 정해 등록한다. 아래는 지금 팔고 있는 매물.
const S = `${A}/Sell`;
add(S, { x: 0, y: 0, w: 10, h: 10 }, { enable: false });
add(`${S}/Bag`, { x: -352, y: 224, w: 1148, h: 296 }, { color: BOX });
['소비', '기타', '설치', '캐시'].forEach((label, i) => add(`${S}/Tab${i + 1}`, { x: -870, y: 334 - i * 62, w: 96, h: 54 }, { ruid: R.tabOff, text: label, fontSize: 18, bold: true, button: true }));
for (let i = 0; i < 33; i++) {
  const slot = `${S}/Slot${i + 1}`;
  add(slot, { x: -762 + (i % 11) * 91, y: 316 - Math.floor(i / 11) * 92, w: 84, h: 84 }, { color: [0.82, 0.82, 0.82, 1], text: '', button: true });
  add(`${slot}/Icon`, { x: 0, y: 2, w: 60, h: 60 }, { color: [1, 1, 1, 0], passive: true });
  add(`${slot}/Count`, { x: 2, y: -29, w: 74, h: 22 }, { text: '', fontSize: 17, bold: true, align: 5, fontColor: INK });
}
add(`${S}/Box`, { x: 572, y: 224, w: 680, h: 296 }, { color: BOX });
add(`${S}/Tile`, { x: 318, y: 278, w: 144, h: 144 }, { color: [0.82, 0.82, 0.82, 1] });
add(`${S}/Icon`, { x: 318, y: 278, w: 104, h: 104 }, { color: [1, 1, 1, 0], passive: true });
add(`${S}/Name`, { x: 318, y: 176, w: 164, h: 52 }, { text: '', fontSize: 17, bold: true, fontColor: GOLD });
add(`${S}/Have`, { x: 318, y: 128, w: 164, h: 30 }, { text: '', fontSize: 15, fontColor: LIGHT });
([['Count', '수량', 336, ['-10', '-1', '+1', '+10', '최대']], ['Cost', '개당 가격', 248, ['-100', '-10', '+10', '+100', '+1천']]] as const).forEach(([key, label, y, steps]) => {
  const box = `${S}/${key}`;
  add(box, { x: 656, y, w: 492, h: 82 }, { color: STRIP });
  add(`${box}/Label`, { x: -160, y: 20, w: 150, h: 32 }, { text: label, fontSize: 18, bold: true, align: 3, fontColor: LIGHT });
  add(`${box}/White`, { x: 84, y: 20, w: 306, h: 34 }, { color: WHITE });
  add(`${box}/Value`, { x: 84, y: 20, w: 290, h: 32 }, { text: '', fontSize: 21, bold: true, align: 5, fontColor: INK });
  steps.forEach((step, i) => add(`${box}/Step${i + 1}`, { x: -192 + i * 96, y: -20, w: 90, h: 32 }, { ruid: R.button, text: step, fontSize: 16, bold: true, button: true }));
});
add(`${S}/Fee`, { x: 540, y: 170, w: 250, h: 30 }, { text: '', fontSize: 17, align: 3, fontColor: LIGHT });
add(`${S}/Get`, { x: 540, y: 122, w: 260, h: 50 }, { text: '', fontSize: 20, bold: true, align: 3, fontColor: GOLD });
add(`${S}/Go`, { x: 796, y: 138, w: 212, h: 74 }, { ruid: R.green, text: '판매 등록', fontSize: 26, bold: true, button: true });
table(S, '판매 중인 아이템', 0, 1840, 48, 8, 60, [['Name', '아이템 이름', -560, 560, 3], ['Count', '수량', -120, 160, 4], ['Unit', '개당 가격', 130, 240, 4], ['Total', '합계', 430, 260, 4]], { x: 800, w: 160 });

add(`${A}/Done`, { x: 0, y: 0, w: 10, h: 10 }, { enable: false });
table(`${A}/Done`, '끝난 거래', 0, 1840, 346, 8, 92, [['Name', '아이템 이름', -530, 540, 3], ['Kind', '종류', -180, 140, 4], ['Count', '수량', 0, 140, 4], ['Unit', '개당 가격', 210, 220, 4], ['Total', '오간 메소', 480, 260, 4], ['When', '시간', 760, 200, 4]]);

// ---------- 창 안: 우편함 ----------
// 왼쪽은 받은 우편 목록, 오른쪽은 고른 우편의 편지지와 첨부 칸이다.
const PAPER: Color = [0.98, 0.94, 0.84, 1], EDGE: Color = [0.66, 0.5, 0.32, 1], BROWN: Color = [0.35, 0.24, 0.13, 1];
add('Panel/Post', { x: 0, y: -18, w: 10, h: 10 }, { enable: false });
for (let i = 1; i <= 8; i++) {
  const row = `Panel/Post/Row${i}`;
  add(row, { x: -254, y: 214 - (i - 1) * 55, w: 344, h: 51 }, { color: ROW, text: '', button: true });
  add(`${row}/Paper`, { x: -144, y: 0, w: 38, h: 27 }, { color: EDGE, passive: true });
  add(`${row}/Flap`, { x: -144, y: 3, w: 34, h: 17 }, { color: PAPER, passive: true });
  add(`${row}/Seal`, { x: -144, y: -4, w: 9, h: 9 }, { color: [0.82, 0.2, 0.2, 1], passive: true });
  add(`${row}/Title`, { x: 18, y: 11, w: 266, h: 24 }, { text: '', fontSize: 16, bold: true, align: 3, fontColor: INK });
  add(`${row}/Days`, { x: 18, y: -13, w: 266, h: 20 }, { text: '', fontSize: 13, align: 3, fontColor: DIM });
}
add('Panel/Post/Letter', { x: 178, y: 22, w: 496, h: 440 }, { color: EDGE });
add('Panel/Post/Letter/Paper', { x: 0, y: 0, w: 484, h: 428 }, { color: PAPER });
add('Panel/Post/Letter/Title', { x: 0, y: 176, w: 440, h: 40 }, { text: '', fontSize: 23, bold: true, align: 3, fontColor: BROWN });
add('Panel/Post/Letter/Line', { x: 0, y: 148, w: 440, h: 2 }, { color: EDGE });
add('Panel/Post/Letter/Body', { x: 0, y: 76, w: 440, h: 120 }, { text: '', fontSize: 17, align: 3, fontColor: BROWN });
add('Panel/Post/Letter/GiftTitle', { x: 0, y: -12, w: 440, h: 28 }, { text: '첨부', fontSize: 16, bold: true, align: 3, fontColor: BROWN });
for (let i = 1; i <= 2; i++) {
  const gift = `Panel/Post/Letter/Gift${i}`;
  add(gift, { x: i === 1 ? -112 : 112, y: -72, w: 216, h: 80 }, { color: [0.9, 0.82, 0.66, 1] });
  add(`${gift}/Slot`, { x: -70, y: 0, w: 62, h: 62 }, { color: WHITE });
  add(`${gift}/Icon`, { x: -70, y: 0, w: 48, h: 48 }, { color: [1, 1, 1, 0], passive: true });
  add(`${gift}/Text`, { x: 36, y: 0, w: 132, h: 56 }, { text: '', fontSize: 16, bold: true, align: 3, fontColor: BROWN });
}
add('Panel/Post/Letter/Claim', { x: 0, y: -170, w: 200, h: 46 }, { ruid: R.orange, text: '받기', fontSize: 20, bold: true, button: true });
add('Panel/Post/Letter/Empty', { x: 0, y: 0, w: 440, h: 60 }, { text: '', fontSize: 19, fontColor: BROWN });

// ---------- 창 안: 랭킹 ----------
// 위에 1~3위 시상대, 아래에 4위부터의 표, 맨 아래에 내 순위.
const MEDAL: Color[] = [[0.95, 0.75, 0.2, 1], [0.68, 0.74, 0.8, 1], [0.8, 0.52, 0.32, 1]];
add('Panel/Rank', { x: 0, y: -18, w: 10, h: 10 }, { enable: false });
['레벨', '보스 데미지'].forEach((label, i) => add(`Panel/Rank/Tab${i + 1}`, { x: -354 + i * 150, y: 226, w: 144, h: 34 }, { ruid: R.tabOff, text: label, fontSize: 17, bold: true, button: true }));
add('Panel/Rank/Line', { x: 0, y: 207, w: 852, h: 4 }, { color: LINE });
add('Panel/Rank/Stage', { x: 0, y: 112, w: 852, h: 186 }, { color: DARK });
([[0, 0, 170], [-280, -12, 146], [280, -12, 146]] as const).forEach(([x, y, h], i) => {
  const top = `Panel/Rank/Top${i + 1}`;
  add(top, { x, y: 112 + y, w: 262, h }, { color: MEDAL[i] });
  add(`${top}/Card`, { x: 0, y: 0, w: 254, h: h - 8 }, { color: [0.98, 0.98, 0.96, 1] });
  add(`${top}/Badge`, { x: -98, y: h / 2 - 30, w: 46, h: 46 }, { color: MEDAL[i] });
  add(`${top}/Badge/Text`, { x: 0, y: 0, w: 46, h: 44 }, { text: String(i + 1), fontSize: 28, bold: true });
  add(`${top}/Icon`, { x: 0, y: 24, w: 64, h: 64 }, { color: [1, 1, 1, 0], passive: true });
  add(`${top}/Name`, { x: 0, y: -24, w: 244, h: 28 }, { text: '', fontSize: 19, bold: true, fontColor: INK });
  add(`${top}/Value`, { x: 0, y: -49, w: 244, h: 24 }, { text: '', fontSize: 16, bold: true, fontColor: ORANGE });
});
for (let i = 1; i <= 5; i++) {
  const row = `Panel/Rank/Row${i}`;
  add(row, { x: 0, y: -4 - (i - 1) * 38, w: 852, h: 35 }, { color: i % 2 ? ROW : [0.93, 0.95, 0.97, 1] });
  add(`${row}/No`, { x: -380, y: 0, w: 70, h: 30 }, { text: '', fontSize: 18, bold: true, fontColor: DIM });
  add(`${row}/Icon`, { x: -318, y: 0, w: 28, h: 28 }, { color: [1, 1, 1, 0], passive: true });
  add(`${row}/Name`, { x: -110, y: 0, w: 360, h: 30 }, { text: '', fontSize: 17, bold: true, align: 3, fontColor: INK });
  add(`${row}/Value`, { x: 280, y: 0, w: 260, h: 30 }, { text: '', fontSize: 17, bold: true, align: 5, fontColor: INK });
}
add('Panel/Rank/Mine', { x: 0, y: -210, w: 852, h: 44 }, { color: DARK });
add('Panel/Rank/Mine/Text', { x: 0, y: 0, w: 820, h: 38 }, { text: '', fontSize: 18, bold: true, fontColor: GOLD });

// ---------- 창 안: 채널 ----------
add('Panel/Channels', { x: 0, y: -18, w: 10, h: 10 }, { enable: false });
for (let i = 0; i < 20; i++) {
  const cell = `Panel/Channels/Ch${i + 1}`;
  add(cell, { x: -321 + (i % 4) * 214, y: 194 - Math.floor(i / 4) * 86, w: 204, h: 76 }, { color: ROW });
  add(`${cell}/Name`, { x: -40, y: 14, w: 110, h: 28 }, { text: '', fontSize: 18, bold: true, align: 3, fontColor: INK });
  add(`${cell}/Count`, { x: 46, y: 14, w: 96, h: 26 }, { text: '', fontSize: 15, align: 5, fontColor: DIM });
  add(`${cell}/Bar`, { x: 0, y: -18, w: 184, h: 14 }, { color: SLOT });
  add(`${cell}/Bar/Fill`, { x: -92, y: 0, w: 184, h: 14 }, { color: [0.25, 0.72, 0.42, 1], growFromLeft: true, passive: true });
}

// ---------- 창 안: 주문서 강화 ----------
// 장비 칸과 주문서 칸, 강화 단계, 성공 확률 막대, 강화 전후의 능력치를 한눈에 보여 준다.
const RIGHT = '9707bca57629476eba3703f297645027'; // ui/uiwindowevent.img creatorStepUp/reward/button:right (36x44) 화살표
add('Panel/Forge', { x: 0, y: -18, w: 10, h: 10 }, { enable: false });
add('Panel/Forge/Stage', { x: -170, y: 22, w: 512, h: 440 }, { color: DARK });
([['Equip', -290], ['Scroll', -50]] as const).forEach(([key, x]) => {
  add(`Panel/Forge/${key}`, { x, y: 158, w: 128, h: 128 }, { color: GOLD });
  add(`Panel/Forge/${key}/Slot`, { x: 0, y: 0, w: 118, h: 118 }, { color: ROW });
  add(`Panel/Forge/${key}/Icon`, { x: 0, y: 0, w: 84, h: 84 }, { color: [1, 1, 1, 0], passive: true });
});
add('Panel/Forge/Plus', { x: -170, y: 158, w: 60, h: 60 }, { text: '+', fontSize: 44, bold: true, fontColor: GOLD });
add('Panel/Forge/Name', { x: -170, y: 72, w: 480, h: 30 }, { text: '', fontSize: 20, bold: true });
for (let i = 1; i <= 7; i++) add(`Panel/Forge/Pip${i}`, { x: -290 + (i - 1) * 40, y: 38, w: 32, h: 18 }, { color: SLOT });
add('Panel/Forge/PipText', { x: -170, y: 14, w: 480, h: 22 }, { text: '', fontSize: 14, fontColor: SLOT });
add('Panel/Forge/Before', { x: -290, y: -34, w: 180, h: 52 }, { text: '', fontSize: 30, bold: true });
add('Panel/Forge/Arrow', { x: -170, y: -34, w: 36, h: 44 }, { ruid: RIGHT, passive: true });
add('Panel/Forge/After', { x: -50, y: -34, w: 180, h: 52 }, { text: '', fontSize: 32, bold: true, fontColor: [0.45, 0.95, 0.55, 1] });
add('Panel/Forge/Rate', { x: -170, y: -92, w: 440, h: 30 }, { color: [0.1, 0.13, 0.16, 1] });
add('Panel/Forge/Rate/Fill', { x: -220, y: 0, w: 440, h: 30 }, { color: [0.95, 0.68, 0.2, 1], growFromLeft: true, passive: true });
add('Panel/Forge/Rate/Text', { x: 0, y: 0, w: 430, h: 28 }, { text: '', fontSize: 17, bold: true });
add('Panel/Forge/Go', { x: -170, y: -154, w: 240, h: 54 }, { ruid: R.orange, text: '강화하기', fontSize: 23, bold: true, button: true });
add('Panel/Forge/Result', { x: -170, y: 158, w: 500, h: 150 }, { color: [0.05, 0.07, 0.1, 0.92], enable: false });
add('Panel/Forge/Result/Text', { x: 0, y: 0, w: 480, h: 110 }, { text: '', fontSize: 40, bold: true });
add('Panel/Forge/Head', { x: 258, y: 224, w: 336, h: 36 }, { color: DARK });
add('Panel/Forge/Head/Text', { x: 0, y: 0, w: 320, h: 32 }, { text: '사용할 주문서', fontSize: 17, bold: true, fontColor: GOLD });
for (let i = 1; i <= 5; i++) {
  const card = `Panel/Forge/Card${i}`;
  add(card, { x: 258, y: 164 - (i - 1) * 78, w: 336, h: 72 }, { color: ROW, text: '', button: true });
  add(`${card}/Slot`, { x: -130, y: 0, w: 58, h: 58 }, { color: SLOT, passive: true });
  add(`${card}/Icon`, { x: -130, y: 0, w: 46, h: 46 }, { color: [1, 1, 1, 0], passive: true });
  add(`${card}/Name`, { x: 34, y: 14, w: 252, h: 26 }, { text: '', fontSize: 16, bold: true, align: 3, fontColor: INK });
  add(`${card}/Note`, { x: 34, y: -14, w: 252, h: 24 }, { text: '', fontSize: 15, align: 3, fontColor: DIM });
}
add('Panel/Forge/Empty', { x: 258, y: 100, w: 320, h: 80 }, { text: '', fontSize: 16, fontColor: DIM });

// ---------- NPC 대화 ----------
add('Talk', { x: 0, y: 200, w: 900, h: 250 }, { color: [0.04, 0.05, 0.07, 0.92], enable: false });
add('Talk/Body', { x: 0, y: 14, w: 876, h: 150 }, { color: ROW });
add('Talk/Name', { x: 0, y: 106, w: 860, h: 30 }, { text: '', fontSize: 21, bold: true, fontColor: GOLD });
add('Talk/Text', { x: 0, y: 14, w: 830, h: 136 }, { text: '', fontSize: 20, align: 3, fontColor: INK });
for (let i = 1; i <= 2; i++) {
  add(`Talk/Btn${i}`, { x: 180 + (i - 1) * 180, y: -94, w: 168, h: 40 }, { ruid: R.button, color: i === 1 ? WHITE : GREY, text: '', fontSize: 19, bold: true, button: true });
}

// ---------- 쓰러졌을 때 ----------
add('Dead', { x: 0, y: 90, w: 620, h: 200 }, { color: [0.04, 0.05, 0.07, 0.92], enable: false });
add('Dead/Text', { x: 0, y: 36, w: 580, h: 90 }, { text: '쓰러졌습니다.\n마을에서 다시 시작할 수 있습니다.', fontSize: 22, bold: true });
add('Dead/Revive', { x: 0, y: -52, w: 220, h: 48 }, { ruid: R.button, text: '마을에서 부활', fontSize: 21, bold: true, button: true });

// ---------- 상태 바 위 가운데: 결과 안내 ----------
add('Toast', { x: 0, y: -390, w: 760, h: 48 }, { ruid: R.track, enable: false });
add('Toast/Text', { x: 0, y: 0, w: 730, h: 40 }, { text: '', fontSize: 21, fontColor: GOLD });

const file = {
  Id: '', GameId: '', EntryKey: `ui://${rootId}`, ContentType: 'x-mod/ui', Content: '', Usage: 0, UsePublish: 1, UseService: 0,
  CoreVersion: CORE_VERSION, StudioVersion: '0.1.0.0', DynamicLoading: 0,
  ContentProto: { Use: 'Binary', Entities: entities },
};
const outDir = new URL('../world/ui/', import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL('GameUI.ui', outDir), JSON.stringify(file, null, 2) + '\n');
console.log(`world/ui/GameUI.ui: 엔티티 ${entities.length}개`);
