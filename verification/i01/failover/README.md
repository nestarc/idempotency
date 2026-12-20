# I01-12 · Sealed backup and application failover

Three independent PostgreSQL 16.16 containers represented the original
site A, a recovery site B and a witness. After A stopped, B restored a
batch of 100 committed effects. Reversed delivery with fresh request keys
recovered 98 original results. The redacted result stayed unavailable.
The retired command stayed closed. For changed content, 99 deliveries
reported conflict and the retired one was refused. All 100 effect IDs
matched the original batch. B returned control to A under a fresh epoch.

## Recovery contract

The [test](postgres.integration.mjs) uses [I01-11](../retention/README.md)
and an explicit quiescent backup point. While writes are stopped it
records a SHA-256 digest of the ordered admissions, receipts and business
effects. The independent witness stores that digest, a checksummed
`pg_dump` custom archive, owner and monotonic epoch. Only this sealed
batch is considered acknowledged. The experiment restores it with
`pg_restore --single-transaction` **after** taking A offline.

A witness row lock serializes owner selection and replay. Compare the
current epoch and complete durable state before changing owners. Drop
request caches and aliases on promotion, then increment the epoch.
The host binds a trusted site label to each connection target. Even a
current epoch on the wrong site is insufficient. Every replay needs the
active owner, current epoch and exact state. When the witness was stopped,
the connection failed and the candidate callback never ran. The projection
classifies this transport failure as refusal.

Two candidates failed validation. One was an earlier backup and the other
had a single missing receipt among 100 effects. The isolated unsafe
control bypassed validation and inserted a new UUID for a previously
committed command on the early restore. A recovered original site could
neither resume with an old token nor reuse it after taking ownership again.

[Failover.antt](Failover.antt) checks 11 claims over a previously sealed
command, including stale authority, monotonic epochs, exact promotion,
replay and the unguarded counterexample. The driver checked 13 prefixes
and three negative controls. The model takes exactness as input and
assumes serialized access to a surviving witness. Database comparisons,
site routing and the 100-command scan are separate implementation checks.

This is controlled application routing across independent servers.
It covers a fixed logical backup, trusted code and an intact witness.
Live replication, unsealed writes, external side effects, a rolled-back
witness, untrusted writers and disaster recovery of a production cluster
remain outside the guarantee.

Use Node.js 24, development dependencies, Docker and the [AnTT tools](../antt/README.md#reproduce).
The [driver](cluster.mjs) starts, stops and removes only its own containers.

```sh
node verification/i01/failover/verify.mjs
sh verification/i01/postgres/run.sh --failover
```
