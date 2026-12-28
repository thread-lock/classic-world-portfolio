import { randomInt } from 'node:crypto';
import { withTx, type Pool, type Tx } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { ITEMS } from '../gamedata.ts';
import { idempotent } from '../idempotency.ts';
import { characterState, type CharacterState } from './character.ts';
import { addItem, lockCharacters } from './wallet.ts';

interface EquipRow { id: number; item_code: number; slot: string | null; attack: number; defense: number; upgrades: number; slots_left: number }

/** 이 캐릭터의 장비 한 개. 남의 장비 번호를 보내면 '없음'으로 답한다. 캐릭터 행을 먼저 잠근 뒤에 부른다. */
async function ownEquip(tx: Tx, characterId: number, equipId: number): Promise<EquipRow> {
  const res = await tx.query('SELECT id, item_code, slot, attack, defense, upgrades, slots_left FROM equipment WHERE id = $1 AND character_id = $2 FOR UPDATE', [equipId, characterId]);
  if (res.rowCount === 0) throw notFound('equipment');
  return res.rows[0] as EquipRow;
}

/** 장비 입기. 같은 자리에 입고 있던 것은 가방으로 돌아간다. 이미 입고 있으면 그대로 성공이라 다시 보내도 안전하다. */
export function equip(pool: Pool, characterId: number, equipId: number): Promise<CharacterState> {
  return withTx(pool, async (tx) => {
    const me = (await lockCharacters(tx, [characterId])).get(characterId)!;
    const row = await ownEquip(tx, characterId, equipId);
    const def = ITEMS[row.item_code];
    if (def?.slot === undefined) throw badRequest('NOT_EQUIPMENT');
    if (me.level < (def.reqLevel ?? 1)) throw conflict('LEVEL_TOO_LOW');
    await tx.query('UPDATE equipment SET slot = NULL WHERE character_id = $1 AND slot = $2 AND id <> $3', [characterId, def.slot, equipId]);
    await tx.query('UPDATE equipment SET slot = $2 WHERE id = $1', [equipId, def.slot]);
    return characterState(tx, characterId);
  });
}

export function unequip(pool: Pool, characterId: number, equipId: number): Promise<CharacterState> {
  return withTx(pool, async (tx) => {
    await lockCharacters(tx, [characterId]);
    await ownEquip(tx, characterId, equipId);
    await tx.query('UPDATE equipment SET slot = NULL WHERE id = $1', [equipId]);
    return characterState(tx, characterId);
  });
}

export interface EnhanceResult { success: boolean; equipId: number; state: CharacterState }

/**
 * 주문서 강화. 주문서 한 장과 강화 횟수 하나를 쓰고, 정해진 확률로 능력치가 오른다.
 *
 * - 확률은 백엔드가 굴린다. 월드 서버나 화면이 결과를 정해 보내면 항상 성공하는 요청을 만들 수 있다.
 * - 주문서 차감, 횟수 차감, 능력치 변경, 결과 저장이 한 트랜잭션이다. 응답을 못 받아 같은 키로 다시 보내면 다시 굴리지 않고
 *   처음 결과를 준다. 실패를 확인하고 같은 요청을 다시 보내 결과를 바꾸는 일을 막는다.
 */
export function enhance(pool: Pool, idemKey: string, characterId: number, equipId: number, scrollCode: number, roll: () => number = () => randomInt(100)): Promise<EnhanceResult> {
  const scroll = ITEMS[scrollCode]?.scroll;
  if (scroll === undefined) throw badRequest('NOT_SCROLL');
  return withTx(pool, (tx) => idempotent(tx, idemKey, 'equip.enhance', { characterId, equipId, scrollCode }, async () => {
    await lockCharacters(tx, [characterId]);
    const row = await ownEquip(tx, characterId, equipId);
    if (ITEMS[row.item_code]?.slot !== scroll.slot) throw conflict('SCROLL_MISMATCH');
    if (row.slots_left <= 0) throw conflict('NO_UPGRADE_SLOT');
    await addItem(tx, characterId, scrollCode, -1, 'enhance', equipId);
    const success = roll() < scroll.percent;
    await tx.query(
      'UPDATE equipment SET slots_left = slots_left - 1, upgrades = upgrades + $2, attack = attack + $3, defense = defense + $4 WHERE id = $1',
      success ? [equipId, 1, scroll.attack, scroll.defense] : [equipId, 0, 0, 0],
    );
    return { success, equipId, state: await characterState(tx, characterId) };
  }));
}
