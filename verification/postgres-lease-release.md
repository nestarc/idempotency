# PostgreSQL processing leases · release review

## Decision

This pre-release review recommended **1.2.0** as an opt-in addition to 1.1.0.
The measurements below precede the version bump. See the [release workflow
runs](https://github.com/nestarc/idempotency/actions/workflows/release.yml)
for the versioned artifact and its validation.

The [I01 study](i01/completion.md) established two separate requirements.
Check whether the **current attempt** can still write, and keep a durable
record of **which command** has already succeeded. This API covers the
first requirement. The [charge example](../README.md#guarding-business-writes-with-the-processing-lease)
shows how the application can satisfy the second.

## What the API protects

| Boundary | Behavior |
| --- | --- |
| Handler | `requireIdempotencyLease(req)` resolves the actual intercepted request. The frozen handle has no enumerable state. Only the issuing adapter can consume it, once. Cancellation revokes it. An already submitted commit may still finish. |
| PostgreSQL | Lock the row by scoped key, require exactly one row, then check the token, PROCESSING state, nullable fingerprint and `expires_at > clock_timestamp()` in a fresh statement. Recheck after the callback. A failed check raises `IdempotencyLeaseLostError` (409). |
| Managed | `storage.withLease(lease, work)` checks out one client and requires a COMMIT acknowledgement. Discard the connection on uncertain commit or failed rollback. |
| Host-owned | `storage.withLeaseInTransaction(lease, client, work)` uses a savepoint. An explicit transaction on a pinned session is required. A failed check reverts the guarded writes. If savepoint recovery fails, the host must abort the entire transaction. Success keeps the row locked until the outer transaction ends. |
| HTTP | A consumed guard that fails or is still pending cannot supply a cached success. A handler error after consumption leaves the request record untouched, even on a known rollback. Reconcile before retrying. Ordinary handlers keep existing cleanup and replay behavior. |

The callback receives only a query interface. All business SQL must use that
interface, run on the intended database and schema, and complete before the
callback returns. The statement checks catch accidental transaction control.
Trusted application code still controls the SQL, session and outer transaction.
Never accept caller-supplied SQL. Keep row-lock order consistent across writers.

The last check occurs **before** commit. Wall time can advance between those
events. A host must validate the outer COMMIT, propagate errors and await it
before returning HTTP success. A host that swallows an outer rollback can
still cache an invalid result. Persist the receipt, original result and
business write together. HTTP capture remains a separate operation.
A lost acknowledgement requires a lookup by durable business key. External
effects, asynchronous delivery and continuous failover need separate controls.

## Adoption and rollback

1. Keep the existing PostgreSQL request table. No new columns, replay format,
   public subpaths or required peers are introduced. Existing raw-token
   storage methods retain their contract. The protected transaction methods
   target PostgreSQL. Memory and Redis have no equivalent transaction boundary.
2. Provision the application's unique business key and canonical digest.
   Establish how to recover prior results for outstanding commands before
   enabling the route. Hold ambiguous historical commands for reconciliation.
   Keep receipts through the full retry, restore and delayed-delivery horizon.
3. Authorize the caller before replay and scope the key to the endpoint and
   allowed audience. Include the command and normalized payload in the digest.
   Ensure every writer uses the same uniqueness rule. Keep this rule during
   rolling upgrades and rollback.
4. Enable per route. Monitor lock waits, connection pool usage, 409s, command
   conflicts, stale completions and reconciliation backlog. Set finite query
   timeouts and a processing TTL that covers expected contention. Drain
   in-flight work before switching writers. On rollback preserve the receipt
   ledger and reconcile unknown outcomes before reopening affected commands.

## Evidence

See the [handler tests](../tests/idempotency-lease.spec.ts),
[real database tests](../tests/storage/postgres.lease.spec.ts),
[installed HTTP consumer](../tests/consumers/postgres/lease.ts) and
[Actions transaction probe](i01/adoption/postgres.integration.mjs).
The original AnTT models cover the research rules. TypeScript, the database
driver and the HTTP lifecycle are exercised by tests.

### Local checks on the unversioned change

The review used base commit `e07af25`, Node 22.24.0 and 24.23.0 on macOS
arm64, PostgreSQL 16.16 and Redis 7.4.12. The local archive has
113 files and SHA-256
`944cb9e7536a54839b144d252693020832e0d2f26ae3deafcaa3e683ce953036`.
The local manifest still reads 1.1.0. The published 1.1.0 lacks this API.

- The build, lint, TypeScript, 81 release-gate tests and seven existing
  [mutation probes](../tests/mutation/README.md) passed. Node 24 with Nest 11
  and representative drivers covered 98.78% of lines and 95.16% of branches.
- The full I01 sequence passed, including 1,132 generated paths and 14,260
  steps. The package probe originally picked up an old incremental compiler
  cache in the local output directory. After switching to an isolated build,
  I01-13 passed again with the same archive hash as the release review.
  Actions 0.2.0 rolled back an outer transaction after a successful callback,
  committed a separate request and replayed it without running the handler.
- A separate local check compiled the charge example and exercised it through
  Nest. A repeated command returned its first receipt after expiry, a changed
  amount returned 422 and two tenants each had one charge. In another check,
  a driver wrapper suppressed one acknowledgement **after** a real COMMIT.
  The first connection was discarded. The live retry returned 409, then
  recovery after expiry returned the first receipt with one durable effect.
  That injection simulated response loss at the driver boundary.

The aggregate local release gate accepted all **8 of 8** cells on the same
archive. Each cell passed **1,123 tests in 48 suites**, including 17 lease
lifecycle cases and 13 real PostgreSQL lease cases, with zero skips or todos.

| Dimension | Local coverage |
| --- | --- |
| Source suites | Node 22 and 24 × Nest 10.4.22 and 11.1.18 × both peer profiles |
| Minimum peers | pg and @types/pg 8.11.0, ioredis 5.0.0 |
| Representative peers | pg and @types/pg 8.20.0, ioredis 5.10.1 |
| Installed package | The eight combinations above plus Nest 12.7.2 in the four Nest 11 jobs |
| HTTP behavior | All 12 installations passed on both Express and Fastify, including outer rollback, concurrent keys, replay, expiration recovery and a conflicting seat request |

The matrix ran on uncommitted changes with `--allow-dirty`. Only research
files and the review report changed after the final matrix snapshot.
The local review did not publish or tag a release.

Four additional local fault injections used disposable source copies. Each
change caused its intended PostgreSQL assertion to fail. The unchanged
baseline passed all 13 database cases.

| Change in test copy | Failure detected |
| --- | --- |
| Omit token equality | Old worker enters after takeover |
| Omit FOR UPDATE | A concurrent NOWAIT lock succeeds while work is pending |
| Use transaction-start time | A worker enters after the deadline while waiting for a lock |
| Skip the final check | An expired worker commits a tentative write |

For reproduction, use the [release validation steps](../.github/workflows/release-validation.yml)
in isolated checkouts with dedicated PostgreSQL and Redis instances.
The [release runner](../scripts/release-validation.mjs) accepts
`--allow-dirty` only for local evidence. Use the same tarball in every cell.
For the integration probe with a built Actions checkout run

```sh
ACTIONS_DIR="${ACTIONS_DIR:-$PWD/../actions}" sh verification/i01/postgres/run.sh --adoption
```

Run `sh verification/i01/complete.sh` for the full I01 sequence.
Before publishing, update the README release banner and installation range,
update the package and lockfile versions, move the
Unreleased entry into the changelog, verify a clean versioned build and
all eight jobs, then use the [tagged release workflow](../.github/workflows/release.yml)
with the verified artifact.
