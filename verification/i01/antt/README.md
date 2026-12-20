# I01-3 · Live processing ownership and a durable business key

**AnTT checked all five properties.** Ownership prevents a retired worker
from writing. A unique receipt prevents a second commit even if two workers
were each authorized at different times. The [PostgreSQL experiment](../postgres/README.md)
matched the same counterexamples when each condition was removed.

## Specification

Fix one tenant, command and payload. The state is a pair `(L, D)`.
`L` is the logical request record and `D` is a durable business receipt,
initially empty. A successful business write emits a distinct event
`wrote(r)`. Counting these events detects duplicates even if exactly one
response is cached.

- `L` is vacant, processing or cached. It carries the last acquisition
  number `g`, initially zero. A fresh acquisition requires vacancy and
  advances `g` by one. Natural numbers represent the order of distinct
  tokens. PostgreSQL uses opaque UUIDs and never needs to compare their
  order.
- A processing or cached record has a positive remaining lifetime. In
  [the source](src/Lib.antt), field `n` represents `n + 1` ticks. Waiting
  that long produces vacancy, including exact equality at the deadline.
  The clock never runs backwards. Time and token replacement leave `D`
  unchanged.
- `Live(L,t)` holds exactly when `L` is processing with token `t`.
  Completion requires that condition and starts a new cache lifetime.
  Deletion accepts the matching live token, including a cached record.
  Cleanup of an absent record returns `ok`. Neither deletion nor cache
  expiry erases the business receipt.
