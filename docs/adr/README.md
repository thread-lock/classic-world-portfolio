# 설계 결정 기록 (ADR)

기능별로 "왜 그렇게 만들었는지"를 남긴 문서입니다. 각 문서는 같은 순서로 되어 있습니다.

- **상황**: 어떤 문제를 풀어야 했는지
- **결정**: 어떻게 하기로 했는지
- **이유**: 왜 그 방법인지
- **검토했다가 고르지 않은 방법**
- **신경 쓴 부분**: 구현하면서 특히 챙긴 것
- **주의할 점**: 이 코드를 고치거나 운영할 때 알아야 할 것, 남아 있는 약점

| 번호 | 제목 | 관련 코드 |
|---|---|---|
| [0001](0001-world-backend-boundary.md) | 월드 서버와 백엔드의 역할 분담, 요청 한도 | `src/app.ts` |
| [0002](0002-wallet-ledger-idempotency.md) | 재화 변경 규칙: 원장, DB 제약, 멱등 키 | `src/modules/wallet.ts`, `src/idempotency.ts` |
| [0003](0003-market.md) | 거래소, 시세와 거래 내역 | `src/modules/market.ts`, `sql/010_market_history.sql` |
| [0004](0004-mail-claim.md) | 우편 수령 | `src/modules/mail.ts` |
| [0005](0005-grant-batching.md) | 사냥 보상 모아 보내기 | `world/logic/grant_batcher.lua`, `src/modules/grant.ts` |
| [0006](0006-session-channel.md) | 세션과 채널 인원 | `src/modules/session.ts`, `src/redis-lua/session_*.lua`, `world/logic/player_registry.lua` |
| [0007](0007-ranking.md) | 랭킹, 보스 데미지 | `src/modules/ranking.ts`, `src/modules/boss.ts`, `world/logic/boss_damage_batcher.lua` |
| [0008](0008-restriction-audit.md) | 거래 제한과 감사 | `src/modules/audit.ts` |
| [0009](0009-gameplay-logic.md) | 인게임 로직: 전투, 몬스터 AI, 반격 | `world/logic/` |
| [0010](0010-test-environment.md) | 테스트와 개발 환경 | `test/`, `src/localinfra.ts` |
| [0011](0011-redis-failure.md) | Redis와 PostgreSQL이 죽었을 때의 동작 | `src/redis.ts`, `src/db.ts`, `src/app.ts` |
| [0012](0012-exp-as-increments.md) | 경험치를 늘어난 양으로 저장하기 | `src/modules/exp.ts`, `src/modules/grant.ts`, `world/logic/grant_batcher.lua` |
| [0013](0013-grant-journal.md) | 월드 서버가 죽어도 보상을 잃지 않게 하기 | `world/logic/grant_batcher.lua`, `world/logic/storage_budget.lua`, `world/mlua/BackendClient.mlua` |
| [0014](0014-operations.md) | 운영 준비: 키 나누기, 쌓이는 데이터 정리, 지표 | `src/app.ts`, `src/modules/maintenance.ts`, `src/metrics.ts` |
| [0015](0015-client-ui.md) | 유저 화면과 클라이언트 요청 | `world/mlua/GameServer.mlua`, `world/mlua/GameClient.mlua`, `scripts/gen-ui.ts` |
| [0016](0016-progression.md) | 성장: 장비, 강화, 상점, 퀘스트, 전직, 스킬 | `src/modules/equipment.ts`, `src/modules/progression.ts`, `src/gamedata.ts` |
| [0017](0017-character-state-in-memory.md) | 접속 중인 캐릭터의 상태를 월드 서버가 들고 있기 | `world/mlua/GameServer.mlua`, `src/modules/character.ts` |
| [0018](0018-combat-in-the-world.md) | 월드 안의 전투: 몬스터, 체력, 바닥 아이템, 파티 | `world/mlua/MonsterBrain.mlua`, `world/mlua/PlayerCharacter.mlua`, `world/mlua/DropManager.mlua` |
| [0019](0019-world-build.md) | 맵을 스크립트로 조립하기 | `scripts/build-world.ts` |

흐름도는 [../FLOW.md](../FLOW.md)에 있습니다.
