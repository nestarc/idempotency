# I01-4 · Three workers and two expirations

**All 14,260 observations matched AnTT across 1,132 PostgreSQL runs.**
Only the combined policy kept every path to one business commit and
prevented expired workers from committing. A fresh processing token lets a
retry enter the handler after response expiry. The application needs a
durable business identity to recognize work it already performed.

## Results

Each policy ran the same 283 schedules. A duplicate means at least two
commits for one command. A late writer is a worker that committed after
another worker took over. These categories can overlap. The last column
counts paths where C returned a previously committed receipt.

| Application policy                 | Business commits | Duplicate paths | Late-writer paths | Duplicates among 25 paths with response expiry | C reused a receipt |
| ---------------------------------- | ---------------: | --------------: | ----------------: | ---------------------------------------------: | -----------------: |
| `both` · live owner and unique key |              283 |               0 |                 0 |                                              0 |                121 |
| `owner` · live owner               |              423 |             121 |                 0 |                                             25 |                  0 |
| `key` · unique key                 |              283 |               0 |                90 |                                              0 |                211 |
| `unprotected` · neither            |              735 |             271 |               222 |                                             25 |                  0 |

All policies keep the package's token checks on completion and deletion.
Per policy, 540 requests during processing produced a 409 conflict and
26 requests during response retention replayed the stored 201 and receipt.
None entered the handler. All 540 stale completions or cleanups preserved
the newer row. C owned the final completed record in every run.

Two schedules illustrate why both application rules matter.

- **`both-1` and `key-1`**. A and B each pause before writing. Both
  deadlines pass. After C acquires, A resumes first. The ownership check
  denies A and B, so C writes. With the unique key alone A writes after
  expiry and C returns A's receipt.
- **`both-223` and `owner-223`**. A commits and caches a response. After
  it expires, B takes over and completes. After B's response also expires,
  C takes over. With the unique key, B and C reuse A's receipt. With
  ownership alone all three legitimately hold live tokens when they write,
  producing three commits.

## What AnTT generates

[Paths.antt](Paths.antt) extends the [I01-3 library](../antt/src/Lib.antt)
in a temporary project. AnTT enumerates schedules, translates each operation
into an event using prior replies, and evaluates the original `step` for each
policy. The [generator](generate.mjs) checks the combined source and printed
core, then decodes the normal forms of the four declarations. It uses no
schedule list or expected results from the JavaScript reference model.

A claims the request. Before A's record expires B probes it. After expiry B
claims it. C repeats the same probe and takeover against B. A and B each
choose one of four pause points independently.

| Pause point | Before the next probe        | Remaining work after C claims |
| ----------- | ---------------------------- | ----------------------------- |
| `early`     | No business operation        | Apply, then finish            |
| `written`   | Commit or reuse a receipt    | Finish                        |
| `answered`  | Apply and cache the response | None                          |
| `failed`    | No business operation        | Fail and attempt cleanup      |

C always applies and finishes. AnTT interleaves all remaining operations,
preserving each worker's order. For queues of lengths `a`, `b`, and `2`
there are `(a+b+2)! / (a! b! 2!)` orders. The decoder checks every prefix,
per-worker order, uniqueness, the counts for all 16 pause pairs and
identical command order across policies. The resulting 283 paths include
258 with two processing expirations, 12 with processing then response
expiry, 12 in reverse order, and one with two response expirations.

## What PostgreSQL checks

The [replay](postgres.integration.mjs) uses three worker sessions and an independent
observer on PostgreSQL 16.16 at READ COMMITTED. Each run has its own key.
[In-process requests](requests.mjs) use the checked-out
[IdempotencyInterceptor](../../../src/idempotency.interceptor.ts) and
[PostgresStorage](../../../src/storage/postgres.storage.ts) with a Nest
execution context, a fixed fingerprint and a suspended RxJS handler.
The handler holds no open transaction while paused. A probe also calls
`create` directly to check the model's `busy` result for either live status.

Only the policy, case identity and operation order drive the replay. The
[application transaction](../postgres/fixture.mjs) uses the acquired token.
The ownership rule locks the request row and checks token, status and
deadline both before the effect and immediately before commit. The key rule
stores a unique `(tenant, command)` receipt with the effect in the same
transaction and retains it across both expirations. The interceptor completes
or cleans up using the actual outcome.

After every step the test compares the call and reply, visible lease, cached
receipt, durable receipt and ordered business writes. It also checks physical
row fields and the adapter's `get`. Tokens are numbered by acquisition and
receipts by their original writer. The model advances time only on
`expire`. The database checks the configured lifetime against transaction
timestamps at microsecond precision and checks visibility against the real
clock. Each processing lifetime is two seconds and each completed lifetime
is three seconds. Independent keys share two waits until the latest deadline
in each phase. No timestamps are rewritten.

## Reproduce

Use Node.js 22 or 24 and the [I01-3 AnTT setup](../antt/README.md#reproduce).
Put both executables in `PATH` or set `ANTT_BIN_DIR` to their directory.
Run from the repository root. The last command also needs the repository's
development dependencies and Docker. It creates a disposable PostgreSQL
container.

```sh
node verification/i01/paths/generate.mjs
node verification/i01/paths/generate.mjs both-223
sh verification/i01/postgres/run.sh --paths
```

With `TEST_DATABASE_URL` pointing to a disposable PostgreSQL instance,
`node --test verification/i01/paths/postgres.integration.mjs` runs the same
comparison in a temporary schema.

On Node.js 24.23.0 the new AnTT kernel checked 419 core items. The
normalized AnTT and database traces shared SHA-256
`2ece5032e48bccf603f777e525de860950bd624d9a3804755b1eb8668d5cf748`.

## Limits

This bounded comparison covers two takeovers and one fixed request per
case. It schedules application operations in order after C takes over.
It excludes arbitrary SQL overlaps, network delivery, conflicting bodies,
receipt deletion and progress guarantees. Expiry is observed at or after
the deadline. [I01-2](../postgres/README.md) separately checks the exact
boundary and lock contention. The kernel checks the AnTT program. The
comparison with TypeScript and SQL is experimental. Both business guards
are implemented exclusively in the test application.
