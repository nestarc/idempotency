# I01-5 · Bind a business key to its first committed request and result

**All 119 business decisions and 32 final bindings agreed with AnTT.**
Each tenant and command had one committed effect. When the request cache
expired, a new owner could recover the original result for the same content.
Changed content produced a conflict without returning that result.

A live request can temporarily prevent recovery. In one race a changed
request acquired the expired key first. A simultaneous retry of the original
content received 422 from the interceptor. Once the changed request failed
the durable comparison and released its key, the original retry recovered
the first result. A 422 alone cannot distinguish these two situations.

## Rules

The application keeps a unique row for `(tenant, command)` containing the
first fingerprint and the complete result. Adding the fingerprint to the
unique key would let different contents create separate effects. Response
expiry leaves this row intact. The first valid **commit** determines the
binding, even when another worker arrived earlier.

For each command let `B` be empty or a pair `(q, a)` of fingerprint and
result. An attempt has fingerprint `p`, proposed result `r` and token `t`.
Ownership requires a live `PROCESSING` lease with matching token. The
application also checks that the locked request carries its fingerprint.

| Condition at the locked check | Next binding | Decision                 | PostgreSQL observations |
| ----------------------------- | ------------ | ------------------------ | ----------------------: |
| No ownership                  | Unchanged    | `refused`, no result     |                       6 |
| Owner, empty                  | `(p, r)`     | `inserted r`, one effect |                      32 |
| Owner, bound, `p = q`         | `(q, a)`     | `recovered a`, no effect |                      55 |
| Owner, bound, `p ≠ q`         | `(q, a)`     | `conflict`, no result    |                      26 |

The [business transaction](business.mjs) locks the request row before
checking ownership. A unique insert reserves the business key. The receipt,
result and effect commit together. After a competing insert wins, a new
READ COMMITTED statement returns the saved result only for a matching
fingerprint. A final check uses `clock_timestamp()` after any wait and
before commit. Expired attempts roll back, including any provisional insert.

The [Nest request harness](../paths/requests.mjs) uses the checked-out
[interceptor](../../../src/idempotency.interceptor.ts) and
[PostgresStorage](../../../src/storage/postgres.storage.ts). The experiment
observes tokens at the storage boundary. The default fingerprint uses
SHA-256 over stable JSON for the tenant, command, amount and currency. Tests
reorder fields for matching retries and change KRW 100,000 to KRW 1,000,000
or vice versa for mismatches. A successful result includes the original
random charge ID, amount and currency. The test compares the entire body.

## PostgreSQL evidence

| Histories | Scenario                                                                                             | Business decisions |
| --------: | ---------------------------------------------------------------------------------------------------- | -----------------: |
|         1 | One request key, two real response expirations, three competing acquisitions after each              |                  4 |
|         1 | Independent binding for the same command in another tenant                                           |                  3 |
|        24 | Three request keys for one business key, eight assignments of two amounts and three possible leaders |                 96 |
|         2 | A paused worker resumes after a replacement completes with equal or different content                |                  4 |
|         4 | The provisional writer or its blocked peer loses ownership, with equal or different content          |                 12 |

The [test](postgres.integration.mjs) uses three independent worker sessions and an
observer. It checks lock waits with `pg_blocking_pids`, including both peers
in each of the 24 races. The observer sees neither provisional receipt nor
effect. Among the 48 waiting peers, 24 recovered the leader's result and
24 received conflicts. All 24 conflicting requests then retried the
winning payload successfully. The tests also wait for real database
deadlines without rewriting timestamps.

For the same request key, the interceptor can act before the handler runs.
A matching in-flight request receives 409. A matching completed request
replays the saved 201 response. A different fingerprint gives 422 for
either live status. After expiry the experiment holds the first acquisition
uncommitted until both peers are waiting, then checks their re-reads. Both
changed-first and original-first races leave exactly one business effect.
These short-circuit responses are tested separately from the 119 decisions.

## Proof and comparison

[Binding.antt](Binding.antt) extends the unchanged [I01-3 model](../antt/src/Lib.antt)
for one business key. Each attempt can use an independent lease.

| Claim                             | Property                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `refuse_invalid`                  | Invalid ownership preserves the binding and returns no result.                            |
| `bind_first`                      | The first live attempt on an empty key binds its fingerprint and result.                  |
| `recover_matching`                | A live matching attempt returns the original result.                                      |
| `block_mismatch`                  | Unequal fingerprints yield a conflict and no result.                                      |
| `binding_stable`, `single_insert` | Every finite continuation after insertion keeps the binding and has no further insertion. |
| `after_response_expiry`           | The next owner after cache expiry compares against the original binding.                  |
| `serialized_pair`                 | In either serialization, a second live contender compares with the first commit.          |

The [verifier](verify.mjs) generates an equality for each database history.
One side evaluates AnTT from an empty binding using locked lease snapshots,
presented tokens, fingerprints and candidate IDs. The other side contains
observed decisions and the independently read final receipt. Opaque IDs are
renumbered by first occurrence. The model needs only lease status, validity
and token at each check. It omits the cached payload and exact time remaining.
The test separately inspects the effects table, stored results and cache.

The 24 races place the leader first and use worker order for the two
overlapping followers. Both read an immutable binding. This checks a
permitted serialization. Three negative controls change a single observed
decision to return a result on conflict, return a result to a retired worker
or insert twice. AnTT rejected each altered equality.

## Reproduce

Use Node.js 22 or 24 and the [I01-3 AnTT setup](../antt/README.md#reproduce).
Put `antt` and `antt-core` in `PATH` or set `ANTT_BIN_DIR`. From the repository
root the first command checks the proofs. The second also requires development
dependencies and Docker and runs a disposable PostgreSQL container.

```sh
node verification/i01/fingerprint/verify.mjs
sh verification/i01/postgres/run.sh --fingerprint
```

With `TEST_DATABASE_URL` pointing to a disposable database, run
`node --test verification/i01/fingerprint/postgres.integration.mjs` for the same
comparison inside a temporary schema.

Node.js 24.23.0 and PostgreSQL 16.16 produced 155 AnTT declarations with
zero holes or rejections in the positive run. The new kernel checked
528 items, including the eight named claims and all 32 generated equalities.
The normalized equalities had SHA-256
`2aaac139ade44fcf215edb07accc9137ac67f51a9418d2b55285fcab77af0c33`.

## Limits

The proof assumes atomic business transitions, retained bindings, reliable
fingerprint equality and consistent request scope. It abstracts the gap
between the final check and physical commit. The database tests exercise
selected overlaps with in-process Nest contexts. They do not prove general
SQL equivalence, digest collision resistance, HTTP delivery, authorization,
progress, external side effects or recovery after receipt deletion. The
durable guard and ownership checks are experiment code. The package's
runtime contract is unchanged.
