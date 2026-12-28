/**
 * 경험치 곡선. world/logic/exp.lua 와 같은 규칙이다.
 *
 * 월드 서버는 화면에 바로 보여 주려고, 백엔드는 저장하려고 각자 계산한다. 한쪽만 고치면 유저가 보는 레벨과
 * 저장된 레벨이 달라지므로, 두 계산이 모든 레벨에서 같은지 test/lua.test.ts 가 비교한다.
 */
export const MAX_LEVEL = 200;

/** 해당 레벨에서 다음 레벨까지 필요한 경험치. */
export const requiredExp = (level: number): number => Math.floor(15 * level ** 2.2) + 10;

/** 경험치를 더한 뒤의 레벨과 남은 경험치. 한 번에 여러 레벨이 오를 수 있고, 최고 레벨에서는 쌓이지 않는다. */
export function addExp(level: number, exp: number, amount: number): { level: number; exp: number } {
  let left = exp + amount;
  while (level < MAX_LEVEL && left >= requiredExp(level)) {
    left -= requiredExp(level);
    level++;
  }
  return { level, exp: level >= MAX_LEVEL ? 0 : left };
}
