import type { Pool, Tx } from '../db.ts';
import { notFound } from '../errors.ts';
import { JOB_WARRIOR, SKILLS, WARRIOR_LEVEL } from '../gamedata.ts';

export interface CharacterState {
  id: number;
  region: string;
  name: string;
  level: number;
  exp: number;
  meso: number;
  restricted: boolean;
  job: number;
  /** 남은 스킬 포인트. 레벨과 찍은 스킬에서 계산하므로 따로 저장하지 않는다. */
  sp: number;
  inventory: { item_code: number; quantity: number }[];
  equipment: { id: number; itemCode: number; slot: string | null; attack: number; defense: number; upgrades: number; slotsLeft: number }[];
  skills: { code: number; level: number }[];
  quests: { id: number; state: string }[];
}

/** 전직할 때 1, 그 뒤 레벨마다 3. */
export const totalSp = (job: number, level: number): number => (job === JOB_WARRIOR ? 1 + 3 * Math.max(level - WARRIOR_LEVEL, 0) : 0);

/**
 * 화면과 월드 서버가 쓰는 캐릭터 전체. 상점, 장비, 퀘스트 요청은 모두 바뀐 뒤의 이 값을 답으로 준다.
 * 월드 서버의 외부 요청은 분당 120회뿐이라, 바꾸고 나서 다시 조회하는 요청을 따로 쓰지 않게 하려는 것이다.
 */
export async function characterState(db: Pool | Tx, id: number): Promise<CharacterState> {
  // 한 문장으로 읽는다. 여러 번 나눠 읽으면 그 사이 끝난 거래 때문에 메소와 아이템이 서로 다른 시점의 값이 된다.
  const res = await db.query(
    `SELECT c.id, c.region, c.name, c.level, c.exp, c.meso, c.restricted, c.job,
       COALESCE((SELECT json_agg(json_build_object('item_code', i.item_code, 'quantity', i.quantity) ORDER BY i.item_code) FROM inventory_items i WHERE i.character_id = c.id), '[]') AS inventory,
       COALESCE((SELECT json_agg(json_build_object('id', e.id, 'itemCode', e.item_code, 'slot', e.slot, 'attack', e.attack, 'defense', e.defense, 'upgrades', e.upgrades, 'slotsLeft', e.slots_left) ORDER BY e.id) FROM equipment e WHERE e.character_id = c.id), '[]') AS equipment,
       COALESCE((SELECT json_agg(json_build_object('code', s.skill_code, 'level', s.level) ORDER BY s.skill_code) FROM character_skills s WHERE s.character_id = c.id), '[]') AS skills,
       COALESCE((SELECT json_agg(json_build_object('id', q.quest_id, 'state', q.state) ORDER BY q.quest_id) FROM character_quests q WHERE q.character_id = c.id), '[]') AS quests
     FROM characters c WHERE c.id = $1`,
    [id],
  );
  const c = res.rows[0];
  if (!c) throw notFound('character');
  const spent = (c.skills as { code: number; level: number }[]).reduce((sum, s) => sum + (SKILLS[s.code] === undefined ? 0 : s.level), 0);
  return { ...c, sp: Math.max(totalSp(c.job, c.level) - spent, 0) };
}
