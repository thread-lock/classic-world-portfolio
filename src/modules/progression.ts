import { withTx, type Pool } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { isEquip, ITEMS, JOB_BEGINNER, JOB_WARRIOR, QUESTS, SHOP, SKILLS, WARRIOR_LEVEL } from '../gamedata.ts';
import { idempotent } from '../idempotency.ts';
import type { GameRedis } from '../redis.ts';
import { characterState, type CharacterState } from './character.ts';
import { addExp } from './exp.ts';
import { updateLevelRanking } from './ranking.ts';
import { addItem, addMeso, lockCharacters } from './wallet.ts';

/** 한 번에 사고팔 수 있는 최대 개수. */
export const MAX_SHOP_QUANTITY = 1_000;

const checkQuantity = (quantity: number) => {
  if (quantity < 1 || quantity > MAX_SHOP_QUANTITY) throw badRequest('INVALID_QUANTITY');
};

/** NPC 상점에서 사기. 가격은 요청에서 받지 않고 게임 데이터에서 읽는다. */
export function shopBuy(pool: Pool, idemKey: string, characterId: number, itemCode: number, quantity: number): Promise<CharacterState> {
  checkQuantity(quantity);
  const price = SHOP.includes(itemCode) ? ITEMS[itemCode]?.buy : undefined;
  if (price === undefined) throw badRequest('NOT_FOR_SALE');
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'shop.buy', { characterId, itemCode, quantity }, async () => {
    await lockCharacters(tx, [characterId]);
    await addMeso(tx, characterId, -price * quantity, 'shop_buy', itemCode);
    await addItem(tx, characterId, itemCode, quantity, 'shop_buy', null);
    return characterState(tx, characterId);
  }));
}

/** NPC 상점에 팔기(소비, 기타). */
export function shopSell(pool: Pool, idemKey: string, characterId: number, itemCode: number, quantity: number): Promise<CharacterState> {
  checkQuantity(quantity);
  const def = ITEMS[itemCode];
  if (def === undefined || isEquip(itemCode)) throw badRequest('NOT_SELLABLE');
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'shop.sell', { characterId, itemCode, quantity }, async () => {
    await lockCharacters(tx, [characterId]);
    await addItem(tx, characterId, itemCode, -quantity, 'shop_sell', null);
    await addMeso(tx, characterId, def.sell * quantity, 'shop_sell', itemCode);
    return characterState(tx, characterId);
  }));
}

/** 장비 한 개를 상점에 팔기. 입고 있는 장비는 팔 수 없다. */
export function shopSellEquip(pool: Pool, idemKey: string, characterId: number, equipId: number): Promise<CharacterState> {
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'shop.sell_equip', { characterId, equipId }, async () => {
    await lockCharacters(tx, [characterId]);
    const found = await tx.query('SELECT item_code, slot FROM equipment WHERE id = $1 AND character_id = $2 FOR UPDATE', [equipId, characterId]);
    if (found.rowCount === 0) throw notFound('equipment');
    const { item_code: itemCode, slot } = found.rows[0] as { item_code: number; slot: string | null };
    if (slot !== null) throw conflict('EQUIPPED');
    await tx.query('DELETE FROM equipment WHERE id = $1', [equipId]);
    await tx.query(`INSERT INTO ledger (character_id, item_code, delta_qty, reason, ref_id) VALUES ($1, $2, -1, 'shop_sell', $3)`, [characterId, itemCode, equipId]);
    await addMeso(tx, characterId, ITEMS[itemCode]?.sell ?? 0, 'shop_sell', itemCode);
    return characterState(tx, characterId);
  }));
}

/** 퀘스트 맡기. 이미 맡고 있으면 그대로 성공이다. */
export function acceptQuest(pool: Pool, characterId: number, questId: number): Promise<CharacterState> {
  const quest = QUESTS[questId];
  if (quest === undefined) throw notFound('quest');
  return withTx(pool, async (tx) => {
    const me = (await lockCharacters(tx, [characterId])).get(characterId)!;
    const rows = await tx.query('SELECT quest_id, state FROM character_quests WHERE character_id = $1', [characterId]);
    const state = new Map(rows.rows.map((r) => [r.quest_id as number, r.state as string]));
    if (state.get(questId) === 'done') throw conflict('QUEST_DONE');
    if (me.level < quest.level) throw conflict('LEVEL_TOO_LOW');
    if (quest.after !== undefined && state.get(quest.after) !== 'done') throw conflict('QUEST_LOCKED');
    await tx.query(`INSERT INTO character_quests (character_id, quest_id, state) VALUES ($1, $2, 'active') ON CONFLICT DO NOTHING`, [characterId, questId]);
    return characterState(tx, characterId);
  });
}

