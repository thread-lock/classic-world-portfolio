/**
 * 게임 데이터(아이템, 장비, 상점, 주문서, 퀘스트, 스킬, 몬스터). 값은 여기 한 곳에만 적는다.
 *
 * 백엔드는 이 파일을 바로 읽어 가격, 지급품, 조건을 정한다. 월드 서버와 화면이 쓰는 world/mlua/generated/GameData.mlua 는
 * 이 파일에서 만든다(npm run gen:mlua). 두 벌로 적으면 화면에 보이는 가격과 실제로 빠져나가는 가격이 달라질 수 있다.
 *
 * 아이템 번호의 백만 자리가 종류다(1 장비, 2 소비, 4 기타). 그림과 소리(RUID)는 넥슨이 MSW 리소스 저장소로 제공하는 것의 번호이고,
 * 파일 자체는 이 저장소에 없다.
 */

export type EquipSlot = 'weapon' | 'cap';

export interface ItemDef {
  name: string;
  icon: string;
  /** 상점에서 사는 가격. 없으면 팔지 않는다. */
  buy?: number;
  /** 상점에 파는 가격. */
  sell: number;
  desc: string;
  /** 소비: 회복량 */
  hp?: number;
  mp?: number;
  /** 장비 */
  slot?: EquipSlot;
  reqLevel?: number;
  attack?: number;
  defense?: number;
  upgradeSlots?: number;
  /** 입었을 때 캐릭터에 보이는 모습(아바타 아이템 RUID) */
  look?: string;
  /** 주문서 */
  scroll?: { slot: EquipSlot; percent: number; attack: number; defense: number };
}

export const ITEMS: Record<number, ItemDef> = {
  1302000: { name: '검', icon: 'd0ff3ba326c74df4b81f37108d3cd2ce', buy: 50, sell: 10, desc: '초보 모험가의 검', slot: 'weapon', reqLevel: 1, attack: 17, upgradeSlots: 7, look: '9edfb2ac8d4948ae9d6d789c99e0b966' },
  1302007: { name: '커틀러스', icon: 'd0ff3ba326c74df4b81f37108d3cd2ce', buy: 3000, sell: 900, desc: '날이 휜 한손검', slot: 'weapon', reqLevel: 8, attack: 28, upgradeSlots: 7, look: '75b5f7276c104998877642a5c56af7b9' },
  1302008: { name: '글라디우스', icon: 'ca56486c7c394341b8e845653fb8ed73', buy: 12000, sell: 3600, desc: '전사가 즐겨 쓰는 한손검', slot: 'weapon', reqLevel: 14, attack: 41, upgradeSlots: 7, look: '8bead71dcd9d43168a32b0a10d258c35' },
  1002043: { name: '브론즈 풀 헬름', icon: '9465ebedf30b4e40a490000a37943f83', buy: 2000, sell: 600, desc: '청동으로 만든 투구', slot: 'cap', reqLevel: 5, defense: 8, upgradeSlots: 7, look: '51e9d8c51e054282ac7740c1dcfc9830' },
  1002058: { name: '스틸 풀 헬름', icon: '9465ebedf30b4e40a490000a37943f83', buy: 9000, sell: 2700, desc: '강철로 만든 투구', slot: 'cap', reqLevel: 12, defense: 15, upgradeSlots: 7, look: '053b6901e20b465a82971f504bd7d83b' },
  2000000: { name: '빨간 포션', icon: '234aca1a4ce946119b68e3717991e775', buy: 50, sell: 15, desc: 'HP를 50 회복한다', hp: 50 },
  2000002: { name: '하얀 포션', icon: '289c7bdcbdc8484ab7bad688b2519ca7', buy: 320, sell: 95, desc: 'HP를 300 회복한다', hp: 300 },
  2000003: { name: '파란 포션', icon: '7e9b39b73f4945b1a8d77db6c99a6946', buy: 100, sell: 30, desc: 'MP를 100 회복한다', mp: 100 },
  2040002: { name: '투구 방어력 주문서 60%', icon: '314215aface349c48b81eee58065e1b7', buy: 2500, sell: 700, desc: '성공률 60%, 방어력 +2', scroll: { slot: 'cap', percent: 60, attack: 0, defense: 2 } },
  2043001: { name: '한손검 공격력 주문서 60%', icon: '314215aface349c48b81eee58065e1b7', buy: 3000, sell: 900, desc: '성공률 60%, 공격력 +2', scroll: { slot: 'weapon', percent: 60, attack: 2, defense: 0 } },
  2043002: { name: '한손검 공격력 주문서 10%', icon: '314215aface349c48b81eee58065e1b7', sell: 1500, desc: '성공률 10%, 공격력 +5', scroll: { slot: 'weapon', percent: 10, attack: 5, defense: 0 } },
  4000001: { name: '주황버섯의 갓', icon: '0ed1b7cbeece48fa87e5f9ea37096d8d', sell: 12, desc: '주황버섯이 떨어뜨린 갓' },
  4000004: { name: '물컹물컹한 액체', icon: '89ff14273d9940eebe8d44b003563915', sell: 8, desc: '슬라임이 떨어뜨린 액체' },
  4000010: { name: '슬라임의 방울', icon: '0c4f4c97ae3d4e76b85dc954ee05e061', sell: 9, desc: '슬라임 머리에 달린 방울' },
  4000019: { name: '달팽이의 껍질', icon: '927d463a046b48869cffa1eeaf8e3f5a', sell: 4, desc: '달팽이가 떨어뜨린 껍질' },
  4000040: { name: '머쉬맘의 포자', icon: '0ed1b7cbeece48fa87e5f9ea37096d8d', sell: 500, desc: '머쉬맘에게서만 얻을 수 있다' },
};

