import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { apply, effects, fingerprint, fixture, transaction, waitUntil } from './fixture.mjs';

const key = 'same-command';

async function claim(worker, ttl = 10) {
  const { acquired, token } = await worker.store.create(key, fingerprint, ttl);
  assert.ok(acquired && token);
  return token;
}

// Observe the actual blocker before letting the winning transaction continue.
// A delay alone cannot establish that the two transactions overlapped.
async function blocked(observer, holding, waiting) {
  const end = performance.now() + 5000;
  while (performance.now() < end) {
    const { rows } = await observer.query(
      'SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked',
      [holding.processID, waiting.processID],
    );
    if (rows[0].blocked) return;
    await delay(10);
  }
  assert.fail('No lock wait observed between the two workers');
}

async function assertPrivate(observer) {
  assert.deepEqual(await effects(observer, key), []);
  assert.equal((await observer.query('SELECT * FROM receipts')).rowCount, 0);
}

test('I01-2 / takeover fails before expiry and succeeds exactly at equality', async (t) => {
  const { A, B } = await fixture(t);
  const original = await claim(A);
  assert.deepEqual(await B.store.create(key, fingerprint, 10), { acquired: false });
  // Only this boundary probe moves a deadline. All calls in this transaction
  // see the same PostgreSQL now(), including the real adapter's predicates.
  const next = await transaction(B.db, async () => {
    const update = await B.db.query(
      'UPDATE idempotency_records SET expires_at=now() WHERE key=$1 AND token=$2',
      [key, original],
    );
    assert.equal(update.rowCount, 1);
    assert.equal(await B.store.get(key), null);
    assert.equal(
      await B.store.complete(key, original, { statusCode: 201, body: 'old' }, 60),
      'stale',
    );
    assert.equal(await B.store.delete(key, original), 'ok');
    const retained = await B.db.query(
      'SELECT 1 FROM idempotency_records WHERE token=$1 AND expires_at=now()',
      [original],
    );
    assert.equal(retained.rowCount, 1);
    return claim(B);
  });
  assert.notEqual(next, original);
  assert.equal((await A.store.get(key)).token, next);
});

for (const [policy, first] of [
  ['key', 'A'],
  ['key', 'B'],
  ['both', 'B'],
]) {
  test(`I01-2 / ${policy} / ${first} holds an uncommitted write while its peer waits`, async (t) => {
    const ctx = await fixture(t);
    const observer = ctx.observer.db;
    const tokenA = await claim(ctx.A, 1);
    await waitUntil(observer, 'expires_at');
    const tokens = { A: tokenA, B: await claim(ctx.B) };
    const second = first === 'A' ? 'B' : 'A';
    const run = (name, hook) => apply(ctx[name].db, policy, key, name, tokens[name], hook);
    let pending;
    const winner = await run(first, async () => {
      pending = run(second);
      // Keep the rejection observed until the holding transaction releases its lock.
      pending.catch(() => {});
      await blocked(observer, ctx[first].db, ctx[second].db);
      await assertPrivate(observer);
    });
    const loser = await pending;
    assert.equal(winner.reply, 'committed');
    assert.deepEqual(
      loser,
      policy === 'key' ? { reply: 'reused', receipt: winner.receipt } : { reply: 'denied' },
    );
    assert.deepEqual(await effects(observer, key), [
      { worker: first, token: tokens[first], receipt: winner.receipt },
    ]);
    assert.equal((await ctx.B.store.get(key)).token, tokens.B);
  });
}

test('I01-2 / deadline passes after the guarded write and takeover waits for rollback', async (t) => {
  const { A, B, observer } = await fixture(t);
  const token = await claim(A, 1);
  let takeover;
  const outcome = await apply(A.db, 'both', key, 'A', token, async () => {
    assert.equal((await effects(A.db, key)).length, 1);
    await waitUntil(observer.db, 'expires_at');
    takeover = claim(B);
    takeover.catch(() => {});
    await blocked(observer.db, A.db, B.db);
    await assertPrivate(observer.db);
  });
  const next = await takeover;
  assert.deepEqual(outcome, { reply: 'denied' });
  assert.ok(next && next !== token);
  await assertPrivate(observer.db);
  const retried = await apply(B.db, 'both', key, 'B', next);
  assert.equal(retried.reply, 'committed');
  assert.deepEqual(await effects(observer.db, key), [
    { worker: 'B', token: next, receipt: retried.receipt },
  ]);
});
