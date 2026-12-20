# I01-6 · Recover a result under repeated contention

**A retry that needs the request key can lose every acquisition.** A separate
authorized read of a retained business receipt can still recover the result.
In PostgreSQL, a changed request took the key 100 times in a row. The
original request received 422 each time and recovered the exact first
result on its first read in all 100 rounds. Only one effect committed.

The result is conditional. The caller must be allowed to read the command,
and a committed, immutable receipt must be readable within the lookup
budget. With no such evidence, stop at `pending`. Sending another write
cannot be justified from that outcome.

## Decision rule

[I01-5](../fingerprint/README.md) protects writes with a live token and
a unique `(tenant, command)` binding to the first fingerprint and result.
I01-6 keeps those rules. For a previously submitted command, the
[read-only resolver](recover.mjs) uses a trusted actor, command and request
content. It does not acquire a processing token or invoke a handler.

| Evidence                                                | Resolution   | Action                                                                |
| ------------------------------------------------------- | ------------ | --------------------------------------------------------------------- |
| Caller lacks identity or the command grant              | `forbidden`  | Stop without exposing a result.                                       |
| Retained fingerprint matches                            | `found`      | Return the first stored response body.                                |
| Retained fingerprint differs                            | `conflict`   | Stop without returning the body. The conflict lasts for this binding. |
| No committed row is visible, or the lock wait timed out | Inconclusive | Spend one read and try again within the budget.                       |
| Budget exhausted without a decision                     | `pending`    | Return without executing work.                                        |

A 409 or 422 on the request path describes the current request slot. During
the 100 rounds the original content differed from the active request and
received 422. A second copy of the changed content matched that active
request and received 409. Reading the binding resolved the original content
as `found` and the changed content as `conflict`. Neither status code alone
settles a business conflict.

Each read is a fresh READ COMMITTED statement on the primary. A single
snapshot covers the grant, tenant, command, fingerprint comparison and
result projection. Revocation committed before a new snapshot takes effect
on that probe. The test uses a dedicated read-only session. A wait exceeding
the configured 120 ms PostgreSQL lock timeout (SQLSTATE `55P03`) consumes
one probe. Other database errors propagate. The test chooses a three-read
budget and also checks zero. Three is an experiment parameter.

## What AnTT proves

[Recovery.antt](Recovery.antt) uses the [I01-3 lease](../antt/src/Lib.antt)
and [I01-5 binding](../fingerprint/Binding.antt). For a budget of `d`
reads, if `k < d` inconclusive probes precede the first visible binding and
access continues, the decision is made on read `k + 1`. The result is the
original receipt for equal fingerprints and a conflict for unequal ones.

| Claims                                      | Property                                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reads_bounded`, `pending_without_evidence` | Every observation consumes at most one read. The count never exceeds the budget. Inconclusive evidence yields pending.                                       |
| `no_access`, `stop_revoked`                 | No initial access costs zero reads. A missing grant on a probe stops the lookup immediately.                                                                 |
| `find_original`, `detect_mismatch`          | The first conclusive observation determines the answer and exact cost independently of later observations.                                                   |
| `read_retained`                             | Any finite sequence of I01-5 proposals preserves the first binding and the matching read result.                                                             |
| `one_conflict`, `busy_rounds`               | A changed worker acquires, the original worker loses, the changed write conflicts, and cleanup releases the key. This can repeat for any finite round count. |
| `repeated_interference`                     | Arbitrarily many losses can coexist with successful one-read recovery of an accessible binding.                                                              |

The losing schedule rules out a universal retry count for reacquiring the
key. The read proof bounds completed probes, with no guarantee of a fixed
elapsed time or eventual database availability.

## PostgreSQL evidence

The [experiment](postgres.integration.mjs) runs the checked-out Nest interceptor
and PostgreSQL adapter in-process. Four sessions handle the original
worker, competing worker, read-only recovery and an independent observer.
The response cache expires against PostgreSQL's clock. In each round the
changed handler pauses after acquiring a fresh token. The original and
changed request probes, a direct storage `create` and both recovery reads
run before it resumes. The test checks the processing row, retained row
version, original JSON including the random charge ID and the effects ledger.

| Scenario                                                                           | Lookup calls | SQL probes |
| ---------------------------------------------------------------------------------- | -----------: | ---------: |
| Repeated contention, two contents in each round                                    |          200 |        200 |
| Transaction publishes after two misses, or rolls back and a later request wins     |            5 |         11 |
| Table lock timeouts, exhausted budget, later independent read and grant revocation |            5 |         11 |
| Missing identity or grant, zero budget and tenant isolation                        |            7 |          7 |
| Total                                                                              |          217 |        229 |

Results were 106 recoveries, 102 conflicts, four pending and five forbidden.
The four pending cases covered an aborted writer, three consecutive lock
timeouts, a zero budget and an authorized tenant without a binding. The
test confirmed that an uncommitted receipt stayed invisible. A fresh call
after the lock was released could recover the result. No recovery path
issued a business mutation.

The [verifier](verify.mjs) checks 217 generated lookup equalities plus
one equality for the full sequence of 100 contention rounds. The observer
independently reads grant and binding state at controlled steps. For lock
timeouts it checks the held table lock in `pg_locks`. Opaque fingerprints
are projected by equality and the original charge ID is represented by
one identifier per command. Complete JSON equality and actual query count
are checked in JavaScript. Four intentionally incorrect decisions or counts
were rejected by AnTT.

## Reproduce

Use Node.js 22 or 24 with the [AnTT setup](../antt/README.md#reproduce)
and run from the repository root. The second command additionally needs
development dependencies and Docker.

```sh
node verification/i01/recovery/verify.mjs
sh verification/i01/postgres/run.sh --recovery
```

Alternatively, set `TEST_DATABASE_URL` for a disposable PostgreSQL database
and run `node --test verification/i01/recovery/postgres.integration.mjs`. The test
uses a temporary schema and locks only its own fixture table.

On Node.js 24.23.0 and PostgreSQL 16.16 the combined positive run admitted
370 declarations with zero holes or rejections. The new kernel checked
1,188 items. Normalized equalities had SHA-256
`f1e1781f444f82ff3d27715626564133bb747695788e0a8b4a590f6a54a8c8ce`.

This experiment adds no product API. It assumes stable fingerprint semantics,
retained receipts and a trusted identity. It does not establish equivalence
for arbitrary SQL schedules, recovery after receipt loss, HTTP delivery,
or a global retry bound across independent clients or process restarts.
