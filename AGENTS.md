# @nestarc/idempotency verification

- Keep root `node --test` runnable before `npm ci` using only Node.js built-ins
  and checked-in files. Reserve `*.test.mjs` for these checks. Node discovers
  every supported file in a `test/` directory, including helpers.
- Keep Jest specs and fixtures under `tests/`. Use `*.integration.mjs` for Node
  tests that need packages or services and include them in their explicit
  runner. See the [test guide](tests/README.md) for the release checks.
- Do not introduce or extend Rattle or AnTT in new work, including proofs,
  path generation, tests, CI, builds and releases. Use independent models
  and tests against the actual implementation.
- Preserve the existing I01 experiments, proofs, counterexamples, provenance
  and results. Original tool instructions are for historical reproduction.
- Use `sh verification/i01/complete.sh` for the current I01 suite. Follow
  the [frozen replay guide](verification/i01/frozen/README.md) for prerequisites
  and scope. Keep pinned inputs and expectations separate from observations.
  Never refresh expectations from a failing run.
