#!/bin/sh
# Always use a fresh database, even when TEST_DATABASE_URL is already set.
set -eu
cd "$(dirname "$0")/../../.."
case "${1-}" in
  "") set -- verification/i01/postgres/*.test.mjs ;;
  --paths) set -- verification/i01/paths/postgres.test.mjs ;;
  --fingerprint) set -- verification/i01/fingerprint/postgres.test.mjs ;;
  --recovery) set -- verification/i01/recovery/postgres.test.mjs ;;
  --budget) set -- verification/i01/budget/postgres.test.mjs ;;
  --adoption) set -- verification/i01/adoption/postgres.test.mjs ;;
  --failover) exec node --test verification/i01/failover/postgres.test.mjs ;;
  --retention) set -- verification/i01/retention/postgres.test.mjs ;;
  --limits) set -- verification/i01/limits/postgres.test.mjs ;;
  --renewal) set -- verification/i01/renewal/postgres.test.mjs ;;
  --manual) set -- verification/i01/manual/postgres.test.mjs ;;
  *) echo 'Usage: sh verification/i01/postgres/run.sh [--paths|--fingerprint|--recovery|--budget|--manual|--renewal|--limits|--retention|--failover|--adoption]' >&2; exit 2 ;;
esac
POSTGRES_PASSWORD=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
export POSTGRES_PASSWORD
container=$(docker run --rm --detach --publish 127.0.0.1::5432 \
  --env POSTGRES_PASSWORD --env POSTGRES_USER=i01 postgres:16-alpine)
trap 'docker rm -f "$container" >/dev/null' EXIT
trap 'exit 1' HUP INT TERM
tries=0
until docker exec "$container" pg_isready -h 127.0.0.1 -U i01 -d i01 >/dev/null; do
  tries=$((tries + 1))
  if [ "$tries" -ge 40 ]; then
    echo 'PostgreSQL did not become ready' >&2
    exit 1
  fi
  sleep 1
done
endpoint=$(docker port "$container" 5432/tcp)
export TEST_DATABASE_URL="postgresql://i01:$POSTGRES_PASSWORD@$endpoint/i01"
unset POSTGRES_PASSWORD
node --test "$@"
