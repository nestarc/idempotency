# 배포 tarball 소비자 검증

소스 저장소 밖의 독립 프로젝트에 실제 `npm pack` tarball을 설치하고, 공개 import 경로·선택 의존성·strict TypeScript·Nest 부팅/종료를 검사한다. README의 도입 예제는 TypeScript로 타입 검사한 **동일한 파일을 emit하여 실행**한다. 실행기는 [`scripts/consumer-package.mjs`](../../scripts/consumer-package.mjs)다.

## 실행

저장소 루트에서 실행한다. 실제 서비스 검증에서는 fixture가 생성하는 전용 Redis 키와 Postgres 테이블을 사용할 수 있어야 한다.

```sh
npm ci
TEST_REDIS_URL=redis://127.0.0.1:6379 \
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/idempotency \
node scripts/consumer-package.mjs
```

기본 실행은 저장소를 빌드하고 tarball을 만든다. 이미 만든 tarball 또는 baseline을 검사하려면 아래 옵션을 사용한다.

```sh
node scripts/consumer-package.mjs --tarball /absolute/path/candidate.tgz
node scripts/consumer-package.mjs --baseline /absolute/path/baseline-0.4.0.tgz
node scripts/consumer-package.mjs --skip-services
node scripts/consumer-package.mjs --nest 12
node scripts/consumer-package.mjs --tarball /absolute/path/candidate.tgz \
  --nest 10 --peer-profile minimum --output /tmp/fresh-consumer-evidence
```

`--nest 10|11|12`과 `--peer-profile representative|minimum`으로 출시 matrix를 선택한다. 기본값은 `11`과 `representative`다. `--output`은 **상위 디렉터리가 존재하는 절대 경로이며 아직 존재하지 않는 디렉터리**여야 한다. 저장소 밖에서만 실행하며 상위 `node_modules`가 없어야 한다. CI에서는 `$RUNNER_TEMP` 아래를 사용한다. Node 22/24 × Nest 10/11 × 두 peer profile에서 소스와 tarball을 검사하고 각 Nest 11 작업에서 동일한 tarball로 Nest 12 소비자도 검사한다. 모든 소비자에서 Express와 Fastify로 실제 HTTP 요청을 실행한다. 버전 원본과 개발 테스트 설치 명령은 [`scripts/release-matrix.mjs`](../../scripts/release-matrix.mjs)에서 함께 관리한다.

`--baseline`은 기존 루트 MemoryStorage import와 선언 파일의 드라이버 의존성 실패를 자동 재현한다. `--skip-services`는 명시적인 부분 검증이다. Redis/PG 소비자도 공식 어댑터와 예제를 import하고 타입 검사를 수행하지만, Nest 부팅에는 MemoryStorage를 사용하며 실제 어댑터·sweep·외부 연결 소유권 smoke를 `SKIP`으로 기록한다. 서비스 없이 실행한 결과만으로 S2, S7 또는 S8의 실제 어댑터 검증을 완료 처리하지 않는다. Memory HTTP 예제는 이 옵션에서도 실행하므로 loopback port를 열 수 있어야 한다.

## Fixture 구조와 설치 계약

각 `memory/`, `redis/`, `postgres/` 디렉터리에는 독립 `package.json`, `tsconfig.json`, `consumer.ts`, `examples.ts`, `runtime.cjs`가 있다. 실행기는 선택한 디렉터리의 내용을 격리 프로젝트 루트에 복사하고 공통 파일은 `common/`으로 복사한다. 따라서 소스 위치에서 직접 `tsc`를 실행하는 대신 실행기를 사용한다. `examples.ts`와 공통 등록 예제는 `compiled/`에 emit하고 `runtime.cjs`에서 호출한다. Memory의 `quickstart.ts`는 tarball 안의 README `// app.module.ts` 블록과 줄바꿈·앞뒤 공백을 제외한 동일성을 검사한다. 문서 예제를 수정하면 이 파일도 함께 갱신한다.

| 항목                                     | 고정 버전 / 계약                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| Node                                     | 지원 matrix 22/24; 실행 환경의 정확한 버전을 기록                                       |
| Nest common/core/testing/Express/Fastify | 각각 10.4.22, 11.1.18, 12.7.2로 모든 Nest 패키지의 버전을 맞춘다 |
| Memory serializer 예제                   | `class-transformer` 0.5.1                                                               |
| reflect-metadata / rxjs                  | 0.2.2 / 7.8.2                                                                           |
| TypeScript / @types/node                 | Nest 10·11은 5.7.3 / 20.19.39, Nest 12는 5.9.3 / 24.19.5                                                                        |
| Memory                                   | `pg`, `ioredis`, `@types/pg` 모두 없음                                                  |
| Redis                                    | representative `ioredis` 5.10.1 / minimum 5.0.0; `pg`와 `@types/pg` 없음                |
| Postgres                                 | representative `pg`/`@types/pg` 8.20.0 / minimum 둘 다 8.11.0; `ioredis` 없음           |

