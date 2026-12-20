# I01-13 · Idempotency completion and product assessment

> This report records the original study. The [current replay](frozen/README.md)
> checks the frozen histories without Rattle or AnTT. It does not recheck the
> historical proofs. The original runner and commands are preserved at
> `b8f45af`.

**I01-1 through I01-13 passed their scoped research checks.**
For a PostgreSQL business change, require a live processing token and
a unique durable command record in the same transaction as the effect.
Keep the first fingerprint and result as long as exact replay is promised.
An expired request cache alone cannot establish whether the work happened.

**Retain the v1.1.0 storage contract.** Treat the
manual approval, retention and failover protocols as experimental host
integrations. The package does not enforce these rules automatically.
No release or migration accompanies this assessment.

## Evidence

| Stage                                | Checked result                                                                                                                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [I01-1](README.md)                   | Twelve schedules and four policies distinguished request ownership from business effects. MemoryStorage matched 192 operations.                                                                           |
| [I01-2](postgres/README.md)          | All 48 PostgreSQL runs matched the model. Five additional lock and time checks passed.                                                                                                                    |
| [I01-3](antt/README.md)              | Live ownership, a durable key and the first receipt were checked in AnTT. Removing either guard reproduced failures.                                                                                      |
| [I01-4](paths/README.md)             | Across 283 paths per policy, the combined policy had zero late writers and zero duplicates. Ownership alone gave 121 duplicate paths. A key alone allowed 90 late writers.                                |
| [I01-5](fingerprint/README.md)       | 119 decisions in 32 histories distinguished replay from content conflict.                                                                                                                                 |
| [I01-6](recovery/README.md)          | 217 lookups included first-read recovery after each of 100 contested acquisitions.                                                                                                                        |
| [I01-7](budget/README.md)            | Ten histories preserved shared automatic recovery budgets and created seven tickets exactly once.                                                                                                         |
| [I01-8](manual/README.md)            | Fifteen tickets and five application kills produced no duplicate effect.                                                                                                                                  |
| [I01-9](renewal/README.md)           | Eleven tickets spanned 22 approval rounds. All 70 retired-round calls were refused.                                                                                                                       |
| [I01-10](limits/README.md)           | Six tickets, four process kills, five holds and one completion. Eight claims and 13 projections passed.                                                                                                   |
| [I01-11](retention/README.md)        | Seven protected histories and one unsafe deletion control. Seven claims and nine projections passed.                                                                                                      |
| [I01-12](failover/README.md)         | A sealed batch of 100 effects survived two ownership changes. Eleven claims and 13 projections passed. An unsafe restore repeated an effect.                                                              |
| [I01-13](adoption/postgres.integration.mjs) | A local npm tarball exposed the documented PostgreSQL adapter. The former token failed after takeover. Two distinct request keys could both be acquired and a host unique constraint admitted one effect. |

The final three proof extensions checked 26 named claims and 35 projections.
Ten altered projections were rejected. These are separate theorems over
abstract protocols. Real database runs check selected schedules and concrete
adapter behavior. They do not constitute a proof of all implementation paths
or a single combined distributed system.

## Product boundary

The [storage interface](../../src/interfaces/idempotency-storage.interface.ts)
offers atomic acquisition and token-checked completion and deletion within
the request lifetime. The [interceptor](../../src/idempotency.interceptor.ts)
can handle contention, compare fingerprints and replay supported cached
responses. Its default endpoint scope does not by itself isolate tenants
or users. Authenticate and authorize before replay, scope requests to the
proper caller, and include every business-relevant field in the fingerprint.

The [PostgreSQL adapter](../../src/storage/postgres.storage.ts) protects its
own request record. Its SQL uses transaction-relative `now()`. An expired
or failed cache completion can follow a successful handler effect. A second
request key or an expired response can therefore reach the handler again.
The [public schema](../../sql/init.sql) contains no independent business
receipt, review ticket, admission or recovery authority.

| Adoption question                                           | Recommendation                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Can a host use the request cache today?                     | Yes, within its documented response formats, TTLs and configured scope.                                                                                                                                            |
| Can the interceptor alone promise a single business commit? | No. Add application-owned uniqueness, live ownership checks after lock waits and atomic persistence.                                                                                                               |
| Can old responses be deleted safely?                        | Retain evidence while the command remains admissible. A compact marker supports conflict detection only. Permanent closure must prevent new enrollment and cover every caller.                                     |
| Will every manual review complete?                          | Only with sufficient authority, time, capacity, matching content and eventual service. Otherwise preserve a hold or escalate for human review. A manual hold does not cancel an independently authorized original. |
| Is recovery automatic after primary loss?                   | The fixed-batch experiment requires a surviving independent witness and a complete verified backup. It makes no promise about subsequent unsealed writes or external effects.                                      |

## Conditions before shipping a broader guarantee

These findings describe the 1.1.0 baseline. The subsequent
[lease API review](../postgres-lease-release.md) covers the handler and
host transaction interface and its separate package checks.

1. Provide a supported way for the handler to obtain and validate the
   processing lease and join a host-owned transaction. The research
   intercepts acquisition, imports internal encoders and injects a
   transaction object with `query`. The public adapter currently expects
   a `pg.Pool`. Direct use of a low-level token does not automatically
   expose it to a handler using the interceptor.
2. Specify scope, fingerprints, receipt schema, migration, retention,
   legacy admission, conflict responses and operator authorization.
   Apply the same gate to every writer and reader, including cache hits.
3. Revalidate any shipping integration against the public installed API
   and supported runtime matrix. Define independent durability and fencing
   for live failover before promising recovery of continuous writes.
   External effects need their own delivery and reconciliation contract.

## Original reproduction and QA at `b8f45af`

Run from the Idempotency root with development dependencies installed in
both checkouts. This run used Node.js 24.23.0, PostgreSQL 16.16, the
[new AnTT kernel](antt/README.md#reproduce), Docker and the built
Actions 0.2.0 checkout. Set `ACTIONS_DIR` for a non-sibling checkout.
The suite uses disposable containers and local test processes. The final
probe builds the package and unpacks a local tarball with installed peers.

```sh
npm --prefix "${ACTIONS_DIR:-../actions}" run build
sh verification/i01/complete.sh
```

The original sequence stopped on a failure. The I01-3 command included
a new I01-2 database run. I01-10 through I01-12 can also be run individually
with `--limits`, `--retention` and `--failover` on
[the database runner](postgres/run.sh). Use `--adoption` for the tarball
probe.

Separate [repository checks](../../tests/README.md) used real temporary
PostgreSQL and Redis services with `S5_REQUIRE_REAL_STORAGE=1`. All
1,093 Jest tests in 46 suites passed with zero skips or todos. The
repository's Jest evidence checker, 81 release-gate tests, lint, TypeScript
and formatting checks passed. These local checks cover one environment.
No full publication matrix, remote CI or npm publication was run.

During the sequential run, stages 1 through 12 passed. The final package
check initially compared two spellings of the macOS temporary directory.
After resolving the expected path to its canonical form, the standalone
I01-13 rerun passed with 106 packed files and no verification files.
