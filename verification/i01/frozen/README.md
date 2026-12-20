# I01 replay without Rattle or AnTT

Run [complete.sh](../complete.sh) to check the I01-1 through I01-13 examples
against the current implementation. The 2026-12-20 run covered **1,542 pairs**
of inputs and expectations in 11 studies. All observed files matched the
expected files byte for byte. [results.json](results.json) records the
environment, both sets of hashes and the historical digests.

The [original study](../completion.md), proof sources, generators and proof
drivers remain available. Commit `b8f45af` preserves the original integrated
runner. The current suite runs finite examples and counterexamples. It neither
executes the old tools nor establishes the theorems over arbitrary histories.

## Reproduce

Run `node --test` at the repository root before `npm ci` to check the
models, frozen data and negative cases with Node.js 22 or 24 alone.
The adapter and service checks use explicit `*.integration.mjs` paths.

Use Node.js 24, npm, a POSIX shell, tar and Docker with local port access.
Install the Idempotency development dependencies and build the Actions 0.2.0
checkout for the manual review and integration cases. These commands start
in the Idempotency repository. Set `ACTIONS_DIR` to an absolute path if
Actions lives elsewhere.

```sh
set -eu
export ACTIONS_DIR="${ACTIONS_DIR:-$PWD/../actions}"
npm ci
npm --prefix "$ACTIONS_DIR" ci
npm --prefix "$ACTIONS_DIR" run build
(cd verification/i01/frozen && shasum -a 256 -c SHA256SUMS)

export I01_OUTPUT_DIR="$(mktemp -d)"
sh verification/i01/complete.sh
for f in verification/i01/frozen/*/expected.jsonl; do
  stage=$(basename "$(dirname "$f")")
  cmp "$f" "$I01_OUTPUT_DIR/$stage.observed.jsonl"
done
echo "$I01_OUTPUT_DIR"
```

Each database run creates and removes disposable PostgreSQL 16 containers.
I01-12 uses three servers. I01-7 through I01-10 start local HTTP processes,
including intentional kills. The suite uses natural expiration and can fail
if the host stalls past a deadline. It never writes to the fixtures.
`I01_OUTPUT_DIR` is optional. Use a fresh directory each time. Existing
evidence files cause a failure instead of being overwritten.

After `npm ci`, add the MemoryStorage comparison without Docker.

```sh
node --test verification/i01/memory.integration.mjs
```

For individual database studies use `sh verification/i01/postgres/run.sh`
for I01-2, or append one option from the table. A standalone study checks
its own input and expectation pair. The full suite checks all pins first.

## What was compared

| Study          | Option          | Pairs | Observations                                                                                                                                                        |
| -------------- | --------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I01-1 to I01-3 | default         |    48 | 12 schedules × 4 policies. 276 PostgreSQL actions, 96 time barriers and 5 additional lock or deadline tests. The memory adapter checked the 192 storage operations. |
| I01-4          | `--paths`       | 1,132 | 283 interleavings per policy. 14,260 steps through the NestJS interceptor, PostgreSQL adapter and host ledger with two real expirations.                            |
| I01-5          | `--fingerprint` |    32 | 119 decisions and first receipts. 32 inserts, 55 recoveries, 26 conflicts and 6 refusals.                                                                           |
| I01-6          | `--recovery`    |   218 | 217 lookups across 229 reads plus one ordered trace of 100 contention rounds. 106 found, 102 conflicts, 4 pending and 5 forbidden.                                  |
| I01-7          | `--budget`      |    10 | 83 state observations, 15 charges, 13 probes and 7 tickets after competing requests, lost replies and restarts.                                                     |
| I01-8          | `--manual`      |    27 | Decision, grant, receipt, effect and execution snapshots for 15 tickets. Five forced restarts.                                                                      |
| I01-9          | `--renewal`     |    36 | 11 tickets, 22 approval rounds, 70 refused stale requests and 9 executions.                                                                                         |
| I01-10         | `--limits`      |    13 | 6 tickets, 4 kills, 5 terminal holds and one completion. The stored deadline matched its initial timestamp at every checkpoint.                                     |
| I01-11         | `--retention`   |     9 | 7 protected histories and one unsafe deletion control. The latter produced a second effect.                                                                         |
| I01-12         | `--failover`    |    13 | A → B → A with 100 sealed effects, 98 exact replays, one redaction and one retirement. Only the unsafe clone repeated an effect.                                    |
| I01-13         | `--adoption`    |     4 | 16 steps covering local npm pack/import, takeover, two request keys with one host effect and Actions rollback, commit and replay.                                   |

A pair can contain a full path, an individual lookup or a checkpoint after a
prefix. Repeated prefixes in the retention and failover studies are counted
as checkpoints. The table does not add those observations to the number of
independent schedules.

### Removing a guard

Both guards belong to the host business transaction. All four policies
retain the package token checks on request completion and deletion. Counts
below refer to paths. The same path can have both failures.

