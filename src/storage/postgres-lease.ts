import { randomUUID } from 'crypto';
import type { Pool } from 'pg';

import { IdempotencyLeaseLostError, type claimLease } from '../idempotency-lease';

/** Single PostgreSQL session. Compatible with pg.PoolClient and Actions' ActionTransaction. */
export interface PostgresLeaseTransaction {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

type Claim = ReturnType<typeof claimLease>;
type Work<T> = (tx: PostgresLeaseTransaction) => Promise<T>;

async function guardedWork<T>(
  tx: PostgresLeaseTransaction,
  table: string,
  claim: Claim,
  work: Work<T>,
): Promise<T> {
  const { key, token, fingerprint } = claim;
  claim.assertActive();
  const locked = await tx.query(`SELECT key FROM ${table} WHERE key = $1 FOR UPDATE`, [key]);
  // Never authorize against a replacement inserted after a lock found no row.
  if (locked.rows.length !== 1) throw new IdempotencyLeaseLostError();

  async function checkOwner() {
    // A lock wait can outlive the lease. Read the wall clock in a fresh
    // statement after acquiring the lock, then again after all business SQL.
    const result = await tx.query(
      `SELECT 1 FROM ${table}
       WHERE key = $1 AND token = $2 AND status = 'PROCESSING'
         AND fingerprint IS NOT DISTINCT FROM $3 AND expires_at > clock_timestamp()`,
      [key, token, fingerprint ?? null],
    );
    if (result.rows.length !== 1) throw new IdempotencyLeaseLostError();
    claim.assertActive();
  }

  await checkOwner();
  claim.assertActive();
  let active = true;
  const business: PostgresLeaseTransaction = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: unknown[]) {
      if (!active) throw new Error('Idempotency transaction is closed');
      claim.assertActive();
      // Guard against accidental transaction control. Only run trusted application SQL.
      if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|MERGE)\b/i.test(sql) || /;[\s\S]*\S/.test(sql)) {
        throw new Error('Expected one business query without transaction control');
      }
      return tx.query<Row>(sql, values);
    },
  };
  let value: T;
  try {
    value = await work(business);
  } finally {
    active = false;
  }
  await checkOwner();
  return value;
}

/** @internal The adapter owns checkout and the entire transaction. */
export async function runManaged<T>(pool: Pool, table: string, claim: Claim, work: Work<T>) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const value = await guardedWork(client, table, claim, work);
    claim.assertActive();
    // A lost COMMIT acknowledgement leaves an unknown outcome. Never retry it here.
    discard = true;
    const result = await client.query('COMMIT');
    if (result.command !== 'COMMIT') throw new Error('Idempotency transaction did not commit');
    discard = false;
    claim.succeed();
    return value;
  } catch (error) {
    if (!discard) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/** @internal The caller owns the outer transaction and the connection. */
export async function runJoined<T>(
  tx: PostgresLeaseTransaction,
  table: string,
  claim: Claim,
  work: Work<T>,
) {
  if ('totalCount' in tx && 'connect' in tx) {
    throw new Error('Pass a checked-out transaction client instead of a PostgreSQL pool');
  }
  // SAVEPOINT fails outside an explicit transaction. Its unique name avoids
  // shadowing host savepoints. RELEASE preserves row locks until host commit.
  const savepoint = 'idem_' + randomUUID().replaceAll('-', '');
  await tx.query(`SAVEPOINT ${savepoint}`);
  try {
    const value = await guardedWork(tx, table, claim, work);
    claim.assertActive();
    await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
    claim.succeed();
    return value;
  } catch (error) {
    try {
      await tx.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], 'Host transaction must be rolled back');
    }
    throw error;
  }
}