- Let `O` enable the live-owner check and `K` enable the unique business
  key. The [business step](src/Lib.antt#L137) takes token `t` and proposed
  receipt `r`. The first matching row determines its outcome. It leaves
  the request record unchanged.

| Condition          | Next durable receipt | Reply       | New effects |
| ------------------ | -------------------- | ----------- | ----------: |
| `O ∧ ¬Live(L,t)`   | D                    | `denied`    |           0 |
| `K ∧ D = saved(a)` | D                    | `reused(a)` |           0 |
| `K ∧ D = empty`    | saved(r)             | `wrote(r)`  |           1 |
| Otherwise          | D                    | `wrote(r)`  |           1 |

## What was proved

Write `δ(S,e)` for the next state and reply. For a finite list of events
`H`, `run(S,H)` folds these steps and `W(S,H)` counts new effects. The
statements below quantify over arbitrary finite histories, independently
of the twelve example schedules.

| ID  | Statement                                                                                                                                                                                            | Checked declarations                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | Once token `t` expires, no suffix can restore it. A late completion leaves the lease unchanged and returns `stale`. A late deletion also preserves the lease and returns `ok` only on absence.       | [`expires`, `retired_forever`, `after_expiry`, `stale_complete`, `stale_delete`](src/Lib.antt#L146), [`expiry_is_final`](src/Lib.antt#L399) |
| B   | For either value of `K`, if `O` is enabled then `wrote(r) ⇒ Live(L,t)`. Under both guards the retired worker is denied even when a durable result exists.                                            | [`authorized_write`, `retired_denied`](src/Lib.antt#L249)                                                                                   |
| C   | For either value of `O`, with `K` enabled, if `δ(S,apply(t,r)) = (S′,wrote(r))` then `W(S′,H) = 0` for every suffix `H`.                                                                             | [`commit_saves`, `retained`, `no_second_commit`](src/Lib.antt#L266)                                                                         |
| D   | Under C's premise, any live retry after `H` returns `reused(r)` for any proposed result. Under both guards an immediate completion with that returned value caches `r` and preserves `D = saved(r)`. | [`same_receipt`, `retry_and_cache`](src/Lib.antt#L341)                                                                                      |
| E   | For every issuance number, positive lease duration and candidate receipt, acquiring a vacant key with no prior receipt permits a successful first commit.                                            | [`normal_commit`](src/Lib.antt#L385), `example_normal`, `example_takeover`                                                                  |

The key induction for A tracks `t ≤ g` in a vacant slot and `t < g` in
a live slot. Every acquisition, clock advance, completion, cleanup and
business step preserves retirement. For C and D the induction starts at
the first commit. Every subsequent event preserves the same receipt and
emits no second write. E provides a success case so a policy denying
every request cannot satisfy the study.

## Counterexamples and PostgreSQL agreement

The [verifier](verify.mjs) checks both positive and negative evidence.
In temporary copies it changes the policy used by two concrete assertions.
The expected type mismatches are required by name. A failed build or an
unrelated error cannot count as a counterexample. Independently, AnTT
accepts the [weakened outcomes](src/Lib.antt#L509) and the complete
sequences for each policy.

| Removed business condition | Protected expectation that fails | Duplicate paths | Paths where expired A writes |
| -------------------------- | -------------------------------- | --------------- | ---------------------------- |
| Neither                    | None                             | None            | None                         |
| Owner check                | `guarded_late`                   | None            | 1–3                          |
| Unique key                 | `guarded_handoff`                | 7–9             | None                         |
| Both                       | Both expectations                | 1–9             | 1–6                          |

1. **Path 1, key only.** A expires, B acquires, A writes first. B reuses
   A's receipt. The unique key kept the count at one but allowed the late writer.
2. **Path 7, owner only.** A committed while live and paused before storing
   the reply. After expiry and takeover, A's completion is stale. B commits
   again with a valid token. Both writes passed their ownership checks.
3. **Path 6, neither.** B writes and caches its receipt. A commits again,
   then its stale completion leaves B's cached receipt intact.

All four policies retain the adapter's token comparisons on completion
and deletion. A never changed B's record in any of the 48 executions.

### Connecting the three models of execution

[The generator](paths.mjs) reads the [I01-1 schedules](../model.mjs).
Only commands and policy switches enter the AnTT interpreter. It chooses
completion or cleanup from its own previous result. The other side of each
equality is the reference trace projected to events, replies, remaining
lifetime, cache contents and the abstract book. Each worker proposes at
most one receipt in these schedules, so the projection names a receipt
by its writer, including B-first runs. Business commits determine the
abstract book. PostgreSQL checks the final durable receipt independently.

The 48 equalities cover 276 storage and business steps plus two clock
advances per run. With `--postgres`, the [I01-2 runner](../postgres/replay.integration.mjs)
also checks the full normalized observations against the JavaScript
reference and returns a digest. Both sides must match the recorded
digest. The four additional blocking tests and the exact deadline test
run separately from the 48 equalities.

## Reproduce

Use Node.js 22 or 24 with `antt` and `antt-core` in `PATH` or set
`ANTT_BIN_DIR` to their directory. The run used the same pinned
[AnTT source](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/antt)
as [Actions P08-3](https://github.com/nestarc/actions/blob/v0.2.0/verification/p08/antt/README.md#reproduce).
From the Idempotency root, the first command uses recorded PostgreSQL
evidence. The second also needs development dependencies and Docker and
runs a fresh disposable PostgreSQL instance.

```sh
node verification/i01/antt/verify.mjs
node verification/i01/antt/verify.mjs --postgres
```

On macOS arm64 with Node.js 24.23.0 and PostgreSQL 16.16, AnTT accepted
99 source declarations and 48 generated equalities with zero holes and
zero rejections in the positive run. The new kernel checked 488 core
items including 14 selected claims, seven witnesses and all 48 paths.
The verifier requests both kernels on Linux. No cache, additional
axioms or native extensions were enabled.

| Evidence                                                  | SHA-256                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------ |
| I01-2 normalized reference and database traces            | `35760aed0eb26899c2dbf975f33dcf63878382b9dc33b6af24c1abfecfdf16a4` |
| Printed core including generated equalities on this build | `0e4c7df8bbbe441c0b34fe166d601f1080f1839ab58bcd0a6556c5fc72171c79` |

## Assumptions and limits

The final locked ownership check and transactional effect form one
abstract step. SQL must serialize competing operations and commit the
unique receipt and business mutation together. There is no wall-clock
guarantee for the gap before physical commit. Receipt retention and fresh
tokens are essential. A caller with a live token can supply any cache
payload to the low-level adapter. The retry theorem concerns the original
business receipt and its immediate, faithful completion.

The finite comparison does not prove general equivalence to TypeScript,
SQL or the compiler. No theorem covers authorization to read a response,
conflicting payloads, arbitrary external effects, HTTP delivery or
eventual progress. The two business guards remain application policies
in the experiment.
