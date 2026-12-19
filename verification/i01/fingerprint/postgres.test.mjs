import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { receiptOf, scopedKey } from '../paths/requests.mjs';
import { fixture } from '../postgres/fixture.mjs';
import { prepare, requestKey, send } from './business.mjs';
import { verify } from './verify.mjs';

const original = 100000,
  changed = 1000000;
const names = ['A', 'B', 'C'];
const key = (command, options) => scopedKey(requestKey(command, options));

async function expire(ctx, command, options) {
  const k = key(command, options);
  const { rowCount } = await ctx.observer.db.query(
    `SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))::float8)
       FROM idempotency_records WHERE key=$1`,
    [k],
  );
  assert.equal(rowCount, 1);
  assert.equal(await ctx.observer.store.get(k), null);
}

// A waiter can queue behind a second backend waiting on the same tuple.
// Verify that the entire wait chain reaches the chosen leader.
async function blocked(ctx, command, leader, followers) {
  const deadline = performance.now() + 5000;
  const pids = followers.map((w) => ctx[w].db.processID);
  while (performance.now() < deadline) {
    const { rows } = await ctx.observer.db.query(
      'SELECT pid,pg_blocking_pids(pid) AS blockers FROM unnest($1::int[]) AS pid',
      [pids],
    );
    const chain = new Set([ctx[leader].db.processID]);
    for (let i = 0; i < rows.length; i++) {
      for (const { pid, blockers } of rows) if (blockers.some((b) => chain.has(b))) chain.add(pid);
    }
    if (pids.every((pid) => chain.has(pid))) return;
    await delay(10);
  }
  assert.fail(command + ' did not block all expected backends');
}

// Waiters run with independent live request keys. The leader holds its
// uncommitted receipt until every waiter is blocked at the unique insert.
async function contend(ctx, command, leader, followers, inputs, options = {}, onBlocked) {
  let waiting;
  const start = (w, extra) =>
    send(ctx, w, command, inputs[w], { slot: w, ...options[w], ...extra });
  const first = await start(leader, {
    beforeCheck: async () => {
      waiting = Promise.all(followers.map((w) => start(w)));
      waiting.catch(() => {}); // A rejection can arrive while the leader still holds the lock.
      await blocked(ctx, command, leader, followers);
      const snapshot = await ctx.observer.db.query(
        'SELECT command FROM effects WHERE command=$1 UNION ALL SELECT command FROM receipts WHERE command=$1',
        [command],
      );
      assert.equal(snapshot.rowCount, 0);
      await onBlocked?.();
    },
  });
  return [first, ...(await waiting)];
}

function expect(out, kind, prior) {
  assert.equal(out.kind, kind);
  if (kind === 'inserted') assert.deepEqual(out.result, out.trial.candidate);
  else assert.deepEqual(out.result, prior);
  return out;
}

// Verify complete response bodies, not just normalized IDs. Only handler
// executions become proposals. The caller supplies a permitted serial order.
async function observe(ctx, command, outputs, tenant = 't1') {
  const trials = outputs.flatMap((o) => (o.trial ? [o.trial] : []));
  const { rows: bindings } = await ctx.observer.db.query(
    'SELECT fingerprint,receipt,result FROM receipts WHERE tenant=$1 AND command=$2',
    [tenant, command],
  );
  const { rows: ledger } = await ctx.observer.db.query(
    'SELECT token,receipt FROM effects WHERE tenant=$1 AND command=$2',
    [tenant, command],
  );
  const winners = trials.filter((t) => t.decision === 'inserted');
  assert.equal(winners.length, 1);
  const [winner] = winners;
  const receipt = winner.candidate.chargeId;
  assert.deepEqual(ledger, [{ token: winner.token, receipt }]);
  assert.deepEqual(bindings, [
    { fingerprint: winner.fingerprint, receipt, result: winner.candidate },
  ]);
  for (const t of trials) {
    if (t.result) assert.deepEqual(t.result, winner.candidate);
  }
  return { trials, saved: bindings[0] };
}

