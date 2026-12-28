# 흐름도

기능별로 요청이 어디를 거쳐 어떻게 처리되는지 그린 문서입니다. 각 흐름을 그렇게 정한 이유는 [adr/](adr/README.md)에 있습니다.

## 1. 전체 구조

```mermaid
flowchart LR
    C["유저 클라이언트"]
    subgraph MSW["MSW 월드 (채널마다 인스턴스 1개)"]
        W["월드 서버 (Lua)<br/>전투 · 이동 · 몬스터 AI · 드롭 판정"]
    end
    subgraph BE["백엔드"]
        A["API 서버 (Node.js)"]
        P[("PostgreSQL<br/>잔액 · 원장 · 매물 · 우편")]
        R[("Redis<br/>세션 · 채널 인원 · 랭킹 · 캐시 · 요청 제한")]
    end
    C <-->|"MSW 내부 통신"| W
    W -->|"HTTPS, 서버 키<br/>인스턴스당 분당 120회"| A
    A --> P
    A --> R
```

- 유저 클라이언트는 백엔드를 직접 부르지 않습니다.
- 정합성이 필요한 데이터는 PostgreSQL에, 빠르게 걸러내거나 다시 만들 수 있는 데이터는 Redis에 둡니다.

## 2. 요청을 보내는 세 가지 방식

```mermaid
flowchart TD
    E["월드 서버에서 일이 생김"] --> Q{"한 유저의 상태를 바꾸고<br/>결과를 기다리는가?"}
    Q -->|"예: 거래소 구매, 우편 수령"| D["바로 요청<br/>거래소 · 상점 · 강화 · 스킬은 고유 키<br/>우편 수령 · 취소 · 착용 · 퀘스트는 상태로 중복 방지"]
    Q -->|"아니오"| F{"자주 일어나는가?"}
    F -->|"예: 사냥 보상"| B["5초씩 모아 한 묶음으로<br/>분당 30회 이내"]
    F -->|"아니오: 랭킹, 채널 인원,<br/>거래소 목록, 시세"| S["누가 열었을 때 받아서<br/>3~15초 기억해 두고 나눠 줌"]
```

그림의 4xx 코드(429, 409)는 API의 기본 응답입니다. 월드 서버는 `x-error-in-body` 헤더를 붙여서, 같은 오류를 `200 { error: "코드" }`로 받습니다. MSW의 HTTP 함수가 실패한 응답의 내용을 돌려주지 않기 때문입니다([ADR 0015](adr/0015-client-ui.md)).

## 3. 거래소 구매

```mermaid
sequenceDiagram
    participant W as 월드 서버
    participant A as API 서버
    participant R as Redis
    participant P as PostgreSQL

    W->>A: POST /market/listings/{id}/buy (멱등 키)
    A->>R: 요청 제한 확인 (토큰 버킷)
    opt 한도 초과
        A-->>W: 429 RATE_LIMITED
    end
    A->>P: BEGIN
    A->>P: 멱등 키 삽입
    opt 이미 처리된 키
        P-->>A: 저장된 결과
        A-->>W: 200 (처음과 같은 응답)
    end
    A->>P: 매물 행 잠금 (FOR UPDATE)
    opt 이미 팔렸거나 취소됨
        A->>P: ROLLBACK
        A-->>W: 409 LISTING_CLOSED
    end
    A->>P: 구매자 · 판매자 행 잠금 (id 오름차순)
    A->>P: 구매자 메소 차감 (모자라면 실패)
    A->>P: 판매자 메소 지급 (수수료 5% 제외)
    A->>P: 구매자 아이템 지급
    A->>P: 매물 상태 = sold, 원장 기록, 결과 저장
    A->>P: COMMIT
    A->>R: 최저가 캐시 삭제
    A-->>W: 200 { paid, fee }
```

같은 매물에 구매 요청이 동시에 오면, 먼저 매물 행을 잠근 요청만 진행하고 나머지는 잠금이 풀린 뒤 `sold` 상태를 보고 실패합니다.

## 4. 매물 등록과 취소

```mermaid
stateDiagram-v2
    [*] --> open: 등록 (아이템을 인벤토리에서 빼서 묶어 둠)
    open --> sold: 구매 (아이템은 구매자에게, 메소는 판매자에게)
    open --> cancelled: 취소 (아이템을 판매자에게 돌려줌)
    sold --> [*]
    cancelled --> [*]
```

