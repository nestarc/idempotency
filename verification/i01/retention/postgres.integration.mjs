import { createRequire } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, effects } from '../postgres/fixture.mjs';
import { fingerprintOf } from '../fingerprint/business.mjs';
import { install, deliver, clean, cacheKey } from './lifecycle.mjs';
import { checkHistory } from '../frozen/project.mjs';

// Prove a real lock wait in each direction before unblocking either client.
async function race(ctx, first, second) {
  const ready = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const leader = first(async () => {
    ready.resolve(true);
    await gate.promise;
  });
  assert.equal(await Promise.race([ready.promise, leader.then(() => false)]), true);
  const follower = second();
  try {
    const until = Date.now() + 5000;
    while (
      !(
        await ctx.observer.db.query('SELECT $1=ANY(pg_blocking_pids($2)) AS waiting', [
          ctx.A.db.processID,
          ctx.B.db.processID,
        ])
      ).rows[0].waiting
    ) {
      assert.ok(Date.now() < until, 'missing PostgreSQL waiter');
      await delay(10);
    }
  } finally {
    gate.resolve();
  }
  return Promise.all([leader, follower]);
}

test('I01-11 · cache expiry, compact receipts, retirement and unsafe erasure', async (t) => {
  const ctx = await fixture(t);
  const { db } = ctx.observer;
  await install(ctx, [
    'ttl',
    'compact',
    'retire',
    'unsafe',
    'clean-first',
    'writer-first',
    'rollback',
    'never',
  ]);
  const traces = [];
  function history(command) {
    const ops = [],
      outcomes = [];
    let original;
    function record(op, reply) {
      ops.push(op);
      outcomes.push(reply?.kind ?? 'noop');
      if (reply?.kind === 'inserted') original = reply.result;
      else if (reply?.kind === 'replayed') assert.deepEqual(reply.result, original);
      else assert.equal(reply?.result, undefined);
    }
    const send = async (value, slot = 'shared', ttl = 60) => {
      const r = await deliver(ctx.A, command, value, { slot, ttl });
      record(value === 1 ? 'deliver one' : 'deliver two', r);
      return r;
    };
    async function cleanup(op) {
      await clean(ctx.A.db, command, op);
      record(op);
    }
    async function check(state, count) {
      const {
        rows: [row],
      } = await db.query(
        `
        SELECT a.command IS NOT NULL AS admitted,r.fingerprint,r.result,r.receipt
        FROM (SELECT 't1' AS tenant,$1::text AS command) k LEFT JOIN admission a USING(tenant,command)
        LEFT JOIN receipts r USING(tenant,command)`,
        [command],
      );
      const observed = await effects(db, command);
      assert.equal(observed.length, count);
      let stored = row.admitted ? 'fresh' : 'closed';
      if (row.receipt) {
        assert.equal(row.receipt, observed.at(-1).receipt);
        const amount = original.amount;
        assert.equal(
          row.fingerprint,
          fingerprintOf({ tenant: 't1', command, amount, currency: 'KRW' }),
        );
        if (row.result) assert.deepEqual(row.result, original);
        stored = (row.result ? 'full ' : 'compact ') + (amount === 1 ? 'one' : 'two');
      }
      assert.equal(stored, state);
      if (stored === 'closed' || stored.startsWith('compact')) {
        assert.equal(
          (await db.query('SELECT 1 FROM aliases WHERE command=$1', [command])).rowCount,
          0,
        );
        for (const slot of ['shared', 'other'])
          assert.equal(
            (
              await db.query('SELECT 1 FROM idempotency_records WHERE key=$1', [
                cacheKey(command, slot),
              ])
            ).rowCount,
            0,
          );
      }
      traces.push({
        ops: [...ops],
        outcomes: [...outcomes],
        state: stored,
        count: observed.length,
      });
    }
    return { send, cleanup, check, record };
  }

  const ttl = history('ttl');
  await ttl.send(1, 'shared', 1);
  await ttl.send(1, 'other');
  await db.query(
    `SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))+0.01)
    FROM idempotency_records WHERE key=$1`,
    [cacheKey('ttl', 'shared')],
  );
  assert.equal(await ctx.observer.store.get(cacheKey('ttl', 'shared')), null);
  const { PostgresSweepService } = createRequire(import.meta.url)(
    '../../../src/services/postgres-sweep.service.ts',
  );
  const sweep = new PostgresSweepService({
    tableName: ctx.observer.store.tableName,
    pool: { connect: async () => ({ query: db.query.bind(db), release() {} }) },
  });
  assert.deepEqual(await sweep.sweep(), { deleted: 1 });
  ttl.record('sweep');
  assert.deepEqual((await db.query('SELECT key FROM idempotency_records')).rows, [
    { key: cacheKey('ttl', 'other') },
  ]);
  await ttl.send(1);
  await ttl.send(2, 'other');
  await ttl.check('full one', 1);

  const compact = history('compact');
  await compact.send(1);
  await compact.send(1, 'other');
  await compact.cleanup('redact');
  await compact.check('compact one', 1);
  for (const slot of ['shared', 'other']) {
    assert.equal((await compact.send(1, slot)).kind, 'unavailable');
    assert.equal((await compact.send(2, slot)).kind, 'conflict');
  }
  await compact.check('compact one', 1);

  const retire = history('retire');
  await retire.send(2);
  await retire.cleanup('retire');
  await retire.send(2);
  await retire.send(1, 'other');
  await retire.check('closed', 1);
  await assert.rejects(
    db.query("INSERT INTO receipts(tenant,command,fingerprint) VALUES('t1','retire','old')"),
    { code: '23503' },
  );
  const never = history('never');
  await never.cleanup('retire');
  await never.send(1);
  await never.check('closed', 0);

  const lost = history('unsafe');
  const before = await lost.send(1);
  await lost.cleanup('sweep');
  await lost.cleanup('redact');
  await lost.cleanup('erase');
  const after = await lost.send(1, 'other');
  assert.notEqual(after.result.chargeId, before.result.chargeId);
  await lost.check('full one', 2);

  const a = history('clean-first');
  await a.send(1);
  const [, late] = await race(
    ctx,
    (p) => clean(ctx.A.db, 'clean-first', 'retire', p),
    () => deliver(ctx.B, 'clean-first', 1),
  );
  a.record('retire');
  a.record('deliver one', late);
  await a.check('closed', 1);

  const b = history('writer-first');
  const [winner] = await race(
    ctx,
    (pause) => deliver(ctx.A, 'writer-first', 2, { pause }),
    () => clean(ctx.B.db, 'writer-first', 'redact'),
  );
  b.record('deliver two', winner);
  b.record('redact');
  await b.send(2);
  await b.check('compact two', 1);

  const rollback = history('rollback');
  await rollback.send(1);
  await assert.rejects(
    clean(ctx.A.db, 'rollback', 'retire', () => {
      throw new Error('aborted');
    }),
    /aborted/,
  );
  await rollback.send(1);
  await rollback.check('full one', 1);
  t.diagnostic('7 protected histories, 2 observed lock waits and 1 duplicate after unsafe erase');
  checkHistory('retention', traces);
});