/**
 * 퀘스트 끝내기. 모아 온 아이템을 내고 보상을 받는다. 아이템 차감과 보상 지급이 한 트랜잭션이라 한쪽만 되지 않는다.
 * 상태를 active → done 으로 바꾼 요청만 보상을 받으므로, 버튼을 연타하거나 다시 보내도 한 번만 지급된다.
 */
export async function completeQuest(pool: Pool, redis: GameRedis, characterId: number, questId: number): Promise<CharacterState> {
  const quest = QUESTS[questId];
  if (quest === undefined) throw notFound('quest');
  const state = await withTx(pool, async (tx) => {
    const me = (await lockCharacters(tx, [characterId])).get(characterId)!;
    const done = await tx.query(
      `UPDATE character_quests SET state = 'done', completed_at = now() WHERE character_id = $1 AND quest_id = $2 AND state = 'active'`,
      [characterId, questId],
    );
    if (done.rowCount === 0) {
      const prev = await tx.query('SELECT 1 FROM character_quests WHERE character_id = $1 AND quest_id = $2', [characterId, questId]);
      throw conflict(prev.rowCount === 0 ? 'QUEST_NOT_ACTIVE' : 'QUEST_DONE');
    }
    await addItem(tx, characterId, quest.need.itemCode, -quest.need.quantity, 'quest', questId);
    await addMeso(tx, characterId, quest.meso, 'quest', questId);
    if (quest.reward !== undefined) await addItem(tx, characterId, quest.reward.itemCode, quest.reward.quantity, 'quest', questId);
    const next = addExp(me.level, me.exp, quest.exp);
    await tx.query('UPDATE characters SET level = $2, exp = $3 WHERE id = $1', [characterId, next.level, next.exp]);
    return characterState(tx, characterId);
  });
  await updateLevelRanking(redis, [{ id: state.id, region: state.region, level: state.level, exp: state.exp }]);
  return state;
}

/** 전사로 전직. 이미 전사면 그대로 성공이다. */
export function advanceJob(pool: Pool, characterId: number, job: number): Promise<CharacterState> {
  if (job !== JOB_WARRIOR) throw badRequest('INVALID_JOB');
  return withTx(pool, async (tx) => {
    const me = (await lockCharacters(tx, [characterId])).get(characterId)!;
    if (me.level < WARRIOR_LEVEL) throw conflict('LEVEL_TOO_LOW');
    await tx.query('UPDATE characters SET job = $2 WHERE id = $1 AND job = $3', [characterId, job, JOB_BEGINNER]);
    return characterState(tx, characterId);
  });
}

/** 스킬 한 단계 올리기. 연타로 두 번 처리되지 않게 멱등 키를 받는다(남은 포인트가 있으면 두 번째도 성공하기 때문이다). */
export function raiseSkill(pool: Pool, idemKey: string, characterId: number, skillCode: number): Promise<CharacterState> {
  const skill = SKILLS[skillCode];
  if (skill === undefined) throw notFound('skill');
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'skill.raise', { characterId, skillCode }, async () => {
    await lockCharacters(tx, [characterId]);
    const before = await characterState(tx, characterId);
    if (before.job !== skill.job) throw conflict('WRONG_JOB');
    if (before.sp < 1) throw conflict('NO_SKILL_POINT');
    if ((before.skills.find((s) => s.code === skillCode)?.level ?? 0) >= skill.maxLevel) throw conflict('SKILL_MAX');
    await tx.query(
      `INSERT INTO character_skills (character_id, skill_code, level) VALUES ($1, $2, 1)
       ON CONFLICT (character_id, skill_code) DO UPDATE SET level = character_skills.level + 1`,
      [characterId, skillCode],
    );
    return characterState(tx, characterId);
  }));
}
