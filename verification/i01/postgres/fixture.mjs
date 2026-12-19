import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const { Pool } = require('pg');
const { PostgresStorage } = require('../../../src/storage/postgres.storage.ts');

export const fingerprint = 'same-request';

// Use a different, pinned PostgreSQL backend for each worker and the observer.
// The adapter uses only pool.query. Forward it to the worker's checked-out client.
export async function fixture(t, { thirdWorker = false } = {}) {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'Set TEST_DATABASE_URL for a disposable database or use run.sh');
  const size = thirdWorker ? 4 : 3;
  const pool = new Pool({ connectionString, max: size, connectionTimeoutMillis: 5000 });
  const schema = 'i01_' + randomUUID().replaceAll('-', '');
  const clients = [];
  let initialized = false;
  t.after(async () => {
    for (const db of clients) db.release(true);
    try {
      if (initialized) await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await pool.end();
    }
  });
  for (let i = 0; i < size; i++) clients.push(await pool.connect());
  const [observer, a, b, c] = clients;
  assert.equal(new Set(clients.map((db) => db.processID)).size, size);
  await observer.query('CREATE SCHEMA ' + schema);
  initialized = true;
  await Promise.all(
    clients.map((db) =>
      db.query(
        'SET search_path TO ' +
          schema +
          "; SET statement_timeout = '25s'; SET default_transaction_isolation = 'read committed'",
      ),
    ),
  );
  await initialize(observer);
  const version = (await observer.query('SHOW server_version')).rows[0].server_version;
  t.diagnostic(
    'PostgreSQL ' + version + ', backend PIDs ' + clients.map((db) => db.processID).join(', '),
  );
  return { observer: worker(observer), A: worker(a), B: worker(b), ...(c ? { C: worker(c) } : {}) };
}

export async function transaction(db, work) {
  await db.query('BEGIN');
  try {
    const value = await work();
    await db.query('COMMIT');
    return value;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function owns(db, key, token) {
  const result = await db.query(
    `SELECT 1 FROM idempotency_records WHERE key=$1 AND token=$2 AND status='PROCESSING'
       AND expires_at > clock_timestamp()`,
    [key, token],
  );
  return result.rowCount === 1;
}

// Application-side experiment only. No reference-model output enters these decisions.
// The receipt (when enabled) and one durable business entry share a transaction.
export async function apply(db, policy, key, name, token, beforeCommit) {
  const guard = policy === 'owner' || policy === 'both';
  const unique = policy === 'key' || policy === 'both';
  const denied = new Error('No live processing ownership');
  try {
    return await transaction(db, async () => {
      if (guard) {
        await db.query('SELECT key FROM idempotency_records WHERE key=$1 FOR UPDATE', [key]);
        if (!(await owns(db, key, token))) throw denied;
      }

      let receipt;
      let reply = 'committed';
      if (unique) {
        const inserted = await db.query(
          `INSERT INTO receipts (tenant, command) VALUES ('t1', $1)
           ON CONFLICT (tenant, command) DO NOTHING RETURNING receipt`,
          [key],
        );
        if (inserted.rowCount) {
          receipt = inserted.rows[0].receipt;
        } else {
          // At READ COMMITTED a fresh statement sees the concurrent winner.
          const prior = await db.query(
            "SELECT receipt FROM receipts WHERE tenant='t1' AND command=$1",
            [key],
          );
          assert.equal(prior.rowCount, 1);
          receipt = prior.rows[0].receipt;
          reply = 'reused';
        }
      }

      if (reply === 'committed') {
        const effect = await db.query(
          `INSERT INTO effects (tenant,command,worker,token,receipt)
           VALUES ('t1',$1,$2,$3,COALESCE($4::uuid, gen_random_uuid())) RETURNING receipt`,
          [key, name, token, receipt],
        );
        receipt = effect.rows[0].receipt;
      }
      if (beforeCommit) await beforeCommit();
      // A unique insert or the business statement may have waited past the deadline.
      if (guard && !(await owns(db, key, token))) throw denied;
      return { reply, receipt };
    });
  } catch (error) {
    if (error === denied) return { reply: 'denied' };
    throw error;
  }
}

export async function effects(db, key) {
  return (
    await db.query(
      "SELECT worker,token,receipt FROM effects WHERE tenant='t1' AND command=$1 ORDER BY seq",
      [key],
    )
  ).rows;
}

export async function waitUntil(db, column, seconds = 0) {
  assert.ok(['expires_at', 'created_at'].includes(column));
  await db.query(
    `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
    (max(${column}) - clock_timestamp())) + $1::numeric)::float8) FROM idempotency_records`,
    [seconds],
  );
}

export async function initialize(observer) {
  await PostgresStorage.createSchema(observer);
  await observer.query(`
    CREATE TABLE receipts (
      tenant text NOT NULL, command text NOT NULL,
      receipt uuid NOT NULL DEFAULT gen_random_uuid(),
      PRIMARY KEY (tenant, command)
    );
    CREATE TABLE effects (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      tenant text NOT NULL, command text NOT NULL,
      worker text NOT NULL, token uuid NOT NULL, receipt uuid NOT NULL UNIQUE
    )`);
}
export const worker = (db) => ({
  db,
  store: new PostgresStorage({ pool: { query: db.query.bind(db) } }),
});
