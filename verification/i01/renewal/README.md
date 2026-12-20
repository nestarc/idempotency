# I01-9 · Reapproval after authority loss or expiry

**All 70 requests for retired rounds were refused.** Two HTTP servers
processed 11 manual tickets over 22 rounds on PostgreSQL 16.16. No
command committed twice. Nine tickets reached a successful manual
resolution. Eight of them inserted a business effect and one recovered
the original result. A tenth command retained its conflicting original
effect. The last ticket had no authorized reviewer and no effect.

## When can a ticket finish?

After the last invalidation, the service must have time to publish a
replacement, obtain a fresh human approval and run an authorized worker.
The database and locks must eventually be available. The new grant and
deadline must remain valid through the last required checks. The shared
receipt must be absent or match the approved payload. With these conditions,
any finite number of delayed old approvals, executions and renewal requests
can intervene without changing the outcome.

This gives a conditional completion rule. Continued expiry, permanent
permission loss, infinite delays or conflicting content can prevent completion.
A conflict requires a separate business decision. Creating another round
cannot change the first committed fingerprint.

## Protocol

The [host integration](actions.mjs) extends [I01-8](../manual/README.md).
The [round ledger](schema.sql) is append-only for the runtime role.

| Scope                              | Identity                               | Lifetime                                              |
| ---------------------------------- | -------------------------------------- | ----------------------------------------------------- |
| Business operation                 | Tenant and command                     | Stable across original and manual writers             |
| Recovery ticket                    | Canonical review UUID from I01-7       | Stable across all approvals                           |
| Manual request key                 | Scoped tenant, command and review UUID | Stable across rounds                                  |
| Actions proposal and grant binding | Review UUID plus integer round         | New action ID and independent approval for each round |
| Human authority                    | Operator and current issuance ID       | Rotates on every regrant                              |

1. Lock the ticket row with `FOR UPDATE`. After any wait, read the latest
   committed round in a new statement at `READ COMMITTED`. Check the exact
   expected round, action ID, tenant, command and payload. An explicit
   authorized lookup can recover the current ID after a lost reply.
   Delayed writes never retarget themselves.
2. Lock the action. A new round requires an expired pending or approved
   action, or an approved action whose bound grant was withdrawn or replaced.
   The service locks current grants with `FOR SHARE` and samples the database
   clock after waits. A live action or a completed action cannot rotate.
3. Derive the next round on the server. Use one `PostgresActionStore`
   transaction for the round row, new pending action and its event. The
   Actions service borrows that session. Contenders still naming the old
   action receive `STALE_PLAN`. A replacement always starts pending.
4. An authorized operator approves the current proposal. `bindApproval`
   records its round and issuance. Execution checks the worker and the
   original approver's current grant. The [shared handler](../manual/actions.mjs)
   uses Idempotency storage and the [unique business receipt](../fingerprint/business.mjs)
   in that same execution transaction. The effect, cached response, resolution
   and executed event commit together. A matching replay returns the same result.

The application must route **all** manual writers through this policy.
The Actions package alone has no knowledge of this host's round ledger.
A lost grant never revives an older approval. A separately authorized
original request can still commit against the same business receipt.

## PostgreSQL evidence

The [driver](driver.mjs) obtains a real ticket by exhausting the I01-7
budget. The [test](postgres.integration.mjs) checks actual PostgreSQL blocking
relationships, uses Actions 0.2.0 with row security active and runs
Idempotency 1.1.0 from the checkout. Short lifetimes are set to 1,500 ms
before proposal. Expiry uses the primary's clock without modifying any
issued deadline. The cutoff is the service's last database time check,
with no bound on physical commit or HTTP delivery time.