/** 한 캐릭터가 가질 수 있는 장비의 수(입은 것 포함). 월드 서버도 이 값을 보고 가방이 찼으면 장비를 줍지 않는다. */
export const MAX_EQUIPMENT = 64;

export const isEquip = (itemCode: number): boolean => itemCode >= 1_000_000 && itemCode < 2_000_000;

/** 상점에 늘어놓는 순서. 가격은 ITEMS 의 buy. */
export const SHOP: number[] = [2000000, 2000002, 2000003, 1302000, 1302007, 1302008, 1002043, 1002058, 2043001, 2040002];

export interface QuestDef {
  name: string;
  /** 맡는 데 필요한 레벨과 먼저 끝내야 하는 퀘스트 */
  level: number;
  after?: number;
  need: { itemCode: number; quantity: number };
  exp: number;
  meso: number;
  reward?: { itemCode: number; quantity: number };
  text: string;
}

export const QUESTS: Record<number, QuestDef> = {
  1: { name: '달팽이 껍질 모으기', level: 1, need: { itemCode: 4000019, quantity: 10 }, exp: 200, meso: 500, reward: { itemCode: 2000000, quantity: 20 }, text: '마을 아이들이 달팽이 껍질로 목걸이를 만들고 싶어 합니다. 북쪽 언덕에서 달팽이의 껍질 10개를 모아 와 주세요.' },
  2: { name: '늘어난 주황버섯', level: 5, after: 1, need: { itemCode: 4000001, quantity: 15 }, exp: 900, meso: 2000, reward: { itemCode: 1002043, quantity: 1 }, text: '언덕에 주황버섯이 부쩍 늘었습니다. 버섯을 물리치고 갓 15개를 증거로 가져오면 투구를 드리지요.' },
  3: { name: '머쉬맘의 그림자', level: 10, after: 2, need: { itemCode: 4000040, quantity: 1 }, exp: 4000, meso: 10000, reward: { itemCode: 2043001, quantity: 5 }, text: '버섯이 늘어난 까닭은 숲 깊은 곳의 머쉬맘입니다. 혼자서는 어려울 겁니다. 포자를 구해 와 주세요.' },
};

/** 직업. 0 은 초보자, 100 은 전사(1차). */
export const JOB_BEGINNER = 0;
export const JOB_WARRIOR = 100;
export const WARRIOR_LEVEL = 10;

export interface SkillDef {
  name: string;
  job: number;
  icon: string;
  maxLevel: number;
  kind: 'attack' | 'buff' | 'passive';
  desc: string;
  /** 레벨마다의 값: 기본값 + 스킬 레벨 × 증가량 */
  damage?: [number, number];
  targets?: number;
  /** 공격 상자의 크기(칸)와 앞쪽으로의 거리 */
  box?: [number, number, number];
  mp?: [number, number];
  defense?: [number, number];
  seconds?: [number, number];
  hpPercent?: [number, number];
  /** 화면: 시전 효과, 맞은 효과, 시전 소리 */
  effect?: string;
  hit?: string;
  sound?: string;
}