// All three requests first see a cache miss. The following two creates
// block on the uncommitted acquisition, then re-read the winner's row.
async function acquireTogether(ctx, cmd, amount) {
  let waiters;
  return send(ctx, 'C', cmd, amount, {
    beforeAcquireCommit: async () => {
      waiters = Promise.all([send(ctx, 'A', cmd, original), send(ctx, 'B', cmd, changed)]);
      waiters.catch(() => {});
      await blocked(ctx, cmd, 'C', ['A', 'B']);
      assert.equal(await ctx.observer.store.get(key(cmd)), null);
    },
    beforeApply: async () => {
      const [a, b] = await waiters;
      expect(a, amount === original ? 'busy' : 'mismatch');
      expect(b, amount === changed ? 'busy' : 'mismatch');
    },
  });
}

async function sameKey(ctx) {
  const cmd = 'same-key';
  const first = expect(
    await send(ctx, 'A', cmd, original, {
      ttl: 2,
      beforeApply: async () => {
        const [b, c] = await Promise.all([
          send(ctx, 'B', cmd, original, { reordered: true }),
          send(ctx, 'C', cmd, changed),
        ]);
        expect(b, 'busy');
        expect(c, 'mismatch');
      },
    }),
    'inserted',
  );
  const cached = await ctx.observer.store.get(key(cmd));
  assert.equal(cached.status, 'COMPLETED');
  expect(await send(ctx, 'B', cmd, original, { reordered: true }), 'replayed', first.result);
  expect(await send(ctx, 'C', cmd, changed), 'mismatch');
  assert.deepEqual(await ctx.observer.store.get(key(cmd)), cached);
  await expire(ctx, cmd);

  // Changed content acquires first. During that attempt, even the original
  // request can see a transient 422 against the processing fingerprint.
  const mismatch = expect(await acquireTogether(ctx, cmd, changed), 'conflict');
  assert.equal(mismatch.cleanup, 'ok');
  assert.equal(await ctx.observer.store.get(key(cmd)), null);
  const retry = expect(
    await send(ctx, 'B', cmd, original, { reordered: true, ttl: 1 }),
    'recovered',
    first.result,
  );
  assert.notEqual(retry.trial.token, first.trial.token);
  assert.equal(retry.trial.fingerprint, first.trial.fingerprint);
  await expire(ctx, cmd);
  const again = expect(await acquireTogether(ctx, cmd, original), 'recovered', first.result);
  assert.equal(
    receiptOf((await ctx.observer.store.get(key(cmd))).responseBody).chargeId,
    first.result.chargeId,
  );
  return observe(ctx, cmd, [first, mismatch, retry, again]);
}

// A second tenant can independently bind the same command to another
// amount. Changing the client key inside that tenant retains the binding.
async function secondTenant(ctx, first) {
  const cmd = 'same-key';
  const tenant = 't2';
  const own = expect(await send(ctx, 'A', cmd, changed, { tenant }), 'inserted');
  assert.notEqual(own.result.chargeId, first.saved.result.chargeId);
  const mismatch = expect(
    await send(ctx, 'B', cmd, original, { tenant, slot: 'retry' }),
    'conflict',
  );
  const retry = expect(
    await send(ctx, 'C', cmd, changed, { tenant, slot: 'retry' }),
    'recovered',
    own.result,
  );
  expect(await send(ctx, 'B', cmd, original), 'replayed', first.saved.result);
  return observe(ctx, cmd, [own, mismatch, retry], tenant);
}

async function races(ctx) {
  const histories = [];
  for (let mask = 0; mask < 8; mask++) {
    const inputs = Object.fromEntries(
      names.map((w, i) => [w, mask & (1 << i) ? changed : original]),
    );
    for (const leader of names) {
      const cmd = 'race-' + mask + '-' + leader;
      const followers = names.filter((w) => w !== leader);
      const [first, ...others] = await contend(ctx, cmd, leader, followers, inputs);
      expect(first, 'inserted');
      assert.equal(first.result.amount, inputs[leader]);
      const attempts = [first, ...others];
      for (const [i, w] of followers.entries()) {
        const cached = await ctx.observer.store.get(key(cmd, { slot: w }));
        if (inputs[w] === inputs[leader]) {
          expect(others[i], 'recovered', first.result);
          assert.deepEqual(receiptOf(cached.responseBody), first.result);
        } else {
          expect(others[i], 'conflict');
          assert.equal(cached, null);
          // The losing key is free to retry the original command.
          const retry = await send(ctx, w, cmd, inputs[leader], { slot: w, reordered: true });
          attempts.push(expect(retry, 'recovered', first.result));
        }
      }
      histories.push(await observe(ctx, cmd, attempts));
    }
  }
  return histories;
}

