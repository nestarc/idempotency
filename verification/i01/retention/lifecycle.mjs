import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { transaction } from '../postgres/fixture.mjs';
import {
  applyInTransaction,
  fingerprintOf,
  requestKey,
  prepare,
} from '../fingerprint/business.mjs';
import { scopedKey, receiptOf } from '../paths/requests.mjs';

const { encodeReplayBody } = createRequire(import.meta.url)('../../../src/utils/replay-body.ts');

export async function install(ctx, commands) {
  await prepare(ctx);
  const { db } = ctx.observer;
  await db.query(`
    ALTER TABLE receipts ALTER COLUMN result DROP NOT NULL;
    CREATE TABLE admission (tenant text,command text,PRIMARY KEY(tenant,command));
    ALTER TABLE receipts ADD FOREIGN KEY (tenant,command) REFERENCES admission;
    CREATE TABLE aliases (tenant text,command text,key text PRIMARY KEY,
      FOREIGN KEY (tenant,command) REFERENCES admission);
  `);
  await db.query("INSERT INTO admission SELECT 't1',unnest($1::text[])", [commands]);
}
const lock = (db, key) =>
  db.query('SELECT 1 FROM admission WHERE tenant=$1 AND command=$2 FOR UPDATE', key);
export const cacheKey = (command, slot) => scopedKey(requestKey(command, { slot }));

// All input paths check the independently provisioned admission list
// before reading a cache. A missing row never provisions itself.
export function deliver({ db, store }, command, value, { slot = 'shared', ttl = 60, pause } = {}) {
  return transaction(db, async () => {
    if (!(await lock(db, ['t1', command])).rowCount) return { kind: 'refused' };
    const key = cacheKey(command, slot);
    const body = { tenant: 't1', command, amount: value, currency: 'KRW' };
    const fingerprint = fingerprintOf(body);
    const prior = await store.get(key);
    if (prior) {
      assert.equal(prior.status, 'COMPLETED');
      if (prior.fingerprint !== fingerprint) return { kind: 'conflict' };
      return { kind: 'replayed', result: receiptOf(prior.responseBody) };
    }
    const {
      rows: [marker],
    } = await db.query(
      "SELECT fingerprint FROM receipts WHERE tenant='t1' AND command=$1 AND result IS NULL",
      [command],
    );
    if (marker) return { kind: marker.fingerprint === fingerprint ? 'unavailable' : 'conflict' };
    const { acquired, token } = await store.create(key, fingerprint, 60);
    assert.ok(acquired);
    const applied = await applyInTransaction(
      db,
      { key, token, body, fingerprint, worker: 'app' },
      pause,
    );
    if (applied.decision === 'conflict') {
      assert.equal(await store.delete(key, token), 'ok');
      return { kind: 'conflict' };
    }
    const result = applied.result;
    assert.equal(
      await store.complete(key, token, { statusCode: 201, body: encodeReplayBody(result) }, ttl),
      'ok',
    );
    await db.query("INSERT INTO aliases VALUES('t1',$1,$2) ON CONFLICT DO NOTHING", [command, key]);
    return { kind: applied.decision === 'inserted' ? 'inserted' : 'replayed', result };
  });
}

export function clean(db, command, op, pause) {
  assert.ok(['redact', 'retire', 'sweep', 'erase'].includes(op));
  return transaction(db, async () => {
    const key = ['t1', command];
    if (!(await lock(db, key)).rowCount) return;
    const expired = op === 'sweep' ? ' AND i.expires_at<=clock_timestamp()' : '';
    await db.query(
      `DELETE FROM idempotency_records i USING aliases a
      WHERE i.key=a.key AND a.tenant=$1 AND a.command=$2` + expired,
      key,
    );
    await db.query(
      `DELETE FROM aliases a WHERE tenant=$1 AND command=$2
      AND NOT EXISTS (SELECT 1 FROM idempotency_records i WHERE i.key=a.key)`,
      key,
    );
    if (op === 'redact')
      await db.query('UPDATE receipts SET result=NULL WHERE tenant=$1 AND command=$2', key);
    // 'erase' deliberately drops the uniqueness evidence while admission
    // remains open. It is used only as an unsafe experimental control.
    if (op === 'retire' || op === 'erase')
      await db.query('DELETE FROM receipts WHERE tenant=$1 AND command=$2', key);
    if (op === 'retire')
      await db.query('DELETE FROM admission WHERE tenant=$1 AND command=$2', key);
    await pause?.();
  });
}
