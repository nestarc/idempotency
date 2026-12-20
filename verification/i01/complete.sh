#!/bin/sh
# Research suite only. Requires Node, Docker and the built sibling Actions checkout.
set -eu
cd "$(dirname "$0")/../.."
export ACTIONS_DIR="${ACTIONS_DIR:-$PWD/../actions}"
node --test verification/i01/*.test.mjs verification/i01/memory.integration.mjs verification/i01/frozen/*.test.mjs verification/i01/frozen/*/*.test.mjs
sh verification/i01/postgres/run.sh
for stage in paths fingerprint recovery budget manual renewal limits retention failover adoption
do
  printf '\nRunning %s\n' "$stage"
  sh verification/i01/postgres/run.sh "--$stage"
done