| Tickets | Situation                                                        | Observation                                                                                                                                                      |
| ------: | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|       1 | Three renewers, two new approvers and concurrent workers         | One replacement, one approval and one effect. Mixed old/new IDs, wrong round types and a changed amount were refused.                                            |
|       2 | Expiry during approval or after a tentative business write       | The old transaction rolled back, including its tentative binding or effect. A waiting operator opened the successor and completed it.                            |
|       1 | Expiry, reissue, then another expiry                             | Round four completed. Traffic from all three retired rounds left the result unchanged.                                                                           |
|       1 | Three server deaths                                              | A kill before renewal commit preserved the predecessor. A kill after commit preserved exactly one successor. A kill after execution commit preserved the result. |
|       2 | Grant deletion races execution in both lock orders               | Withdrawal first required renewal. Execution first prevented a successor and allowed authorized result replay.                                                   |
|       2 | Matching original finishes first or waits behind the replacement | Both writers returned the same result. Each command had one effect.                                                                                              |
|       1 | A different original payload commits                             | Two execution attempts returned `CONFLICT`. The original result was preserved and the approved replacement stayed unresolved.                                    |
|       1 | All reviewers lose authority                                     | No replacement or business effect. The worker could not stand in for a reviewer.                                                                                 |

The 70 stale calls comprised 23 approvals, 24 executions and 23 renewals.
Malformed requests and current-round authorization failures are counted
separately from these calls. The three kills targeted a local Node server
with SIGKILL. Each check observed TCP reset, child exit, PostgreSQL backend
disappearance and restart. The database stayed up.

The [observer](audit.mjs) checks committed data from a separate session.
It joins rounds, actions and bindings, verifies event order, freezes
observed invalid and retired histories, and counts executions across
all rounds. The [I01-8 checks](../manual/audit.mjs) also compare full
responses, fingerprints, receipt IDs, effect tokens and resolution rows.
The effects table permits distinct rows for one command so the test
can detect an accidental second insert.

## AnTT evidence

[Renewal.antt](Renewal.antt) models one ticket and business key. A state
contains its round, stage and retained fingerprint/result binding. The
stage `invalid` represents expiry or lost issuance observed at a serialized
decision. An aborted transaction contributes no committed transition.
A lost reply after commit preserves the committed transition.

- `at_most_one_effect` and `immutable_receipt` count insert decisions
  across both writers and preserve an existing binding for arbitrary
  finite histories.
- `at_most_one_execution` and `terminal_forever` bound entry to the
  completed state and preserve its round and stage.
- `stale_inert` and `stale_forever` show that a lower round cannot
  affect state, even after further operations.
- `progress_fresh` and `progress_matching` prove completion for a
  replacement followed by current approval and execution. Each of the
  four gaps around these events admits arbitrary finite stale traffic
  and crashes. The two theorems distinguish a new insertion from recovery
  of an existing matching result.

The [verifier](verify.mjs) compares 36 SQL snapshots with the model.
The driver supplies requests and their serialized order. Commuting
followers may be listed in either order. SQL supplies the round, effective
stage, binding, effect count and executed-event count. Five deliberately
incorrect projections were rejected, covering a stale approval, a stale
execution, a skipped round and doubled effect or execution counts.

Authorization, exact identity comparisons, time checks and atomicity
are assumptions of the abstract model exercised by the implementation
tests. The proof establishes no scheduler fairness or general equivalence
between SQL and AnTT. The fixture assumes trusted operator identities,
fresh grant issuances, retained tickets and receipts, one surviving primary
and one logical command per business operation. External effects and
database restoration remain outside this experiment.

## Reproduce

Use the [I01-3 AnTT setup](../antt/README.md#reproduce). Run from the
Idempotency checkout. The full experiment also requires Docker, local
child processes and development dependencies in both checkouts. Set
`ACTIONS_DIR` to the absolute Actions 0.2.0 checkout path if it is not
the default sibling. The script uses a disposable PostgreSQL container.

```sh
node verification/i01/renewal/verify.mjs
npm --prefix "${ACTIONS_DIR:-../actions}" run build
sh verification/i01/postgres/run.sh --renewal
```

The integrated run with Node.js 24.23.0 admitted 208 declarations with
zero rejections or holes. The new AnTT kernel checked 674 items. The
normalized equalities had SHA-256
`40bd6076d1a233e6bdf665209f8ad7ba09c33d86a4131f0c0540ac418625d130`.