// A no longer owns the key when it resumes. B installed a live completed
// record, which A's failed handler cleanup must leave untouched.
async function takeover(ctx, amount) {
  const cmd = 'takeover-' + amount;
  let next, cached;
  const old = await send(ctx, 'A', cmd, original, {
    processingTtl: 1,
    beforeApply: async () => {
      await expire(ctx, cmd);
      next = expect(await send(ctx, 'B', cmd, amount), 'inserted');
      cached = await ctx.observer.store.get(key(cmd));
    },
  });
  expect(old, 'refused');
  assert.equal(old.cleanup, 'stale');
  assert.deepEqual(await ctx.observer.store.get(key(cmd)), cached);
  return observe(ctx, cmd, [next, old]);
}

async function deadline(ctx, expiring, amount) {
  const cmd = 'deadline-' + expiring + '-' + amount;
  const [a, b] = await contend(
    ctx,
    cmd,
    'A',
    ['B'],
    { A: original, B: amount },
    { [expiring]: { processingTtl: 2 } },
    () => expire(ctx, cmd, { slot: expiring }),
  );
  const winner = expiring === 'A' ? b : a;
  expect(winner, 'inserted');
  expect(expiring === 'A' ? a : b, 'refused');
  const retry = expect(
    await send(ctx, 'C', cmd, winner.result.amount, { slot: 'C' }),
    'recovered',
    winner.result,
  );
  return observe(ctx, cmd, [a, b, retry]);
}

// Keep the PostgreSQL inputs, change exactly one answer, and require
// AnTT to reject the corresponding equality rather than a CLI failure.
function rejectWrongAnswers(histories) {
  for (const target of ['conflict', 'refused', 'recovered']) {
    const h = histories.find((h) => h.trials.some((t) => t.decision === target));
    const trials = h.trials.slice();
    const i = trials.findIndex((t) => t.decision === target);
    const wrong =
      target === 'recovered'
        ? { decision: 'inserted', result: trials[i].candidate }
        : { decision: 'recovered', result: h.saved.result };
    trials[i] = { ...trials[i], ...wrong };
    assert.throws(() => verify([{ trials, saved: h.saved }]), /TypeMismatch: in `postgres_1`/);
  }
}

test(
  'I01-5 / compare real Nest and PostgreSQL decisions with AnTT',
  { timeout: 120000 },
  async (t) => {
    const ctx = await fixture(t, { thirdWorker: true });
    await prepare(ctx);
    const histories = [await sameKey(ctx)];
    t.diagnostic(
      'Three workers competed for the same request key after each of two real response expirations',
    );
    histories.push(await secondTenant(ctx, histories[0]));
    histories.push(...(await races(ctx)));
    t.diagnostic('24 three-worker races, 48 blocked followers confirmed by PostgreSQL');
    for (const amount of [original, changed]) {
      histories.push(await takeover(ctx, amount));
      for (const worker of ['A', 'B']) histories.push(await deadline(ctx, worker, amount));
    }
    t.diagnostic('Two stale-worker takeovers and four deadline races passed');
    assert.equal(histories.length, 32);
    const counts = { inserted: 0, recovered: 0, conflict: 0, refused: 0 };
    for (const { trials } of histories) for (const t of trials) counts[t.decision]++;
    assert.deepEqual(counts, { inserted: 32, recovered: 55, conflict: 26, refused: 6 });
    t.diagnostic(JSON.stringify(counts));
    verify(histories);
    rejectWrongAnswers(histories);
    t.diagnostic('AnTT rejected replay on conflict, replay after expiry and a second insertion');
  },
);
