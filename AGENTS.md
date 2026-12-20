# @nestarc/idempotency verification

- Do not introduce or extend Rattle or AnTT in new work, including proofs,
  path generation, tests, CI, builds and releases. Use independent models
  and tests against the actual implementation.
- Preserve the existing I01 experiments, proofs, counterexamples, provenance
  and results. Original tool instructions are for historical reproduction.
- Use `sh verification/i01/complete.sh` for the current I01 suite. Follow
  the [frozen replay guide](verification/i01/frozen/README.md) for prerequisites
  and scope. Keep pinned inputs and expectations separate from observations.
  Never refresh expectations from a failing run.