`open`에서 나가는 길은 둘뿐이고, 둘 다 매물 행을 잠근 상태에서만 일어납니다. 구매와 취소가 동시에 와도 하나만 됩니다.

### 거래소 창의 탭과 조회

```mermaid
flowchart LR
    T1["검색 탭"] -->|"3초 기억"| L["GET /market/listings<br/>열린 매물"]
    T2["시세 탭"] -->|"10초 기억"| H["GET /market/history<br/>최근 50건의 평균 · 최저 · 최고"]
    T3["판매 탭 · 완료 탭"] -->|"본인 것이라 기억하지 않음"| D["GET /characters/{id}/trades<br/>내 매물과 끝난 거래"]
    L --> P[("PostgreSQL<br/>market_listings")]
    H --> P
    D --> P
```

팔린 매물이 곧 거래 기록이라, 시세와 완료 탭도 같은 표에서 읽습니다.

## 5. 우편 수령

```mermaid
sequenceDiagram
    participant W as 월드 서버
    participant A as API 서버
    participant R as Redis
    participant P as PostgreSQL

    W->>A: POST /mails/{id}/claim
    A->>R: 문지기 잡기 (SET NX, 10초)
    opt 다른 요청이 처리 중
        A-->>W: 409 MAIL_CLAIM_IN_PROGRESS
    end
    A->>P: BEGIN, 캐릭터 행 잠금
    A->>P: UPDATE mails SET status = 'claimed'<br/>WHERE status = 'unread' AND 기한 내
    opt 바뀐 행 없음
        A->>P: ROLLBACK
        A-->>W: 409 이미 수령 / 기한 만료
    end
    A->>P: 메소 · 아이템 지급, 원장 기록
    A->>P: COMMIT
    A->>R: 문지기 풀기 (내가 잡은 것일 때만)
    A-->>W: 200 { meso, itemCode, quantity }
```

Redis 문지기는 연타를 DB 앞에서 걸러내는 용도이고, 중복 지급을 실제로 막는 것은 PostgreSQL의 조건부 UPDATE입니다.

## 6. 사냥 보상 모아 보내기

```mermaid
sequenceDiagram
    participant M as 몬스터 처치
    participant B as 보상 모음 (월드 서버)
    participant A as API 서버
    participant P as PostgreSQL

    Note over B: 서버 시작
    B->>B: DataStorage 에서 예전 기록 읽기<br/>(있으면 예전 번호 그대로 먼저 보냄)
    B->>A: POST /instances/boot
    A->>P: 시작 기록 삽입 (번호는 DB 가 매김)
    A-->>B: 시작값 (bootId)
    Note over B: 시작값을 받은 뒤부터 유저 로그인
    loop 사냥 중
        M->>B: 메소 · 아이템 · 경험치 추가<br/>(보내지 않고 캐릭터별로 합치기만)
        B->>B: 2초마다, 유저가 나갈 때는 바로<br/>안 보낸 보상을 DataStorage 에 기록
    end
    Note over B: 5초 경과 (나간 유저가 있거나 많이 밀렸으면 2초)<br/>최근 1분 요청 30회 미만
    B->>B: 최대 200건을 묶고 번호 부여 (시작값, 순번)
    B->>A: POST /grants/batch { instanceId, bootId, seq, grants }
    A->>P: BEGIN, 시작 기록을 잠그고 순번 확인<br/>마지막 순번보다 클 때만 진행
    A->>P: 캐릭터별로 합쳐서 메소 · 아이템 지급, 원장 기록
    A->>P: 경험치를 더하고 레벨 계산
    A->>P: 마지막 순번과 결과 저장
    A->>P: COMMIT
    alt 성공 응답 받음
        A-->>B: 200 { applied, progress, skipped, mesoCapped, itemCapped }
        Note over A,B: 없는 캐릭터의 드롭, 상한에 닿은 메소 · 아이템만 건너뜀
        B->>B: 묶음 버림, 화면의 레벨을<br/>저장된 값 + 아직 안 보낸 양으로 맞춤
    else 내용이 잘못된 묶음
        A-->>B: 200 { rejected }
        B->>B: 기록을 남기고 묶음 버림 (다시 보내도 결과가 같음)
    else 응답 못 받음 (타임아웃, 오류)
        B->>B: 묶음 유지, 새 보상은 계속 쌓음
        Note over B: 다음 주기에 같은 번호로 다시 전송<br/>백엔드는 한 번만 반영
    end
```

