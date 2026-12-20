# I01-8 · Manual retries with Actions and Idempotency

**No command produced two committed effects.** Three reviewers shared
each of 15 tickets. PostgreSQL retained one decision per ticket, eight
executed actions and ten business effects. Six actions inserted an effect
and two recovered the original result. Two other original requests committed
without a successful manual execution. Five commands had no effect.

The decisive check is the unique receipt for `(tenant, command)` shared by
both writers. An approval permits one reconciliation attempt at a time.
It cannot establish that the original worker has stopped.

## Protocol

1. The [I01-7 recovery protocol](../budget/protocol.mjs) exhausts its last
   inconclusive read. Its terminal answer and canonical review UUID stay
   fixed. Three concurrent proposals use the same Actions business key
   (the review UUID) and obtain the same action. The preview checks the
   command, ticket and SHA-256 of the requested payload against the case.
2. [The host policy](actions.mjs) runs Actions 0.2.0 with its PostgreSQL
   migrations 001 and 003. The service locks the action before deciding.
   The first approval or rejection wins. Approval records the operator's
   grant issuance and the review UUID through `bindApproval`. The policy
   locks current worker and approver grants with `FOR SHARE` during execution
   and rechecks the binding. A new issuance cannot authorize an old approval.
3. The original request runs the checked-out Idempotency interceptor and
   `PostgresStorage`. The manual route acquires its own request key and
   token through the same storage adapter on the Actions transaction.
   Both enter the [I01-5 business operation](../fingerprint/business.mjs)
   with the same business key. It locks and checks the processing token,
   attempts the unique insert and rechecks ownership after any waits.
   A matching fingerprint recovers the retained result. A mismatch returns
   a conflict without exposing or replacing that result.
4. A single manual transaction commits the receipt and effect if new,
   completed response, [resolution](schema.sql), action result and event.
   A failure rolls them back together. An executed action replays its
   stored result after the worker's inspection permission is checked.
   A separate resolution preserves I01-7's original terminal answer.

The approval and execution transactions are separate. The original
worker can commit between them. The approval fixes the intended payload
and ticket, while the receipt determines whether any new write is needed.

## PostgreSQL observations

The [test](postgres.integration.mjs) drives loopback HTTP servers on separate
Node processes. Each request gets a dedicated PostgreSQL session with a
restricted role and active Actions row security. The [fixture](fixture.mjs)
waits for actual blocking relationships via `pg_blocking_pids`. Five
SIGKILLs were followed by process exit, TCP reset, backend disappearance
and a fresh process. PostgreSQL remained running.

| Scenario                                               | Tickets | Observed result                                                                                                                                              |
| ------------------------------------------------------ | ------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pending, rejected or explicitly revoked                |       2 | No manual execution. Unauthorized approval, an alternate UUID spelling, extra input and a changed amount were denied.                                        |
| Original commits during three concurrent votes         |       1 | The approved action recovered the original receipt.                                                                                                          |
| Either writer wins the unique insert, matching content |       2 | Both callers obtained one identical result per command.                                                                                                      |
| Either writer wins, different content                  |       2 | Only the winner committed. The loser received a conflict. An original win left the action approved and unresolved.                                           |
| Kill before approval commit                            |       1 | Two reviewers on a surviving server were waiting. Exactly one approved. The terminated reviewer's binding disappeared.                                       |
| Kill after approval commit, before reply               |       1 | Withdrawal during downtime blocked execution with `FORBIDDEN`. Reissuing the grant produced `STALE_PLAN`.                                                    |
| Kill after tentative effect                            |       1 | A delayed original, grant deletion and two reviewers were blocked. The original then committed once. No manual effect survived and a new attempt was denied. |
| Kill immediately before execution commit               |       1 | All tentative writes rolled back. Three competing execution requests after restart obtained one result.                                                      |
| Kill after execution commit, before reply              |       1 | Restart returned the same result a second operator had already read.                                                                                         |
| Grant deletion competes with execution                 |       2 | Deletion first prevented execution. Execution first held deletion until commit. A later request replayed the result.                                         |
| Worker grant removed                                   |       1 | The dispatcher was denied before the business operation.                                                                                                     |

The [observer](audit.mjs) independently reads the ticket, case, action,
binding, current issuance, ordered events, effect rows, receipt and
resolution. It checks UUIDs, fingerprints, tokens and full responses.
The effects table has no unique constraint on the command, so two separate
commits would be visible. A rollback also has to leave no manual cache row.

## AnTT evidence and limits

[Review.antt](Review.antt) uses the [I01-5 binding](../fingerprint/Binding.antt)
for one fixed tenant, command and ticket. For any finite operation sequence
`es`, `at_most_one_effect` proves `writes x es < 2`. The counter increments
only on an insert decision from either writer. `immutable_receipt` proves
that an existing fingerprint and result survive with zero additional writes.
`single_review` bounds both departures from pending and entries into executed.
`stale_approval`, `withdraw_and_reissue` and `closed_case` rule out a new
manual execution after lost authority or closure. The remaining claims cover
crashes, mismatched fingerprints and the two matching commit orders.

The [verifier](verify.mjs) turns 27 database snapshots into AnTT equalities.
The driver supplies the ordered operations. Independent post-crash commits
and unsuccessful votes can appear in either order when they commute.
PostgreSQL supplies the resulting stage, grant relation, binding and three
counts. Abstract values distinguish the two payloads and the two candidate
writers. Four negative controls change one write count, decision count,
execution count or winning receipt at a time. AnTT rejected all four.

The model assumes atomic serialized decisions, a live original token,
prevalidated manual input and authenticated reviewers. Grant changes refer
to the winning issuance after approval. Worker access is checked before
admitting a manual operation. A crash preserves committed state and leaves
out any aborted operation. The database experiments test those boundaries.
The proof covers the state machine. It does not establish equivalence of
arbitrary TypeScript, SQL or network implementations.

This is an at-most-once result. A rejected or revoked retry cannot cancel
an independently authorized original. Missing authority or a durable
conflict can leave a ticket unresolved. The checks assume one surviving
PostgreSQL primary, retained receipts, immutable case identity, trusted
fixture actors and grants that rotate on reissue. External effects,
database restore, approval expiry, replacing a stale action and guaranteed
eventual completion are outside this experiment. The integration is
research code only and changes neither package's runtime.

## Reproduce

Use the [I01-3 AnTT setup](../antt/README.md#reproduce) and run from the
Idempotency repository root. The standalone proof needs Node.js and AnTT.
The full run also needs Docker and development dependencies installed
in both checkouts. Build the sibling Actions v0.2.0 checkout first, or
set `ACTIONS_DIR` to its absolute path. The runner starts and removes a
disposable PostgreSQL container and stops only its own HTTP processes.

```sh
node verification/i01/manual/verify.mjs
npm --prefix "${ACTIONS_DIR:-../actions}" run build
sh verification/i01/postgres/run.sh --manual
```

Node.js 24.23.0, PostgreSQL 16.16 and the new AnTT kernel checked ten
named claims. The integrated run admitted 203 declarations with zero holes
or rejections and checked 684 kernel items. The normalized equalities had
SHA-256 `8b76cc92ba1a63bd159a319c8c7ae00677fae28506ed9759848c286a19a49c1c`.
