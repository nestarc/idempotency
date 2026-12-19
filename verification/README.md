# Idempotency verification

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
node --test verification/i01/*.test.mjs
```

The memory comparison checks storage calls in one process. The business
transactions are simulated. Real PostgreSQL races and formal proofs are
separate follow-up work.
