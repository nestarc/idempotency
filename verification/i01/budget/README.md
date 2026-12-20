# I01-7 · A shared recovery budget across server restarts

**Two HTTP servers and nine concurrent clients spent exactly three
reservations on one command.** All three receipt reads hit a real lock
timeout. The final charge produced one durable manual review. The clients
that arrived later received the same review ID. Unlocking the receipt
table did not restart automatic recovery.

Across ten PostgreSQL histories the test counted 15 committed reservations,
13 receipt probes and seven distinct manual reviews. One reservation was
lost to process death and one to expiry before reading. Neither was refunded.
Every command had one business effect from its separate writer. Recovery
never invoked that writer.

## What is bounded

A trusted setup creates one [case](schema.sql) per `(tenant, command)`
before recovery starts. The case fixes the target fingerprint, capacity
and absolute PostgreSQL deadline. The capacity counts automatic receipt
lookup **attempts**, including the first. HTTP calls, cached responses
and housekeeping queries do not each consume a slot. All permitted
clients share the same row, including after a restart.

The [protocol](protocol.mjs) holds a PostgreSQL session advisory lock
across the reservation and settlement transactions. A dedicated connection
serves each HTTP request. The advisory hash only selects a lock. Database
predicates and uniqueness constraints use the exact keys.

1. Reconcile any unfinished reservation under exclusive ownership. A live
   owner keeps its lock. A dead owner leaves its charge in PostgreSQL.
2. Check the command grant and fingerprint, then return any terminal answer.
   A repeated request ID on an open case returns `pending` without a new
   charge. A new attempt uses a fresh ID and the same shared capacity.
3. Lock the case row and check the database clock. Commit the reservation,
   ordinal and reduced balance together **before** starting the read.
4. If time remains, perform at most one [I01-6 lookup](../recovery/recover.mjs)
   on a read-only transaction. Recheck access and the deadline at settlement.
   An authorized match or durable conflict before expiry becomes `solved`.
   An inconclusive result with capacity and time left returns to `ready`.
5. At or past the deadline, or after the final inconclusive or abandoned
   attempt, commit `manual` and its unique review ID in one transaction.
   Subsequent requests cannot reopen the case. Actual human adjudication
   is outside this experiment.

A successful final read may settle with zero remaining. A result read
before the deadline but presented for settlement after it goes to manual
review. The exact cutoff is the database decision time after lock waits.
This bounds decisions, with no guarantee on physical commit time or HTTP
delivery time.

When a server starts it reconciles abandoned and overdue cases before
listening. The next request can do the same. A designated server also
runs a periodic sweep in the idle-case test. Nonblocking startup and
periodic sweeps skip locks held by live sessions. A future successful
sweep or request is essential if all servers are down or a backend is
still holding a lock.

## Fault experiments

The [driver](clients.mjs) opens separate TCP connections to disposable
[Node HTTP processes](server.mjs) on loopback. A checkpoint lets the
[test](postgres.integration.mjs) stop a specific child with SIGKILL. The test
also destroys sockets after commit and before sending response headers.
It observes transport resets, process exits, backend disconnects and
actual PostgreSQL advisory lock waits. Six forced process terminations
and four explicit socket drops occurred in the run.

| Case        | Reservations / probes | Observed outcome                                                                                                                                                                               |
| ----------- | --------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crowd`     |                 3 / 3 | Eight blocked clients joined the first caller. Two pending replies and seven copies of one review ID followed.                                                                                 |
| `retry`     |                 3 / 2 | Pending reply lost, then crashes before reservation commit, after reservation commit and after successful settlement. A repeated ID cost nothing. The last result survived restart.            |
| `orphan`    |                 1 / 1 | The server died after reading the receipt. Six waiting clients on a second server recovered one manual review.                                                                                 |
| `review`    |                 1 / 1 | Both the ticket and state rolled back on process death. Startup finalized one review before the in-flight business writer committed. A lost reply and late publication left the review intact. |
| `late`      |                 1 / 1 | An early positive read missed the decision deadline. A queued client received the review despite a lost response.                                                                              |
| `too-late`  |                 1 / 0 | Expiry after reservation prevented the probe from starting.                                                                                                                                    |
| `revoked`   |                 2 / 2 | Revocation blocked disclosure. A duplicate ID could not charge again. A new authorized attempt recovered the first result.                                                                     |
| `different` |                 1 / 1 | A committed content conflict survived reply loss and restart without exposing the result.                                                                                                      |
| `downtime`  |                 1 / 1 | Both servers were down at the deadline. Startup created a review with three unspent slots.                                                                                                     |
| `idle`      |                 1 / 1 | A periodic sweep created a review with no further request.                                                                                                                                     |

The test compares the original timestamp strings at PostgreSQL precision,
reservation ordinals, probe notifications from the child, full reply
bodies, ticket rows and the business receipt's row version and effect
identity. The writers use [I01-5](../fingerprint/business.mjs) with the
checked-out interceptor and storage adapter. Late publication is a
separate business operation controlled by the test.

## AnTT evidence

[Budget.antt](Budget.antt) models one durable case and arbitrary finite
sequences of admission, settlement, interruption and exclusive recovery.
The 14 named claims include the following properties.

- `conservation` and `within_budget` prove that successful admissions plus
  remaining capacity equal the starting balance and admissions cannot
  exceed it.
- `fixed_deadline`, `lost_reply` and `no_double_admit` cover persistence
  of the cutoff, interruption and an already outstanding admission.
- `exhausted`, `last_result`, `deadline_rule`, `at_deadline`,
  `last_crash` and `delayed_result` cover the cutoff and last attempt.
- `terminal_forever`, `manual_no_entries` and `at_most_one_entry` show
  terminal states are absorbing and there is at most one entry into manual
  review.

The [verifier](verify.mjs) turns each ordered database history into one
equality over the full sequence of remaining balances and phases, the
reservation count and the review count. The inputs are operations, the
comparison of the primary clock to the deadline and whether a read was
conclusive. The test records interruptions as unchanged committed states
at observation time. PostgreSQL independently supplies the expected states
and counts. AnTT rejected an extra refund, a fabricated reservation and a
second review in three negative controls.

AnTT assumes serialized decisions and an exclusive sweep after an actor
stops. PostgreSQL and HTTP tests supply the evidence for locking, request
ID deduplication, authorization, payloads and durable writes. The proof
does not establish general SQL equivalence. The experiment assumes the
primary and committed metadata survive, one database clock, retained
cases and receipts, trusted actor and fingerprint inputs, and dedicated
sessions. It does not cover database restore, split brain, a permanently
stuck connection or clients creating new business identities. The test
server is local research code. No product endpoint or package behavior
has changed.

## Reproduce

Use Node.js 22 or 24 with the [I01-3 AnTT setup](../antt/README.md#reproduce).
From the repository root run the proof alone or the full experiment with
development dependencies, Docker and local child processes enabled.

```sh
node verification/i01/budget/verify.mjs
sh verification/i01/postgres/run.sh --budget
```

For an existing disposable PostgreSQL instance set `TEST_DATABASE_URL`
and run `node --test verification/i01/budget/postgres.integration.mjs`. The
experiment uses its own temporary schema and stops only the child
servers it created.

Node.js 24.23.0 and PostgreSQL 16.16 produced 83 observations across ten
histories. The positive AnTT run admitted 209 declarations with no holes
or rejections. The new kernel checked 705 items. The normalized equalities
had SHA-256 `f03ddddbfca328228e79572f9895bbb02dfc61753a92dd8f168d012867a081d1`.