Postgres는 어느 profile에서도 먼저 `@types/pg` 없이 설치하여 해당 Nest 버전에서 검사하는 각 resolution 모드의 TS7016을 기대된 실패로 확인한 뒤, 선택한 버전의 타입 패키지를 명시적으로 설치한다. `minimum`은 선언한 **선택 peer 세 개**의 하한 검사다. Nest의 모든 minor/patch 또는 모든 전이 의존성 하한 검사를 뜻하지 않는다.

모든 소비자는 `strict: true`, `skipLibCheck: false`를 사용한다. Nest 10·11은 `node`, `node16`, `nodenext`를 검사한다. Nest 12는 ESM을 동기 로드할 수 있는 Node에서 `nodenext`로 검사한다. 이는 현재 CommonJS 배포물을 소비하는 검사이며 ESM 배포물 제공이나 모든 TypeScript/Nest 버전의 지원을 입증하지 않는다.

`common/public-api.ts`는 루트의 공개 storage/options/callback/event 타입과 상수를 사용한다. 어댑터 타입은 각각 `@nestarc/idempotency/redis`, `@nestarc/idempotency/postgres`에서 가져온다. Postgres sweep 타입과 클래스도 Postgres 경로에서 검사한다. 런타임 검사는 SQL 공개 경로와 차단된 내부 `dist/`, `src/` 경로도 확인한다.

Memory 런타임은 DB 드라이버 없이 두 어댑터 경로를 import할 수 있는지, `connection`으로 생성할 때 빠진 드라이버와 설치 명령을 설명하는 오류가 발생하는지도 검사한다. 실제 Memory/Redis/PG smoke는 Nest `create/init/close` 안에서 동시 생성 8개의 소유자 1개 보장, 패자 token 미발급, stale token의 complete/delete 거절, 완료 응답·TTL의 재완료 불변성, 잘못된 TTL 거절, `create/get/complete/delete` 결과를 검사한다. 로그의 `PASS` 문자열은 판정 조건이 아니며 모든 단언이 완료된 프로세스의 종료 코드를 검사한다. Redis는 실행별 prefix 아래 생성된 HTTP 응답 키까지 정리하고 클라이언트를 닫는다. Postgres는 실행별 테이블을 만들고 검사 후 삭제하며 pool을 닫는다.

공통 [`http-contract.ts`](common/http-contract.ts)는 설치한 패키지의 실제 Memory/Redis/Postgres storage를 각각 Nest interceptor에 등록하고 TCP 요청으로 핵심 흐름을 검증한다. 첫 handler를 명시적으로 대기시킨 동안 동일 요청은 409, 변경 payload는 422여야 한다. 첫 요청이 완료된 뒤 동시 재요청 4개는 원래 status/body/content-type을 반환하고 handler 실행 횟수는 1이어야 한다. 별도 키는 handler를 다시 실행하여 다른 receipt를 생성해야 한다. 임의 sleep이나 `PASS` 출력으로 성공을 추정하지 않는다. HTTP 요청에는 5초 제한을 두며 대기 중인 handler는 실패 경로에서도 해제한다.

### 위임 요청의 HTTP 재생과 업무 중복 방지

[`postgres/delegated-action.ts`](postgres/delegated-action.ts)는 인증 가드가 확인한 고객사·사용자·실행자 조합으로 HTTP 키를 격리한다. HTTP 응답 본문에는 접수 ID만 저장한다. 다른 도구 호출 ID, 서로 다른 HTTP 키를 사용한 동시 요청, 메모리 캐시를 버린 앱 재시작을 거쳐도 PostgreSQL에서 고객사별 같은 예약의 좌석 수는 한 번만 증가한다. 권한 회수 후에는 재생과 상세 조회가 모두 거부된다. 테스트 전용 데이터베이스에 스키마 생성 권한이 필요하며, 실행별 스키마는 종료 시 삭제한다.

## S7 실행 가능한 도입 예제

| 예제 파일                                                | 실제 검증 범위                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`common/module-examples.ts`](common/module-examples.ts) | `forRoot`와 `forRootAsync`의 `useFactory`/`useClass`/`useExisting`; 공식 storage/options token, imports/inject 연결, factory 인스턴스 재사용, TestModule compile/init/close                                                                    |
| [`memory/quickstart.ts`](memory/quickstart.ts)           | 배포 README 코드와 동일성 검사; 그대로 compile/init; curl 예제와 같은 첫 요청 201 및 정상 replay; close                                                                                                                                        |
| [`memory/examples.ts`](memory/examples.ts)               | quickstart의 전역/컨트롤러/메서드 interceptor 등록; HTTP 201 및 정상 replay; idempotency→serializer 순서와 제외 필드 미노출; payload 변경 422; 검증된 tenant/user 별 격리; 인증 회수 후 replay 전에 401; 고정 outcome 관측                     |
| [`memory/http-adapters.ts`](memory/http-adapters.ts)     | Express와 Fastify 각각 NestFactory create/init/listen; 실제 TCP 첫 요청 201·정상 replay·본문/Content-Type 일치·payload 변경 422·handler 1회·close                                                                                              |
| [`redis/examples.ts`](redis/examples.ts)                 | 공식 `new RedisStorage({ client, keyPrefix })`; 모든 sync/async 모듈 등록; Nest close 뒤 외부 client PING 성공; async `connection`으로 만든 실제 client는 close 뒤 end 상태                                                                    |
| [`postgres/examples.ts`](postgres/examples.ts)           | 공식 `new PostgresStorage({ pool })`; 모든 sync/async 모듈 등록; README sweep provider wiring compile/init/close; 동일 Pool로 실제 만료 row만 제거하고 기존 HTTP 응답 row와 유효 row 보존; Nest close 뒤 외부 Pool SELECT 성공; async `connection`으로 만든 실제 Pool은 close 뒤 종료 |

