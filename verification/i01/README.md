# I01-1 · Worker A resumes after B takes over

**A stale completion can leave two business commits and one cached
response.** The processing token protects the storage record. The
application decides which workers may commit the business change.

## Scenario

Fix one tenant, command, caller, scoped request key and fingerprint.
A acquires token 1 at second 0. Its processing deadline is 10. A pauses
before or after committing the business change. At second 10, B acquires
token 2. At second 11 both handlers can run. B's deadline is 20. If B
completes, the response is retained until second 71.

Here is one counterexample with no business-level guard.

| Time | Operation                                   | Live record                | Committed effects |
| ---- | ------------------------------------------- | -------------------------- | ----------------: |
| 0    | A acquires the key, then pauses             | A processing               |                 0 |
| 10   | B acquires the expired key                  | B processing               |                 0 |
| 11   | B commits and gets receipt 1                | B processing               |                 1 |
| 11   | B stores receipt 1                          | B completed                |                 1 |
| 11   | A resumes, commits and gets receipt 2       | B completed                |                 2 |
| 11   | A tries to store receipt 2 and gets `stale` | B completed with receipt 1 |                 2 |

The [interceptor](../../src/idempotency.interceptor.ts#L419-L453) still
returns a successful handler's own value on stale completion. The stored
receipt and A's result can therefore differ. An [existing crash test](../../tests/regression/failure-lifecycle.real.spec.ts#L270-L301)
also counts two commits after a completed business operation loses its
processing record. I01-1 keeps the original worker alive.

## State and transitions

The [model](model.mjs) tracks a logical clock, the physical storage row,
each worker's token and handler result, and a separate list of durable
business commits. Each command is one ordered step. Numeric commands set
absolute time in seconds.

- A row is visible exactly while `now < expiresAt`. Logical expiry does
  not depend on a cleanup timer. A fresh `create` replaces an expired row
  and resets its creation time and response.
- Only the owner of a live `PROCESSING` record can `complete` it. Success
  preserves the creation time and starts a new response TTL. A second
  completion is stale even with the same token.
- `delete` on a logically absent key returns `ok`. Once B holds a live
  record, both A's `complete` and A's `delete` return `stale` and preserve
  the entire record. This covers both processing and completed records.
- `apply` attempts a business commit. `finish` stores the successful result
  or attempts cleanup if ownership was denied. `fail` represents a handler
  error before the effect and attempts [cleanup](../../src/idempotency.interceptor.ts#L343-L367).

These storage rules follow the [adapter contract](../../src/interfaces/idempotency-storage.interface.ts#L42-L76).
The four application policies below all use that same contract.

## Results

The generator preserves each worker's own order. It enumerates six ways
to interleave both workers' apply and finish steps after takeover, three
ways to finish A's earlier commit during B's work, and three ways to
interleave A's error cleanup with B's work. The same 12 schedules run
under each policy. Counts are schedules exhibiting the condition.

| Business commit policy                               | A changes B's record | More than one commit | A commits after expiry |
| ---------------------------------------------------- | -------------------: | -------------------: | ---------------------: |
| `unprotected` · storage token checks only            |                    0 |                    9 |                      6 |
| `owner` · require live ownership at commit           |                    0 |                    3 |                      0 |
| `key` · retain a unique business receipt             |                    0 |                    0 |                      3 |
| `both` · require live ownership and a unique receipt |                    0 |                    0 |                      0 |

- **Owner check alone.** If A committed while still valid and paused
  before recording its response, B can later commit the same command.
- **Unique key alone.** The first writer wins. In three of the six
  pre-commit pauses, A resumes and wins after it has lost ownership.
  Both workers obtain the first receipt. The [delegated command example](../../tests/consumers/postgres/delegated-action.ts#L96-L116)
  applies the business effect only on the first `(tenant, command)` insert.
- **Both conditions.** If A committed before expiry, B recovers A's
  receipt. Otherwise B commits. All 12 schedules end with one effect and
  a completed record owned by B.

The model assumes the ownership check and business change are atomic
where that check is enabled. It also assumes the unique receipt and
effect commit together and the receipt survives the retry window. A
separate read of the request record followed by a later write would
leave a race. The package does not provide those application transactions.

## Reproduce and inspect

Run the [test commands](../README.md) from the repository root.
The [model tests](model.test.mjs) check expiry boundaries, successful
completion, all 48 schedule/policy pairs and the counterexample above.
With the [memory comparison](memory.integration.mjs), the 48 runs also check
192 adapter replies and resulting live records against the model.
Each run makes four storage calls. The memory adapter uses a controlled
clock and its own tokens, with no read before takeover.

To inspect one execution, change the policy argument to `owner`, `key`
or `both` and compare the commits with the cached receipt.

```sh
node --input-type=module <<'JS'
import { simulate } from './verification/i01/model.mjs';
const commands = ['A.create', 10, 'B.create', 11, 'B.apply', 'B.finish', 'A.apply', 'A.finish'];
const { trace, commits, record } = simulate(commands, 'unprotected');
console.table(trace.map(({ now, command, reply }) => ({ now, command, reply })));
console.log({ commits, record });
JS
```

## Scope and follow-up experiments

These bounded schedules keep B's record live and cover one replacement,
one payload and one business identity. They exclude further expiry,
conflicting commands, external services, arbitrary transaction overlaps
and progress guarantees. No AnTT theorem or PostgreSQL execution is
claimed for I01-1.

[I01-2](postgres/README.md) replayed the same orders against
[PostgresStorage](../../src/storage/postgres.storage.ts#L138-L264) and a
separate business ledger. All 48 runs matched, including pauses on both
sides of A's business commit. Four additional lock orders and an exact
deadline probe also passed.

[I01-3](antt/README.md) proves the ownership and receipt rules
in AnTT for arbitrary finite histories of a single business key. It
also checks the 48 projected paths and the counterexamples for each
weakened policy.

[I01-4](paths/README.md) generates three-worker schedules in AnTT.
All 1,132 PostgreSQL runs agreed with the model, including retries
after one or two completed responses expired. In all 25 schedules
with response expiry, the ownership-only policy produced duplicates.
The combined policy recovered the original receipt in each case.

[I01-5](fingerprint/README.md) binds each business key to the first
committed fingerprint and result. All 32 PostgreSQL histories agreed
with AnTT. With the binding retained, changing the request key or
waiting for cache expiry did not permit a second effect.

[I01-6](recovery/README.md) separates request contention from a durable
business conflict. AnTT checked the lookup result and read count for
217 PostgreSQL calls. A matching retry can recover a retained receipt
without reacquiring the request key if access continues and the binding
is visible within its read budget.

[I01-7](budget/README.md) shares the read budget and absolute deadline
across clients and server restarts. AnTT and PostgreSQL agreed on ten
histories. Nine simultaneous clients shared three reservations, and
the seven cases requiring manual review each created one ticket.

[I01-8](manual/README.md) connects the resulting tickets to Actions.
Three reviewers competed per ticket. The original and manual workers
shared a durable receipt across five forced server restarts. AnTT and
PostgreSQL agreed on all 27 snapshots, including authority withdrawal
and reissue. Each command produced at most one business effect.

[I01-9](renewal/README.md) gives an invalidated approval a fresh round.
The command and its receipt stay fixed. AnTT proved conditional completion
with finite stale traffic. PostgreSQL refused all 70 retired-round calls.
The fixture keeps conflicts and missing authority unresolved.

[I01-10](limits/README.md) caps replacement rounds and fixes the
overall manual deadline. [I01-11](retention/README.md) checks cleanup
and retirement. [I01-12](failover/README.md) restores a sealed batch
with an independent witness. [I01-13](completion.md) collects the
evidence, public package checks and limits on adoption.