### 월드 서버가 죽었다가 다시 시작할 때

```mermaid
sequenceDiagram
    participant W1 as 월드 서버 (죽기 전)
    participant D as MSW DataStorage
    participant W2 as 월드 서버 (다시 시작)
    participant A as API 서버

    W1->>D: 기록 { 시작값 7, 마지막 순번 41,<br/>답을 기다리는 묶음 41, 아직 안 묶은 보상 }
    W1->>A: 묶음 (7, 41)
    Note over W1: 답을 받기 전에 죽음
    W2->>D: 기록 읽기
    W2->>A: POST /instances/boot → 새 시작값 8
    W2->>A: 묶음 (7, 41) 을 같은 내용으로 다시 전송
    A-->>W2: 이미 반영했으면 저장해 둔 답, 아니면 지금 반영
    W2->>A: 안 묶었던 보상을 (7, 42) 로 전송
    A-->>W2: 반영
    Note over W2,A: 그 뒤에 새로 생긴 보상은 (8, 1) 부터
    W2->>D: 빈 기록으로 갱신
```

예전 번호로 보내기 때문에, 기록이 실제보다 조금 뒤처져 있어도 백엔드의 순번 비교가 이미 저장된 것을 걸러 냅니다. 백엔드가 받지 않는 복구 묶음은 번호를 바꾸지 않고 버립니다.

## 7. 로그인과 중복 접속

```mermaid
sequenceDiagram
    participant W1 as 월드 서버 (채널 1)
    participant W2 as 월드 서버 (채널 2)
    participant A as API 서버
    participant R as Redis

    W1->>A: 로그인 (계정 X, 채널 1)
    A->>R: Lua 스크립트: 세션 등록, 채널 1 인원에 추가
    A-->>W1: 토큰 T1

    W2->>A: 로그인 (계정 X, 채널 2, 밀어내지 않음)
    A->>R: Lua 스크립트: 기존 세션 T1 이 있음, 바꾸지 않음
    A-->>W2: busy
    Note over W2: 채널 1 이 저장하고 로그아웃할 시간을 준다<br/>2초 간격으로 3번. 그 사이 비면 바로 로그인된다

    W2->>A: 로그인 (계정 X, 채널 2, 밀어냄)
    A->>R: Lua 스크립트 (한 번에 실행)<br/>기존 세션 T1 확인 → 채널 1 인원에서 제거<br/>→ 세션을 T2 로 교체 → 채널 2 인원에 추가
    A-->>W2: 토큰 T2, 밀려난 채널 = 1

    Note over W1: 30초마다, 채널의 접속자 전체를 한 번에
    W1->>A: 생존 신호 { 채널 1, [(X, T1), (Y, T9), ...] }
    A->>R: Lua 스크립트 (한 번에 실행)<br/>토큰과 채널이 맞는 세션만 연장<br/>기록이 없는 세션은 되살림 (Redis 재시작)
    A-->>W1: { expired: [X] }
    W1->>W1: 계정 X 의 유저를 내보냄
    W1->>A: 아직 안 보낸 보상 전송 (얻은 양)
    Note over A,R: 얻은 양을 더하므로 늦게 와도 합쳐진다<br/>T1 로 늦게 온 로그아웃은 T2 세션을 지우지 못함
```

## 8. 랭킹

```mermaid
flowchart LR
    W["월드 서버<br/>사냥 보상 묶음 (얻은 경험치)"] --> A["API 서버"]
    A -->|"1. 더해서 저장 (기준)<br/>같은 묶음은 한 번만 · 급상승은 기록"| P[("PostgreSQL")]
    A -->|"2. 사본 갱신<br/>더 큰 점수로만 · 지역 키 + 통합 키"| R[("Redis 정렬 집합")]
    R -->|"상위 N명 · 내 순위"| Q["조회"]
    P -.->|"사본이 날아가면 다시 만들기"| R

    B["월드 서버 (여러 채널)<br/>보스 데미지 묶음 보고"] -->|"보낸 쪽의 마지막 순번보다 클 때만 합산<br/>(순번 갱신과 합산이 한 트랜잭션)"| P2[("PostgreSQL<br/>보스 · 시즌 · 캐릭터별 행")]
    P2 -->|"상위 N명 (인덱스로 조회)"| Q2["조회"]
    P2 -->|"마감: 기록 · 순위 계산 · 우편 발송이<br/>한 트랜잭션, 한 번만"| M["순위 구간별 보상 우편"]
    M -.->|"마감 뒤의 보고는 closed 로 답함"| B
```

