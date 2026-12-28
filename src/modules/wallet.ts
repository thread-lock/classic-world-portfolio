import type { Tx } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { isEquip, ITEMS, MAX_EQUIPMENT } from '../gamedata.ts';

/**
 * 한 캐릭터가 가질 수 있는 메소의 상한.
 * 메소는 DB 에 BIGINT 로 저장하지만 Node.js 에서는 숫자(배정밀도 실수)로 다루고, 그 숫자가 정확한 범위는 2^53(약 9,007조)까지다.
 * 그보다 작은 값으로 상한을 두어, 어떤 계산도 정확한 범위를 벗어나지 않게 한다. sql/002_limits_and_indexes.sql 의 CHECK 와 같은 값이다.
 */
export const MAX_MESO = 9_000_000_000_000_000;

/** 한 종류의 아이템을 가질 수 있는 최대 개수. quantity 열(INT)의 상한이다. */
export const MAX_ITEM_QUANTITY = 2_147_483_647;

export { MAX_EQUIPMENT };

export interface CharacterRow {
  id: number;
  region: string;
  level: number;
  exp: number;
  meso: number;
  /** 비정상 플레이로 의심되어 거래소 이용이 막힌 캐릭터. */
  restricted: boolean;
}

/**
 * 여러 캐릭터를 한 번에 잠근다. 항상 id 오름차순으로 잠그기 때문에
 * A→B 거래와 B→A 거래가 동시에 들어와도 서로를 기다리는 교착이 생기지 않는다.
 * 없는 캐릭터는 결과에 들어 있지 않다.
 */
export async function lockExistingCharacters(tx: Tx, ids: number[]): Promise<Map<number, CharacterRow>> {
  const unique = [...new Set(ids)];
  const res = await tx.query(
    'SELECT id, region, level, exp, meso, restricted FROM characters WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
    [unique],
  );
  return new Map(res.rows.map((r: CharacterRow) => [r.id, r]));
}

/** lockExistingCharacters 와 같지만, 하나라도 없으면 오류를 낸다. */
export async function lockCharacters(tx: Tx, ids: number[]): Promise<Map<number, CharacterRow>> {
  const found = await lockExistingCharacters(tx, ids);
  if (found.size !== new Set(ids).size) throw notFound('character');
  return found;
}

/** 메소를 더하거나 뺀다. 잔액이 모자라거나 상한을 넘으면 한 줄도 바뀌지 않고 오류가 난다. */
export async function addMeso(tx: Tx, characterId: number, delta: number, reason: string, refId: number | null): Promise<number> {
  if (delta === 0) return 0;
  const res = await tx.query(
    'UPDATE characters SET meso = meso + $2 WHERE id = $1 AND meso + $2 BETWEEN 0 AND $3 RETURNING meso',
    [characterId, delta, MAX_MESO],
  );
  if (res.rowCount === 0) throw conflict(delta < 0 ? 'INSUFFICIENT_MESO' : 'MESO_LIMIT');
  await tx.query(
    'INSERT INTO ledger (character_id, delta_meso, reason, ref_id) VALUES ($1, $2, $3, $4)',
    [characterId, delta, reason, refId],
  );
  return res.rows[0].meso as number;
}

/**
 * 우편에 넣을 첨부를 보내기 전에 검사한다. 받을 때 항상 실패하는 우편은 만들지 않는다.
 * 특히 보스 마감은 되돌릴 수 없어서, 잘못된 보상이 나간 뒤에는 고칠 방법이 없다.
 */
export function checkAttachment(itemCode: number | undefined, quantity: number): void {
  // 아이템 코드와 수량은 둘 다 있거나 둘 다 없어야 한다. 한쪽만 있으면 수령해도 아무것도 받지 못하는 우편이 된다.
  if (quantity < 0 || (itemCode === undefined) !== (quantity === 0)) throw badRequest('INVALID_ATTACHMENT');
  if (itemCode === undefined) return;
  if (isEquip(itemCode) && ITEMS[itemCode]?.slot === undefined) throw badRequest('UNKNOWN_EQUIPMENT');
  if (quantity > (isEquip(itemCode) ? MAX_EQUIPMENT : MAX_ITEM_QUANTITY)) throw badRequest('INVALID_ATTACHMENT');
}

/** 장비를 새로 만들어 가방에 넣는다. 캐릭터 행을 잠근 뒤에 부르므로 개수 제한을 동시에 넘지 못한다. */
async function addEquipment(tx: Tx, characterId: number, itemCode: number, count: number): Promise<void> {
  const def = ITEMS[itemCode];
  if (def?.slot === undefined) throw badRequest('UNKNOWN_EQUIPMENT');
  const have = await tx.query('SELECT count(*)::int AS n FROM equipment WHERE character_id = $1', [characterId]);
  if (have.rows[0].n + count > MAX_EQUIPMENT) throw conflict('ITEM_LIMIT');
  await tx.query(
    `INSERT INTO equipment (character_id, item_code, attack, defense, slots_left)
     SELECT $1, $2, $3, $4, $5 FROM generate_series(1, $6)`,
    [characterId, itemCode, def.attack ?? 0, def.defense ?? 0, def.upgradeSlots ?? 0, count],
  );
}

/** 아이템 수량을 더하거나 뺀다. 장비(1로 시작하는 번호)를 더하면 그 수만큼 새 장비가 생긴다. 가진 것보다 많이 빼거나 상한을 넘으면 한 줄도 바뀌지 않고 오류가 난다. */
export async function addItem(tx: Tx, characterId: number, itemCode: number, delta: number, reason: string, refId: number | null): Promise<void> {
  if (delta === 0) return;
  if (isEquip(itemCode)) {
    // 장비는 개체마다 능력치가 달라 '아무거나 몇 개'를 뺄 수 없다. 빼는 일은 장비 번호로만 한다(equipment.ts, progression.ts).
    if (delta < 0) throw badRequest('NOT_STACKABLE');
    await addEquipment(tx, characterId, itemCode, delta);
  } else if (delta > 0) {
    const res = await tx.query(
      `INSERT INTO inventory_items (character_id, item_code, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (character_id, item_code) DO UPDATE SET quantity = inventory_items.quantity + EXCLUDED.quantity
         WHERE inventory_items.quantity::bigint + EXCLUDED.quantity <= $4`,
      [characterId, itemCode, delta, MAX_ITEM_QUANTITY],
    );
    if (res.rowCount === 0) throw conflict('ITEM_LIMIT');
  } else {
    const res = await tx.query(
      `UPDATE inventory_items SET quantity = quantity + $3
       WHERE character_id = $1 AND item_code = $2 AND quantity + $3 >= 0 RETURNING quantity`,
      [characterId, itemCode, delta],
    );
    if (res.rowCount === 0) throw conflict('INSUFFICIENT_ITEM');
    if (res.rows[0].quantity === 0) {
      await tx.query('DELETE FROM inventory_items WHERE character_id = $1 AND item_code = $2 AND quantity = 0', [characterId, itemCode]);
    }
  }
  await tx.query(
    'INSERT INTO ledger (character_id, item_code, delta_qty, reason, ref_id) VALUES ($1, $2, $3, $4, $5)',
    [characterId, itemCode, delta, reason, refId],
  );
}
