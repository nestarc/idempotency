import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { intercept, scopedKey } from '../paths/requests.mjs';
import { transaction } from '../postgres/fixture.mjs';

const require = createRequire(import.meta.url);
const { ConflictException, UnprocessableEntityException } = require('@nestjs/common');
const { defer } = require('rxjs');
const { stableJsonStringify } = require('../../../src/utils/stable-json.ts');

// Keep the existing unique (tenant, command) constraint. Neither the client
// request key nor the digest participates in business uniqueness.
export async function prepare(ctx) {
  await ctx.observer.db.query(`
    ALTER TABLE receipts
      ADD COLUMN fingerprint text NOT NULL,
      ADD COLUMN result jsonb NOT NULL;
  `);
}

// Read the clock only after any FOR UPDATE wait. A stale worker sees no
// business response even if it submits the original fingerprint.
async function lease(db, req) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT token,status,fingerprint,expires_at>clock_timestamp() AS live
       FROM idempotency_records WHERE key=$1`,
    [req.key],
  );
  if (row?.token === req.token) assert.equal(row.fingerprint, req.fingerprint);
  return row;
}

class LostOwnership extends Error {
  constructor(trial) {
    super('No current processing token');
    this.trial = trial;
  }
}

// The caller owns the transaction. A failed check must abort the entire
// unit, including any Actions state change in the same transaction.
export async function applyInTransaction(db, req, beforeCheck) {
  const candidate = {
    chargeId: randomUUID(),
    amount: req.body.amount,
    currency: req.body.currency,
  };
  const trial = { token: req.token, fingerprint: req.fingerprint, candidate };

  async function authorize() {
    trial.lease = await lease(db, req);
    const row = trial.lease;
    if (!row?.live || row.status !== 'PROCESSING' || row.token !== req.token)
      throw new LostOwnership(trial);
  }
  const key = [req.body.tenant, req.body.command];
  await db.query('SELECT key FROM idempotency_records WHERE key=$1 FOR UPDATE', [req.key]);
  await authorize();
  const insert = await db.query(
    `INSERT INTO receipts(tenant,command,fingerprint,receipt,result)
           VALUES($1,$2,$3,$4,$5)
           ON CONFLICT (tenant,command) DO NOTHING RETURNING result`,
    [...key, req.fingerprint, candidate.chargeId, candidate],
  );
  let result;
  if (insert.rowCount) {
    result = insert.rows[0].result;
    await db.query(
      `INSERT INTO effects(tenant,command,worker,token,receipt) VALUES($1,$2,$3,$4,$5)`,
      [...key, req.worker, req.token, result.chargeId],
    );
  } else {
    // READ COMMITTED needs a fresh statement after waiting on an insert.
    // A mismatch returns no result, and never changes the original row.
    const prior = await db.query(
      `SELECT CASE WHEN fingerprint=$3 THEN result END AS result
             FROM receipts WHERE tenant=$1 AND command=$2`,
      [...key, req.fingerprint],
    );
    assert.equal(prior.rowCount, 1);
    result = prior.rows[0].result;
  }
  await beforeCheck?.();
  await authorize();
  if (result === null) return { ...trial, decision: 'conflict' };
  return { ...trial, decision: insert.rowCount ? 'inserted' : 'recovered', result };
}

async function commit(db, req, beforeCheck) {
  try {
    return await transaction(db, () => applyInTransaction(db, req, beforeCheck));
  } catch (error) {
    if (!(error instanceof LostOwnership)) throw error;
    return { ...error.trial, decision: 'refused' };
  }
}

export function requestKey(command, { tenant = 't1', slot = 'shared' } = {}) {
  return Buffer.from(JSON.stringify([tenant, command, slot])).toString('base64url');
}

export function fingerprintOf(body) {
  return createHash('sha256').update(stableJsonStringify(body)).digest('hex');
}

// Run the checked-out Nest interceptor with its default request-body digest.
// Only this experiment observes the acquisition token to fence the handler.
export async function send(ctx, worker, command, amount, options = {}) {
  const { tenant = 't1', reordered = false, processingTtl = 20, ttl = 20 } = options;
  const raw = requestKey(command, options);
  const body = reordered
    ? { currency: 'KRW', amount, command, tenant }
    : { tenant, command, amount, currency: 'KRW' };
  const fingerprint = fingerprintOf(body);
  const { db, store } = ctx[worker];
  let token, trial, cleanup;
  const key = scopedKey(raw);
  const storage = {
    get: (k) => store.get(k),
    async create(k, fp, d) {
      assert.deepEqual([k, fp, d], [key, fingerprint, processingTtl]);
      const acquire = () => store.create(k, fp, d);
      const acquired = options.beforeAcquireCommit
        ? await transaction(db, async () => {
            const result = await acquire();
            assert.ok(result.acquired);
            await options.beforeAcquireCommit();
            return result;
          })
        : await acquire();
      token = acquired.token;
      return acquired;
    },
    complete: (...args) => store.complete(...args),
    async delete(...args) {
      cleanup = await store.delete(...args);
      return cleanup;
    },
  };
  const { response, res, headers } = intercept(storage, raw, body, { processingTtl, ttl }, () =>
    defer(async () => {
      assert.ok(token);
      await options.beforeApply?.();
      trial = await commit(db, { key, token, worker, body, fingerprint }, options.beforeCheck);
      if (trial.decision === 'conflict')
        throw new UnprocessableEntityException('Command content differs');
      if (trial.decision === 'refused') throw new ConflictException('Processing ownership expired');
      return trial.result;
    }),
  );
  try {
    const result = await response;
    assert.equal(res.statusCode, 201);
    assert.equal(headers['idempotency-status'], trial ? 'created' : 'replayed');
    if (trial) assert.deepEqual(result, trial.result);
    return { kind: trial?.decision ?? 'replayed', result, trial };
  } catch (error) {
    if (!(error instanceof ConflictException || error instanceof UnprocessableEntityException))
      throw error;
    const status = error.getStatus();
    if (trial) {
      assert.ok(cleanup === 'ok' || cleanup === 'stale');
      assert.equal(status, trial.decision === 'conflict' ? 422 : 409);
      assert.equal(
        error.message,
        trial.decision === 'conflict' ? 'Command content differs' : 'Processing ownership expired',
      );
      return { kind: trial.decision, trial, cleanup };
    }
    assert.equal(headers['idempotency-status'], status === 422 ? 'mismatch' : 'conflict');
    return { kind: status === 422 ? 'mismatch' : 'busy' };
  }
}