Memory의 인증 토큰 목록은 테스트용 verifier다. 실제 서비스는 자신이 검증한 인증/권한 정보를 사용한다. HTTP 예제의 결제 handler는 영속 업무 원장이나 실제 결제 provider가 아니며, 업무 중복 방지와 결과 불명 조정은 [도입 recipe](https://github.com/nestarc/idempotency/blob/5dca8af4ef66bf861cd7e264c6975ab2a3f9ab62/docs/adoption-recipes.md) 및 해당 회귀 검증의 범위다. `client`/`pool`로 주입한 외부 연결은 호출자가 마지막 `quit()`/`end()`를 수행한다. fixture는 Nest 종료가 이 외부 연결을 닫지 않았음을 확인한 뒤 정리한다. `connection` 구성은 공개 `clientFactory`/`poolFactory`로 실제 생성된 연결을 관찰하고 Nest가 어댑터 소유 연결을 종료했는지 별도로 확인한다.

## 격리와 증거

실행기는 macOS의 `/private/tmp/idempotency-consumers-*` 또는 Linux의 `/tmp/idempotency-consumers-*`에 프로젝트와 결과를 보존한다. `NODE_PATH`와 `NODE_OPTIONS`를 제거하고 Node의 전역 검색 경로를 끄며, 상위 `node_modules`와 설치 패키지 symlink가 없는지 검사한다. 별도 lockfile을 생성한 뒤 `npm ci`로 설치한다. 두 과정 모두 `--strict-peer-deps`를 사용한다.

실행 결과 디렉터리에는 tarball SHA-256, 실행 환경, Git 기준점과 working tree 상태, `summary.json`, 명령별 로그, tarball 파일 목록, 소비자별 `package-lock.json`과 설치 목록이 남는다. summary의 `nestMajor`, `peerProfile`, `versions`에 선택값과 정확한 pin을, `consumers.*.installedVersions`에 실제 설치한 직접 의존성 버전을 기록한다. HTTP 결과는 `memory-express-http`, `memory-fastify-http`로 따로 기록한다. 직접 의존성은 fixture와 공통 matrix 설정에서 고정되며 전이 의존성까지 같은 설치를 재현하려면 해당 실행에서 보존한 lockfile을 사용한다. 보존할 때 `node_modules`를 제외하고 실행 결과·lockfile·로그를 함께 수집한다.

S8은 성공/기대된 실패/생략 결과와 실제 서비스 환경을 함께 인계받아 최종 지원 matrix를 다시 실행한다. 최종 증거는 [S2 작업 문서](https://github.com/nestarc/idempotency/blob/5dca8af4ef66bf861cd7e264c6975ab2a3f9ab62/docs/1.0.0/work-items/S2-consumer-package.md), [S7 작업 문서](https://github.com/nestarc/idempotency/blob/5dca8af4ef66bf861cd7e264c6975ab2a3f9ab62/docs/1.0.0/work-items/S7-adoption-docs.md), [S8 작업 문서](https://github.com/nestarc/idempotency/blob/5dca8af4ef66bf861cd7e264c6975ab2a3f9ab62/docs/1.0.0/work-items/S8-release-validation.md)에 기록한다.

## 검증 범위 구분

`consumer.ts`, `common/public-api.ts`와 `@ts-expect-error` 항목은 공개 선언의 소비 가능성과 금지된 타입을 검사한다. 이 타입 검사를 런타임 기능 검증으로 계산하지 않는다. `common/baseline.ts`와 실행기의 `--baseline` import 검사는 0.4.0의 선택 드라이버 의존성 실패를 재현하는 최소 fixture이며 최신 기능 예제로 교체하지 않는다. 실행기가 사용하지 않던 중복 `baseline.cjs`는 제거했다. 패키지와 TypeScript의 고정 버전은 지원 matrix의 의도적인 검증 기준이다.

`tests/release/release-gates.integration.mjs`의 합성 JSON·tar archive는 증거 검증기의 거절 조건만 검사한다. 실제 Git commit, 서비스 또는 실행 가능한 패키지를 입증하지 않으며, 실제 배포 검증은 이 소비자 실행기와 출시 matrix가 담당한다.