## 9. 몬스터 AI

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> CHASE: 인식 범위 안에 플레이어 (선공 몬스터) / 피격
    CHASE --> ATTACK: 공격 범위 안
    ATTACK --> CHASE: 대상이 공격 범위 밖으로
    CHASE --> RETURN: 대상 없음 / 스폰 지점에서 너무 멂 / 4초 동안 닿지 못함
    ATTACK --> RETURN: 대상 없음 / 스폰 지점에서 너무 멂
    RETURN --> IDLE: 스폰 지점 도착 (체력 전부 회복)
    IDLE --> DEAD: 체력 0
    CHASE --> DEAD: 체력 0
    ATTACK --> DEAD: 체력 0
    DEAD --> IDLE: 정해진 시간 뒤 스폰 지점에서 부활

    note right of RETURN
        복귀 중에는 피해를 받지 않고
        주변 플레이어를 무시한다
        막히거나 5초 안에 닿지 못하면
        그 자리를 새 스폰 지점으로 삼는다
    end note
    note right of IDLE
        선공하지 않는 몬스터는 맞기 전에는
        쫓지 않지만, 몸이 닿으면 피해를 준다
    end note
    note right of DEAD
        사망은 한 번만 알린다 (보상 한 번)
    end note
    note right of ATTACK
        쿨타임이 끝났을 때만 공격
        대상이 죽으면 가까운 다른 대상으로 교체
    end note
```

## 10. 피격과 반격 처리

```mermaid
flowchart TD
    S["피격 발생"] --> Q["대기열에 넣기"]
    Q --> L{"대기열에 남은 피격이 있고<br/>처리 건수가 상한 미만인가?"}
    L -->|"아니오"| END["끝: 적용된 피격 기록 반환"]
    L -->|"예"| T["하나 꺼내기"]
    T --> V{"대상이 살아 있고<br/>피해량이 0보다 큰가?"}
    V -->|"아니오"| L
    V -->|"예"| SH["패시브 목록의 복사본을 순회<br/>1회용 보호막이 있으면 피해 0, 보호막은 목록에서 제거"]
    SH --> HP["체력 차감 (남은 체력까지만), 기록 추가"]
    HP --> C{"피해를 입었고, 살아 있고,<br/>이번 피격이 반격이 아닌가?"}
    C -->|"아니오"| L
    C -->|"예"| CT["패시브 목록의 복사본을 순회<br/>반격마다 새 피격을 대기열에 추가 (반격 표시)<br/>횟수가 다 된 반격은 목록에서 제거"]
    CT --> L
```

피격 함수가 자기 자신을 다시 부르지 않고, 목록을 순회하는 동안 원본이 바뀌어도 순회에 영향이 없습니다.

## 11. 원장과 감사

```mermaid
flowchart LR
    subgraph 변경["잔액이 바뀌는 모든 경로"]
        G["드롭 반영"]
        MK["거래소 등록 · 구매 · 취소"]
        ML["우편 수령"]
        PG["상점 · 퀘스트 보상 · 주문서 사용"]
    end
    G -->|"장비"| WL["wallet.ts<br/>addMeso / addItem"]
    G -->|"메소 · 겹쳐지는 아이템: SQL 한 번에"| BAL
    G -->|"같은 트랜잭션"| LED
    MK --> WL
    ML --> WL
    PG --> WL
    PG -->|"장비 판매: 행 삭제"| LED
    WL --> BAL[("잔액<br/>characters, inventory_items")]
    WL --> LED[("원장<br/>ledger")]
    BAL --> AU{"원장 합계 = 잔액?"}
    LED --> AU
    AU -->|"다름"| X["원장을 거치지 않은 변경<br/>(버그 · 복사 의심)"]
    LED --> TR["아이템 이동 경로 추적<br/>판매자 → 구매자 → 다음 구매자"]
