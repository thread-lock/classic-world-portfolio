import type { Tx } from '../db.ts';
import { addItem } from './wallet.ts';

const STARTER_WEAPON = 1302000;

/** 캐릭터를 만들고 시작 장비를 입혀 준다. 이름이 이미 쓰이고 있으면 만들지 않고 null. */
export async function createCharacter(tx: Tx, accountId: number, name: string) {
  const res = await tx.query(
    `INSERT INTO characters (account_id, region, name)
     SELECT a.id, a.region, $2 FROM accounts a WHERE a.id = $1
     ON CONFLICT (region, name) DO NOTHING RETURNING id, region, name, level, exp, meso`,
    [accountId, name],
  );
  const created = res.rows[0] as { id: number; region: string; name: string; level: number; exp: number; meso: number } | undefined;
  if (created === undefined) return null;
  await addItem(tx, created.id, STARTER_WEAPON, 1, 'starter', null);
  await tx.query(`UPDATE equipment SET slot = 'weapon' WHERE character_id = $1`, [created.id]);
  return created;
}
