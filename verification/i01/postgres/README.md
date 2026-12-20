# I01-2 · Worker takeover in PostgreSQL

**All 48 ordered executions matched [I01-1](../README.md).** The old token
never overwrote or deleted B's live record. Without a business guard,
nine schedules produced two committed effects. With both guards, every
schedule produced one effect and A never committed after expiry.

## What committed

The entries below are counts across the same 12 schedules per policy.
Each effect is a committed row in a business ledger separate from the
idempotency table. Duplicate and expired-writer counts can overlap.

| Business policy                                        | Effects | Schedules with duplicates | Schedules with a late A write | A changed B's record |
| ------------------------------------------------------ | ------: | ------------------------: | ----------------------------: | -------------------: |
| `unprotected` · storage token checks only              |      21 |                         9 |                             6 |                    0 |
| `owner` · lock and check the live processing token     |      15 |                         3 |                             0 |                    0 |
| `key` · unique receipt per tenant and command          |      12 |                         0 |                             3 |                    0 |
| `both` · check ownership and retain the unique receipt |      12 |                         0 |                             0 |                    0 |

The table below lists **committing workers in order**. Each cell matched the
model. A and B first acquire the same scoped key on opposite sides of A's
deadline. Rows 7–9 include A's earlier commit, made before B took over.
`finish` attempts completion on success or cleanup after a denial. `fail`
attempts cleanup after an error before the business change.

| Path | Operations after B acquired the key     | Token only | Owner | Key | Both |
| ---: | --------------------------------------- | ---------- | ----- | --- | ---- |
|    1 | A.apply → A.finish → B.apply → B.finish | A → B      | B     | A   | B    |
|    2 | A.apply → B.apply → A.finish → B.finish | A → B      | B     | A   | B    |
|    3 | A.apply → B.apply → B.finish → A.finish | A → B      | B     | A   | B    |
|    4 | B.apply → A.apply → A.finish → B.finish | B → A      | B     | B   | B    |
|    5 | B.apply → A.apply → B.finish → A.finish | B → A      | B     | B   | B    |
|    6 | B.apply → B.finish → A.apply → A.finish | B → A      | B     | B   | B    |
|    7 | A.finish → B.apply → B.finish           | A → B      | A → B | A   | A    |
|    8 | B.apply → A.finish → B.finish           | A → B      | A → B | A   | A    |
|    9 | B.apply → B.finish → A.finish           | A → B      | A → B | A   | A    |
|   10 | A.fail → B.apply → B.finish             | B          | B     | B   | B    |
|   11 | B.apply → A.fail → B.finish             | B          | B     | B   | B    |
|   12 | B.apply → B.finish → A.fail             | B          | B     | B   | B    |

Path 6 reproduced the motivating counterexample. Under `unprotected`,
B cached receipt 1. A then committed receipt 2 and got `stale` from
`complete`. B's cached response still held receipt 1. Paths 7–9 explain
why a live-token check alone can miss a duplicate. Both workers held a
valid token when each committed. On paths 1–3 the unique key alone let
the expired A win the race. The two guards address different properties.

## Comparison method

The [runner](replay.integration.mjs) takes only the schedules and TTL settings
from the [reference model](../model.mjs). It executes the checked-out
[PostgresStorage](../../../src/storage/postgres.storage.ts) with a dedicated
connection for each worker. A third backend reads committed effects, raw
records and adapter responses under `READ COMMITTED`. Each run has its
own command key. All three connections use a private schema.

- A's 10-second leases age in parallel. The runner waits for the last
  deadline, verifies that A's physical row remains but `get` sees no
  live record, then acquires B's fresh token. It waits at least one
  second after the last takeover before the remaining ordered steps.
  The 48 replays never edit timestamps.
- Model times 0, 10 and 11 denote these phases. The test checks the
  actual SQL creation time and measures TTLs against the transaction's
  `now()` to microsecond precision. It maps fresh tokens to acquisition
  order and receipt UUIDs to committed effect order. Stale mutations
  must preserve the raw record, including timestamps and response data.
- The [application transaction](fixture.mjs) obtains a row lock for
  `owner` and `both`. It checks the token, processing state and wall
  clock under that lock and again just before committing. For `key` and
  `both`, the winner inserts a unique `(tenant, command)` receipt and
  the effect in one transaction. A loser reads the winning receipt.
- SQL results determine which receipt the worker sends, or whether it
  attempts deletion. After execution, the runner compares each complete
  normalized trace, including before/after records, operation arguments,
  replies, committed workers, receipts and final state, with `simulate`.

## Separate boundary and concurrency checks

The [five additional checks](concurrency.integration.mjs) passed. These are
separate from the 48 ordered runs. The four overlap checks confirm the
actual blocking backend with `pg_blocking_pids` and verify that the
observer cannot see uncommitted effects or receipts.

| Check                         | Observed outcome                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Exact deadline                | A live record refused takeover. Only in this probe, a fixture set the deadline to the transaction's fixed `now()`. At equality the physical row remained, completion was stale, cleanup reported absence and B acquired a new token. |
| Unique key, A starts first    | B waited for A's uncommitted receipt and reused it. Only A committed.                                                                                                                                                                |
| Unique key, B starts first    | A waited for B and reused B's receipt. Only B committed.                                                                                                                                                                             |
| Both, B starts first          | A waited on B's row lock and was denied. Only B committed.                                                                                                                                                                           |
| Both, A expires after writing | B's acquisition waited on A. The final check rolled back A's effect and receipt. B then acquired the key and committed once.                                                                                                         |

## Run record and reproduction

Node.js 24.23.0, PostgreSQL 16.16, `pg` 8.23.1 and the I01-1 model at
[`8985ed0`](../model.mjs). The 276 steps comprised 192 storage operations
(96 acquisitions, 48 successful completions, 48 stale mutations) and 84
business attempts (60 commits, 12 receipt reuses, 12 denials). No mismatch
or skipped check. The normalized database trace and the independently
serialized model produced the same SHA-256.

```text
35760aed0eb26899c2dbf975f33dcf63878382b9dc33b6af24c1abfecfdf16a4
```

From the Idempotency root with development dependencies and Docker installed,
run the model, then the [disposable PostgreSQL runner](run.sh). It exposes
only a random loopback port and removes its container on exit.

```sh
node --test verification/i01/model.test.mjs
sh verification/i01/postgres/run.sh
```

To use a local disposable test database instead, set `TEST_DATABASE_URL`
and run `node --test verification/i01/postgres/*.integration.mjs`. The account
needs schema creation privileges. A missing URL fails this direct command.
The ordered batch needs to finish while B's leases are live. A slow or
remote database can violate that precondition and fail the run.

## Limits

These results cover the specified schedules and four additional lock
orders. The ownership check applies at the final locked check. There is
no bound on the time from that check to physical commit. The business
policies are test fixtures. They assume one stable tenant and command,
identical content, durable receipts and transactional PostgreSQL effects.
They do not cover external calls, repeated takeovers, HTTP delivery or
unbounded histories. No runtime policy or formal theorem was added.
