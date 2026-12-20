# Idempotency verification

Run `node --test` from the repository root before installing dependencies
to exercise the I01 models, data integrity checks and counterexamples.
The full replay below also runs the MemoryStorage and database comparisons.

**Verification policy (2026-12-20).** Nestarc has stopped adopting Rattle and AnTT.
Use the [frozen I01 replay](i01/frozen/README.md) for current work. It checks
1,542 ordered input and expectation pairs against the implementation with
Node.js, PostgreSQL and the built Actions checkout. Run it from the repository root.

```sh
sh verification/i01/complete.sh
```

The suite needs neither Rattle nor AnTT. The original proofs, generators,
counterexamples and study reports remain available for historical reference.
Formal claims below refer to those original runs. See the [current results](i01/frozen/results.json)
for the scope of the executable checks.

See the [PostgreSQL lease API and release review](postgres-lease-release.md)
for the opt-in implementation that followed the 1.1.0 research.
The [1.2.0 final report](releases/1.2.0.md) matches the CI and release archive
to the npm download and provenance statement.

## I01 · What can an expired worker change after takeover?

**I01-1 passed its bounded model checks.** After B acquires a fresh token,
A cannot overwrite or delete B's live idempotency record in any generated
schedule. If both handlers can commit independently, the business change
can still happen twice. The [experiment and results](i01/README.md) show
which assumptions prevent each failure.

This study targets [1.1.0](https://github.com/nestarc/idempotency/tree/v1.1.0).
It adds no runtime policy. Run the model from the repository root with
Node.js 22 or 24. No services, dependencies or wall-clock sleeps are required.

```sh
node --test verification/i01/model.test.mjs
```

With the repository's development dependencies installed, also compare
the modeled storage calls with the [MemoryStorage source](../src/storage/memory.storage.ts).

```sh
node --test verification/i01/*.test.mjs verification/i01/memory.integration.mjs
```

The memory comparison checks storage calls in one process. The business
transactions in that comparison are simulated.

## I01-2 · PostgreSQL replay and concurrency

All 48 schedule and policy combinations matched the model in PostgreSQL
16.16. Five additional deadline and lock checks passed. See the
[ordered results, assumptions and reproduction guide](i01/postgres/README.md).
With Docker and development dependencies installed, run a disposable
database from the repository root.

```sh
sh verification/i01/postgres/run.sh
```

The business policies live in the experiment. The package continues
to enforce its storage contract.

## I01-3 · AnTT proofs and counterexamples

[Five properties](i01/antt/README.md) cover expired tokens, live ownership,
at most one business commit, recovery of the original receipt and a
successful first attempt. All 48 projected traces agree with I01-2.
Removing either guard reproduces the corresponding PostgreSQL failure.

The [current checks](i01/frozen/postgres/replay.test.mjs) replay the concrete
counterexamples under all four policies. The original proof procedure is
archived in the [study notes](i01/antt/README.md#reproduce).

## I01-4 · Three workers and two expirations

AnTT generated 283 schedules for each of four policies. All 14,260
observations matched the PostgreSQL replay through the NestJS interceptor
and storage adapter. Only the combined policy prevented both duplicate
commits and writes by expired workers. See the [results and scope](i01/paths/README.md).

With development dependencies and Docker available, run the comparison
from the repository root.

```sh
sh verification/i01/postgres/run.sh --paths
```

## I01-5 · Durable fingerprints and concurrent retries

[AnTT and PostgreSQL](i01/fingerprint/README.md) agreed on 119 business
decisions across 32 histories. A live owner can recover the original
result after response expiry when the fingerprint matches. A conflicting
in-flight request can temporarily block a matching retry. The application
retains the first fingerprint and result under the tenant and command.

```sh
sh verification/i01/postgres/run.sh --fingerprint
```

## I01-6 · Bounded result recovery under contention

The [proofs and PostgreSQL experiment](i01/recovery/README.md) show why
a retry can keep losing the request key. Across 100 consecutive losses
the authorized read-only path recovered the original result on the first
read every time. It stops at a finite budget when evidence is unavailable.

```sh
sh verification/i01/postgres/run.sh --recovery
```

## I01-7 · Shared capacity, deadlines and manual review

[Ten HTTP and PostgreSQL histories](i01/budget/README.md) checked how
one retry budget survives competing clients, lost replies and forced
server restarts. Reservations commit before recovery reads. Cases that
expire or exhaust their last inconclusive attempt enter manual review
once. The full experiment starts and stops local child servers.

```sh
sh verification/i01/postgres/run.sh --budget
```

## I01-8 · Concurrent manual decisions and delayed originals

[Actions and Idempotency](i01/manual/README.md) shared a business receipt
through 15 manual reviews and five forced HTTP server restarts. Every
ticket had one decision. No command had two effects. AnTT checked ten
claims and 27 PostgreSQL snapshots. The database test also requires a
built Actions 0.2.0 checkout at `../actions` or `ACTIONS_DIR`.

```sh
sh verification/i01/postgres/run.sh --manual
```

## I01-9 · Reapproval after authority loss or expiry

[The reapproval study](i01/renewal/README.md) retained one business
identity across 22 approval rounds on 11 tickets. PostgreSQL refused 70
calls for retired rounds. Nine tickets reached a manual resolution.
A content conflict and missing authority each prevented one resolution.
AnTT checked eight claims and 36 database snapshots. The full experiment
uses the same built Actions 0.2.0 checkout as I01-8.

```sh
sh verification/i01/postgres/run.sh --renewal
```

## I01-10 · Bounded manual review

[Cap and deadline checks](i01/limits/README.md) covered two application
servers and four forced restarts. Five cases entered terminal hold. A
last eligible round could still finish with zero replacements left.

## I01-11 · Response and key retention

[Cleanup tests](i01/retention/README.md) distinguished replay, unavailable
results, conflict and permanently closed admission. Removing the final
marker for an open command reproduced a duplicate.

## I01-12 · Restore and failover

[Three PostgreSQL servers](i01/failover/README.md) preserved all 100
effects in a sealed batch through A → B → A. Stale and incomplete
restores failed validation.

## I01-13 · Completion and product assessment

See the [evidence and adoption limits](i01/completion.md) for the
original study. From the repository root, with Node 24, Docker,
installed development dependencies and a built Actions 0.2.0 sibling,
run the sequence including the local package probe.

```sh
sh verification/i01/complete.sh
```
