# I01-11 · Which records can expire?

Seven protected histories produced no duplicate effect. In a deliberate
control, deleting the last receipt while keeping its command admissible
let a delayed delivery commit a second effect with a different UUID.

| Retained evidence                               | Identical delivery   | Different fingerprint |
| ----------------------------------------------- | -------------------- | --------------------- |
| Full receipt after cache expiry                 | Original result      | Conflict              |
| Key, receipt ID and fingerprint after redaction | Result unavailable   | Conflict              |
| Permanently closed admission                    | Refused              | Refused               |
| No receipt with admission still open            | Unsafe new execution | Unsafe new execution  |

The [fixture](lifecycle.mjs) provisions a finite allowlist once. Every
writer locks the same tenant and command before consulting any cached
response. Physical expiry of one response was tested with the actual
PostgresSweepService while a second alias remained live. The adapter's
transaction-start time and the cleanup query's clock can differ. No exact
wall-clock replay cutoff is claimed. A transaction that redacts a result
also removes every known response alias. Retirement additionally deletes
the receipt and admission. A foreign key refuses receipt recreation for
a retired command. The business effect ledger stays as test evidence.

A key must never be re-enrolled after retirement. A system that cannot
enforce this needs a durable marker or a separately scoped new identity.
All paths must honor admission before replay. Erasing cached responses
here does not remove copies in other systems, logs, backups or Actions.

The [PostgreSQL test](postgres.integration.mjs) exercises both real lock orders
and a failed cleanup transaction. [Retention.antt](Retention.antt)
proves seven claims including permanent closure, bounded writes with
retained evidence, compact comparisons and the unsafe deletion witness.
The kernel agreed with nine snapshots including the full sequence of
delivery outcomes and rejected three altered observations.

With Node 24, development dependencies, Docker and the [AnTT tools](../antt/README.md#reproduce),
run from the repository root.

```sh
node verification/i01/retention/verify.mjs
sh verification/i01/postgres/run.sh --retention
```