| Policy                   | I01-2 duplicates | I01-2 expired A writes | I01-4 duplicates | I01-4 late writers |
| ------------------------ | ---------------: | ---------------------: | ---------------: | -----------------: |
| Both                     |                0 |                      0 |                0 |                  0 |
| Live owner only          |                3 |                      0 |              121 |                  0 |
| Unique business key only |                0 |                      3 |                0 |                 90 |
| Neither                  |                9 |                      6 |              271 |                222 |

On `key-before-1`, A writes after B owns the lease. B subsequently reuses
A's receipt. On `owner-after-7`, A commits before expiry and B can commit
again after takeover. With both guards, the former write is denied on path 1
and B recovers A's receipt on path 7. The [counterexample tests](postgres/replay.test.mjs)
check the exact replies and receipt identities in the JS model. I01-2 compares
the same traces with PostgreSQL.

## Frozen data and provenance

[SHA256SUMS](SHA256SUMS) pins both files in each directory. Each line is one
compact UTF-8 JSON value with a final LF. Order, keys, field order, row
counts and bytes matter. [replay.mjs](replay.mjs) verifies the manifest,
rejects duplicate or mismatched identifiers, compares each ordered step or
snapshot and checks the observed SHA-256 after reading the pins again.
The hashes detect changes relative to the reviewed manifest. They do not
authenticate a replacement of the manifest and data together.

- I01-1 and I01-2 use the existing [JS model](../model.mjs). Reconstructing
  the 48 paths reproduced the historical SHA-256 of the normalized JSONL.
  Each expected line retains the original `[key, observation]` shape.
  The memory test uses the same model with a controlled clock. I01-3
  reuses those paths for the concrete guard-removal witnesses.
- I01-4 [enumerates](paths/model.mjs) pause choices and order-preserving
  interleavings in JS and computes replies with the I01-1 storage rules.
  The historical hash covers the JSON array. The new manifest covers JSONL.
  PostgreSQL receives the input operations. It derives tokens, replies,
  completion or cleanup, visible leases, receipts and writers from the run.
- For I01-5 through I01-12, the historical runs did not retain raw JSONL.
  During migration the original scenarios were run against fresh databases
  and the observations were captured before the proof call. Formatting those
  observations with the archived JavaScript projection rules reproduced
  all eight historical equality-text hashes from the prior run log. That
  one-time check did not invoke a proof engine. The historical hashes record
  provenance and are distinct from the current JSONL hashes.
- [project.mjs](project.mjs) separates those scenarios' abstract inputs
  from their outcomes. The [JS rules](model.mjs) and [review rules](reviews.mjs)
  compute expectations from the inputs. The contention witness specifies a
  fixed four-response sequence for each of 100 rounds. Live drivers retain
  control of transaction barriers, HTTP calls, lock waits, expiry and process
  termination. They compare the resulting ordered inputs **and** observations
  with the pins. They do not simulate a database from the JSONL alone.
  Row numbers identify checkpoints. Distinct concrete races can share an
  abstract projection. Driver assertions also check the underlying SQL,
  authorization and HTTP behavior.
- I01-13 uses the public API assertions as the reference for four ordered
  operation lists. The [driver](../adoption/postgres.integration.mjs) builds in a
  temporary directory and loads the library from the local tarball. The
  package name, version agreement, public imports and receipt identities
  are checked independently of machine paths and tarball timestamps.

UUIDs and opaque receipts are compared by identity within a history.
Clock-dependent checks use SQL deadlines, relative lifetimes and explicit
predicates. I01-10 checks the full timestamp before recording
`deadlineUnchanged`. Only normalized evidence is exported. The
[negative tests](replay.test.mjs) reject the 29 altered observations from
I01-5 through I01-12, including changed intermediate results, and separately
exercise malformed pins, missing rows, reordering and additional step changes.

## Package checks and limits

With the disposable test-only PostgreSQL and Redis URLs described in
[the test guide](../../../tests/README.md), run the following separately.
The Jest suite creates and drops test data. Use a fresh output directory.

```sh
set -eu
export S5_REQUIRE_REAL_STORAGE=1 S7_REQUIRE_REAL_STORAGE=1
export I01_JEST_DIR="$(mktemp -d)"
npm run test:all -- --runInBand --json --outputFile="$I01_JEST_DIR/jest.json"
node --input-type=module -e "import {readJson,verifyJest} from './scripts/release-gates.mjs'; console.log(verifyJest(readJson(process.env.I01_JEST_DIR + '/jest.json')))"
npm run test:release-gates
npm run lint
node_modules/.bin/tsc --noEmit --incremental false
```

The I01 suite passed 34 model, integrity and memory tests and 16 database
tests. The package passed 1,123 Jest tests in 48 suites with no skips or
todos, the Jest evidence check, 81 release-gate tests, lint and TypeScript.
A separate run omitted the proof sources, proof drivers and original path
generator from a temporary checkout. Both runs produced identical JSONL.

These checks cover one environment and the recorded observation points.
They do not cover every possible operation between snapshots, all process
schedules, continuous-write failover, external effects, arbitrary histories
or the full release matrix. The experimental host protocols are not guarantees
of the Idempotency package. The suite makes no runtime or release changes.
