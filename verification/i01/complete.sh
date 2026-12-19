#!/bin/sh
# Research suite only. Requires Node, AnTT, Docker and the built sibling Actions checkout.
set -eu
cd "$(dirname "$0")/../.."
export ACTIONS_DIR="${ACTIONS_DIR:-$PWD/../actions}"
node --test verification/i01/*.test.mjs
# I01-3 includes a fresh I01-2 comparison.
node verification/i01/antt/verify.mjs --postgres
for stage in paths fingerprint recovery budget manual renewal limits retention failover adoption
do
  printf '\nRunning %s\n' "$stage"
  sh verification/i01/postgres/run.sh "--$stage"
done