```

## 12. 입장부터 퇴장까지

```mermaid
sequenceDiagram
    participant U as 유저
    participant W as BackendClient
    participant M as MonsterBrain
    participant A as API 서버

    U->>W: 입장
    W->>A: 로그인 (1초에 한 명씩, 실패하면 5초 뒤 다시)
    opt 다른 채널에 접속이 남아 있음
        A-->>W: busy (2초 뒤 다시, 3번 뒤에는 밀어냄)
    end
    A-->>W: 토큰, 캐릭터 목록 (없으면 만들어서)
    loop 사냥
        U->>M: 공격 (데미지는 전투 로직이 계산)
        M->>M: 체력 0 → 사망 신호 한 번
        M->>W: 처치 보상 (경험치). 메소와 아이템은 바닥에 떨어진다
        U->>W: 줍기 (자세한 흐름은 13번)
        W->>W: 화면에 바로 반영, 보상 쌓기
    end
    W->>A: 5초마다 보상 묶음 (메소 · 아이템 · 얻은 경험치)
    A-->>W: 저장된 레벨 · 경험치
    U->>W: 퇴장
    W->>A: 남은 보상 묶음 (나간 유저가 있는 동안 2초마다)
    W->>A: 보상이 모두 저장된 유저만 로그아웃 (3초마다 한 묶음으로)
```

모든 요청은 최근 60초의 합계를 확인한 뒤에 나갑니다. 합계는 115회에서 멈추고, 그 안에서 유저 요청은 60회(한 명은 20회), 뒤에서 도는 요청은 100회까지만 씁니다. 로그인은 그보다 먼저 멈춥니다.

이 흐름은 `test/world.test.ts`가 실제 백엔드에 대고 돌립니다. `test/chaos.test.ts`는 같은 스크립트에 유실, 지연, 채널 이동을 무작위로 섞습니다. 이 두 테스트는 PC에서 Lua 엔진으로 돌립니다. 같은 스크립트를 MSW Maker에서도 실행해 플레이로 확인했고, 출시 환경에서는 실행하지 않았습니다.

## 13. 사냥 한 번: 공격부터 줍기까지

```mermaid
sequenceDiagram
    participant C as 유저 화면
    participant W as 월드 서버
    participant B as 백엔드
    C->>W: 공격 키 (스킬 번호, 방향)
    W->>W: 살아 있는지, 간격, MP, 배운 스킬 확인
    W->>W: 공격 상자 안의 몬스터에게 데미지
    W-->>C: 데미지 숫자, 타격 효과, 소리
    Note over W: 몬스터의 체력이 0이 되면
    W->>W: 경험치 지급 (파티원과 나눔), 메소·아이템을 바닥에
    C->>W: 줍기 키
    W->>W: 거리와 우선권, 장비 칸 확인, 보상 모으기에 추가
    W-->>C: 가방과 메소 갱신
    W->>B: 5초마다 보상 묶음 (쓴 포션 수 포함)
```

## 14. 캐릭터를 바꾸는 요청 (장비, 강화, 상점, 퀘스트, 스킬, 거래소 등록·구매)

```mermaid
sequenceDiagram
    participant C as 유저 화면
    participant W as 월드 서버
    participant B as 백엔드
    C->>W: 강화 버튼
    W->>W: 유저별 요청 몫, 앞 요청이 끝났는지 확인
    W->>B: 이 캐릭터의 안 보낸 보상 먼저 저장
    W->>B: 강화 요청 (멱등 키)
    B->>B: 한 트랜잭션: 주문서 차감 → 확률 → 능력치 → 결과 저장
    alt 응답을 못 받음
        W->>B: 같은 키로 한 번 더
        B-->>W: 다시 굴리지 않고 처음 결과
    else
        B-->>W: 결과와 캐릭터 전체
    end
    W->>W: 메모리의 상태 교체, 능력치 다시 계산
    W-->>C: 성공 또는 실패, 바뀐 창
```

거래소 등록과 구매의 답에는 캐릭터 전체가 없어서, 끝난 뒤 캐릭터를 한 번 다시 받습니다. 두 번 다 응답이 없으면 키를 1분 동안 남겨 두고, 유저가 같은 내용을 다시 누르면 그 키로 보냅니다([ADR 0003](adr/0003-market.md)).