export const SKILLS: Record<number, SkillDef> = {
  1000001: { name: 'HP 증가', job: 100, icon: '77895755199f4f9eb8dc7073acd05756', maxLevel: 10, kind: 'passive', desc: '최대 HP가 늘어난다', hpPercent: [0, 4] },
  1001003: { name: '아이언 바디', job: 100, icon: '52162587bc534b9385af8c77513d93d4', maxLevel: 20, kind: 'buff', desc: '일정 시간 방어력이 오른다', mp: [8, 0], defense: [0, 2], seconds: [60, 6], sound: '329dfbead6ab4795adce6bf57ab004a7' },
  1001004: { name: '파워 스트라이크', job: 100, icon: '5c61ff8df1544c05a200e598ea9164ce', maxLevel: 20, kind: 'attack', desc: '적 하나에게 강한 일격을 날린다', damage: [160, 5], targets: 1, box: [1.5, 1.2, 0.7], mp: [4, 0.4], effect: '522793cef4ff4b79bdf73b9eda9386f8', hit: 'dad03b3a528348bf98295b01edd621a4', sound: 'b5660397dc22470494bc49ffea2e9759' },
  1001005: { name: '슬래시 블러스트', job: 100, icon: '1dc02c9673284efb94da9c86e7414eeb', maxLevel: 20, kind: 'attack', desc: '앞에 있는 적 여섯까지 한꺼번에 벤다', damage: [70, 3], targets: 6, box: [2.6, 1.6, 0.9], mp: [6, 0.5], effect: 'eaa71284041b4c8390c32ade11286e16', hit: '3ebd5d6967394c2589408f69c2bc5c54', sound: 'afbb81b51fed47eaaee26cc403d59ccf' },
};

export interface MonsterDef {
  name: string;
  level: number;
  hp: number;
  /** 몸에 닿았을 때 주는 피해의 기준 */
  attack: number;
  defense: number;
  avoid: number;
  exp: number;
  meso: [number, number];
  drops: { itemCode: number; chance: number }[];
  speed: number;
  /** 맞기 전에는 공격하지 않는다 */
  passive: boolean;
  aggro: number;
  leash: number;
  respawn: number;
  /** 맞는 상자의 크기 */
  size: [number, number];
  bossId?: number;
  sprite: { stand: string; move: string; hit: string; die: string; attack?: string };
  sound: { hit: string; die: string; attack?: string };
}

export const MONSTERS: Record<string, MonsterDef> = {
  snail: {
    name: '달팽이', level: 1, hp: 20, attack: 4, defense: 0, avoid: 0, exp: 12, meso: [4, 10], drops: [{ itemCode: 4000019, chance: 0.6 }, { itemCode: 2000000, chance: 0.06 }],
    speed: 0.45, passive: true, aggro: 3, leash: 6, respawn: 6, size: [0.4, 0.34],
    sprite: { stand: '2db94405cf0445f5be2b60a02c21dda5', move: '663faffc64194c08b9371439b1948eb8', hit: 'a3feafdb656943baa3f8897a7042b21f', die: 'a25ed762135448ccb2307604f3179565' },
    sound: { hit: '0f213b255ab34a0e8ed258c89f3b62fe', die: '30e5a789e9204111924cafc1bc1ce33f' },
  },
  bluesnail: {
    name: '파란 달팽이', level: 3, hp: 40, attack: 8, defense: 2, avoid: 0, exp: 20, meso: [8, 16], drops: [{ itemCode: 4000019, chance: 0.6 }, { itemCode: 2000003, chance: 0.06 }],
    speed: 0.5, passive: true, aggro: 3, leash: 6, respawn: 6, size: [0.42, 0.36],
    sprite: { stand: '0c69164656d24f64bd1a1f6ee4019dff', move: 'ca6e5b65e1d643838ba920fbbeb32d8f', hit: '938c814d2142406c8a6480ee2b025ac3', die: 'af2e35a7899d4cc18e4f4aec7f8e9f06' },
    sound: { hit: '892c25924e3f49f4a42dcb9a39525800', die: 'e704d4ea59f4457ca1833423aef36340' },
  },
  slime: {
    name: '슬라임', level: 6, hp: 90, attack: 18, defense: 5, avoid: 2, exp: 34, meso: [14, 26], drops: [{ itemCode: 4000004, chance: 0.5 }, { itemCode: 4000010, chance: 0.3 }, { itemCode: 2000000, chance: 0.08 }, { itemCode: 1302007, chance: 0.01 }],
    speed: 0.8, passive: false, aggro: 2.2, leash: 6, respawn: 7, size: [0.6, 0.55],
    sprite: { stand: '50faf654ee5d479cb2958edce9feaef0', move: 'dc932872543f4a02bf41e977ab79e5ad', hit: '61c27025a8f14c478f30ede1b49758bc', die: '31ecb6c7cbc24599881f00cb01599f09' },
    sound: { hit: '4623a7a5a7de4e09891c3f0a70f6fb39', die: '79c80c07bf104fedada12695846b09c4' },
  },
  mushroom: {
    name: '주황버섯', level: 8, hp: 150, attack: 26, defense: 8, avoid: 4, exp: 50, meso: [20, 40], drops: [{ itemCode: 4000001, chance: 0.6 }, { itemCode: 2000000, chance: 0.1 }, { itemCode: 2000003, chance: 0.08 }, { itemCode: 2043002, chance: 0.01 }],
    speed: 0.9, passive: false, aggro: 2.5, leash: 7, respawn: 8, size: [0.6, 0.6],
    sprite: { stand: 'a95cfed2c8fe4d2cb64cbb62db051f92', move: '8257566e41aa4234929e81c6c2dab2e4', hit: '5ebbdaf503964f3e87de155d16650805', die: 'dddbe2f162184ec89add7440da56eb75' },
    sound: { hit: '6eb2ef8a783c4393bd7ee6a2c199bda7', die: 'c49646f7299e4c6e81e953c96e20b294' },
  },
  mushmom: {
    name: '머쉬맘', level: 20, hp: 12000, attack: 70, defense: 20, avoid: 5, exp: 3000, meso: [800, 1500], drops: [{ itemCode: 4000040, chance: 1 }, { itemCode: 2043001, chance: 0.5 }, { itemCode: 2000002, chance: 1 }, { itemCode: 1002058, chance: 0.2 }, { itemCode: 1302008, chance: 0.2 }],
    speed: 1, passive: false, aggro: 5, leash: 12, respawn: 60, size: [1.5, 1.4], bossId: 1,
    sprite: { stand: '86015373d23b4b05bb8fcc6086354652', move: 'c745828d831b42739b9a58c07f334864', hit: '90fee9416184420a9796a679751d1ec5', die: 'ec90f0b64a814c4980de89f496d360ec', attack: '90c5456e2a8a45478df02500797a9afd' },
    sound: { hit: 'c611ae50c5d84814a6d2ccfad8a472c5', die: 'd48ec1cc57a247028f390041fc89c97f', attack: 'f135fc39ffe94be18ef9c0f82d3669c5' },
  },
};

/** 화면과 소리에 쓰는 그 밖의 자원 번호. */
export const ASSETS: Record<string, string> = {
  levelUp: 'd92f2ec742d94285af771d33086773d3', levelUpSound: 'c198d87b06b24707864b1ac73345cca8',
  meso1: 'a724200c454c4fcf878b0a3cdbb706d6', meso2: '5c78b56b91964dcaa83c1d30b8cd3cce', meso3: 'c3fe3ffa606f41069ce8b36278e9e7e8',
  swing: '59a1b76d6969408ea71bbc774de87f5d', pickUp: 'acf66093cbbe421398da26a335f9616e', dropItem: '0467a9d8aca04072bdefd96b24a1eef6',
  portal: 'f39036a99c644adaae756cf6bec0ef44', jump: 'a49c4b3963e148f09b2eb9de98d42ef4', useItem: '8206315ffeb7418fa4a70e927dcb2e5c',
  enchantSuccess: 'c638b287d5de4200aa9d2aca9593d76d', enchantFail: '7c5cf8cb85d4449a921f21c98e0352af',
  questClear: 'de370fcaf9594b07845fa012076b7b66', shop: 'a1780d9ef5604c929a6ac8e1e9456694', tombstone: '8727e134756141c58bf2f525a1598eee',
  menuUp: '585c8f6d8891403f8717c378ab2f7c78', menuDown: '69f85d65004541db82615459032e1d4a',
};
