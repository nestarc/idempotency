import assert from 'node:assert/strict';
import test from 'node:test';
import { amount, changed, blocked, queue, original, crash } from '../manual/fixture.mjs';
import { laboratory, open, expectState, expectError } from './driver.mjs';
import { verify } from './verify.mjs';

async function approve(c, who = 'alice') {
  expectState(await c.call('approve', who), 'approved');
}

async function finish(c) {
  const answer = expectState(await c.call('execute'), 'executed');
  assert.deepEqual(await c.call('execute'), answer);
  expectError(await c.call('renew', 'cara'), 'INVALID_STATE');
  await c.observe('done');
  return answer.result;
}

// Count only well-formed requests for retired rounds, never malformed
// IDs, payload changes or current-round authorization errors.
function checkRetired(ctx, epoch, requests, replies) {
  for (const [i, input] of requests.entries()) {
    if (input.epoch >= epoch) continue;
    expectError(replies[i]);
    ctx.stale[input.op]++;
  }
}

async function delayed(ctx, c, refs) {
  assert.ok(refs.every((r) => r.epoch < c.ref.epoch));
  const inputs = refs.flatMap((ref) => [
    c.input('approve', 'cara', ref),
    c.input('execute', undefined, ref),
    c.input('renew', 'bob', ref),
  ]);
  const replies = await Promise.all(inputs.map((input) => ctx.other.request(input).reply));
  checkRetired(ctx, c.ref.epoch, inputs, replies);
  c.record(...inputs);
}

// Hold a known first caller on one server until PostgreSQL reports every
// other request on the second server blocked behind its transaction.
async function lead(ctx, c, input, pause, followers) {
  const first = ctx.server.request(input, { pause });
  const { pid } = await first.paused;
  const others = await queue({ ...ctx, server: ctx.other }, pid, ...followers);
  first.release();
  const results = await Promise.all([first, ...others].map((x) => x.reply));
  checkRetired(ctx, results[0].epoch ?? c.ref.epoch, followers, results.slice(1));
  c.record(input, ...followers);
  return results;
}

async function competingOperators(ctx) {
  const c = await open(ctx, 'competing');
  const old = c.ref;
  await approve(c);
  expectError(await c.call('renew', 'bob'), 'INVALID_STATE');
  await c.remove('alice', true);
  expectError(await c.call('execute'));
  await c.observe('invalid');

  const [next, ...stale] = await lead(ctx, c, c.input('renew', 'bob'), 'published', [
    c.input('renew', 'cara'),
    c.input('renew', 'alice'),
    c.input('approve', 'cara'),
    c.input('execute'),
  ]);
  await c.advance(next, 'reissued');
  for (const r of stale) expectError(r);
  expectError(await c.call('execute'), 'APPROVAL_REQUIRED');
  const pending = await c.observe('pending');
  // A fresh reviewer must have seen this exact round, action and payload.
  const valid = c.input('approve', 'bob');
  for (const change of [
    { id: old.id },
    { epoch: old.epoch },
    { epoch: String(c.ref.epoch) },
    { data: { ...c.data, amount: changed } },
  ])
    expectError(await ctx.server.request({ ...valid, ...change }).reply);
  const [yes, second, prior, late] = await lead(ctx, c, valid, 'authorized', [
    c.input('approve', 'cara'),
    c.input('approve', 'alice', old),
    c.input('execute', undefined, old),
  ]);
  expectState(yes, 'approved');
  expectError(second, 'INVALID_STATE');
  expectError(prior);
  expectError(late);
  const approved = await c.observe('approved');
  const [result, replay, expired, replace] = await lead(ctx, c, c.input('execute'), 'written', [
    c.input('execute'),
    c.input('execute', undefined, old),
    c.input('renew', 'cara'),
  ]);
  expectState(result, 'executed');
  assert.deepEqual(replay, result);
  expectError(expired);
  expectError(replace, 'INVALID_STATE');
  await delayed(ctx, c, [old]);
  const done = await c.observe('done');
  return { pending, approved, done };
}

async function expiry(ctx, op) {
  const c = await open(ctx, 'expire-' + op, [1]);
  const old = c.ref;
  if (op === 'execute') await approve(c);
  // Pause with an uncommitted approval binding or an actual effect.
  const request = c.input(op, 'alice');
  const active = ctx.server.request(request, {
    pause: op === 'execute' ? 'written' : 'authorized',
  });
  const { pid } = await active.paused;
  const replacement = c.input('renew', 'bob');
  const [waiter] = await queue({ ...ctx, server: ctx.other }, pid, replacement);
  await c.observe(op === 'execute' ? 'approved' : 'pending');
  await c.expire();
  await c.observe('invalid');
  active.release();
  expectError(await active.reply, 'EXPIRED');
  c.record(request, replacement);
  await c.advance(await waiter.reply, 'expired');
  await delayed(ctx, c, [old]);
  await c.observe('pending');
  await approve(c, 'bob');
  await finish(c);
}

async function repeated(ctx) {
  const c = await open(ctx, 'repeated', [1, 3]);
  const retired = [];
  for (const [who, next] of [
    ['alice', 'bob'],
    ['bob', 'cara'],
    ['cara', 'alice'],
  ]) {
    await approve(c, who);
    const lost = who === 'bob';
    if (lost) await c.remove(who, true);
    else await c.expire();
    expectError(await c.call('execute'), lost ? 'STALE_PLAN' : 'EXPIRED');
    await c.observe('invalid');
    retired.push(c.ref);
    await c.advance(await c.call('renew', next), lost ? 'reissued' : 'expired');
    await delayed(ctx, c, retired);
    await c.observe('pending');
  }
  await approve(c, 'alice');
  await delayed(ctx, c, retired);
  await c.observe('approved');
  await finish(c);
  await delayed(ctx, c, retired);
  await c.observe('done');
}

async function crashes(ctx) {
  const c = await open(ctx, 'lost-renewal');
  const old = c.ref;
  await approve(c);
  await c.remove('alice');
  const request = c.input('renew', 'bob');
  for (const pause of ['beforeCommit', 'committed']) {
    const pending = ctx.server.request(request, { pause });
    await crash(ctx, pending);
    if (pause === 'committed') c.record(request);
    c.ops.push(['crash']);
    const ref = await ctx.server.request({ op: 'current', data: c.data, operator: 'bob' }).reply;
    if (pause === 'beforeCommit') {
      assert.deepEqual(ref, old);
      await c.observe('invalid');
    } else {
      assert.equal(ref.epoch, 2);
      assert.notEqual(ref.id, old.id);
      c.ref = ref;
      await delayed(ctx, c, [old]);
      await c.observe('pending');
    }
  }
  await approve(c, 'bob');
  const run = c.input('execute');
  const lost = ctx.server.request(run, { pause: 'committed' });
  await crash(ctx, lost);
  c.record(run);
  c.ops.push(['crash']);
  await delayed(ctx, c, [old]);
  const read = await ctx.other.request(c.input('review', 'bob')).reply;
  expectState(read, 'executed');
  assert.deepEqual(await finish(c), read.result);
}
async function withdrawal(ctx) {
  const c = await open(ctx, 'withdraw-first');
  const old = c.ref;
  await approve(c);
  const db = ctx.B.db;
  await db.query('BEGIN');
  const exec = c.input('execute');
  const renew = c.input('renew', 'bob');
  let a, b;
  try {
    await c.remove('alice');
    [a] = await queue(ctx, db.processID, exec);
    [b] = await queue({ ...ctx, server: ctx.other }, db.processID, renew);
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  }
  await db.query('COMMIT');
  expectError(await a.reply, 'FORBIDDEN');
  c.record(exec, renew);
  await c.advance(await b.reply, 'withdrawn');
  await delayed(ctx, c, [old]);
  await c.observe('pending');
  await approve(c, 'bob');
  await finish(c);
}

async function executionWins(ctx) {
  const c = await open(ctx, 'execute-first');
  await approve(c);
  const input = c.input('execute');
  const exec = ctx.server.request(input, { pause: 'authorized' });
  const { pid } = await exec.paused;
  const deletion = ctx.B.db.query(
    "DELETE FROM operator_grants WHERE tenant='t1' AND command=$1 AND operator='alice'",
    [c.command],
  );
  await blocked(ctx.db, pid, ctx.B.db.processID);
  const renew = c.input('renew', 'bob');
  const [replacement] = await queue({ ...ctx, server: ctx.other }, pid, renew);
  exec.release();
  const result = expectState(await exec.reply, 'executed');
  assert.equal((await deletion).rowCount, 1);
  expectError(await replacement.reply, 'INVALID_STATE');
  c.record(input);
  c.ops.push(['invalidate', 1]);
  c.record(renew);
  assert.deepEqual(await finish(c), result.result);
}

async function lateOriginal(ctx, first, value) {
  const command = 'original-' + first + '-' + value;
  const originalRequest = await original(ctx, command, value, 'beforeApply');
  try {
    const c = await open(ctx, command);
    const old = c.ref;
    await approve(c);
    await c.remove('alice');
    await c.observe('invalid');
    if (first) {
      originalRequest.release();
      assert.equal((await originalRequest.reply).kind, 'inserted');
      c.ops.push(['original', value === amount ? 1 : 2]);
      await c.observe('invalid');
    }
    await c.advance(await c.call('renew', 'bob'), 'withdrawn');
    await delayed(ctx, c, [old]);
    await approve(c, 'bob');
    if (first && value === changed) {
      expectError(await c.call('execute'), 'CONFLICT');
      expectError(await c.call('execute'), 'CONFLICT');
      await c.observe('approved');
    } else if (first) {
      assert.deepEqual(await finish(c), (await originalRequest.reply).result);
    } else {
      const input = c.input('execute');
      const running = ctx.server.request(input, { pause: 'written' });
      const { pid } = await running.paused;
      originalRequest.release();
      await blocked(ctx.db, pid, ctx.A.db.processID);
      running.release();
      const manual = expectState(await running.reply, 'executed');
      const prior = await originalRequest.reply;
      assert.equal(prior.kind, 'recovered');
      assert.deepEqual(manual.result, prior.result);
      c.record(input);
      c.ops.push(['original', 1]);
      await c.observe('done');
    }
  } finally {
    originalRequest.release();
  }
}

async function unavailable(ctx) {
  const c = await open(ctx, 'no-authority');
  await approve(c);
  await c.remove('alice');
  await ctx.db.query(
    "DELETE FROM operator_grants WHERE command=$1 AND operator IN ('bob','cara')",
    [c.command],
  );
  // These failures never enter the authorized model.
  for (const who of ['bob', 'cara', 'alice', 'worker'])
    expectError(await ctx.server.request(c.input('renew', who)).reply, 'FORBIDDEN');
  expectError(await c.call('execute'), 'FORBIDDEN');
  await c.observe('invalid');
}

test(
  'I01-9 · reapproval after withdrawal and expiry with delayed prior requests',
  { timeout: 120000 },
  async (t) => {
    const ctx = await laboratory(t);
    const example = await competingOperators(ctx);
    await expiry(ctx, 'approve');
    await expiry(ctx, 'execute');
    await repeated(ctx);
    t.diagnostic(
      'One publication per round, concurrent reviewers, expiry during writes and four successive rounds',
    );
    await crashes(ctx);
    await withdrawal(ctx);
    await executionWins(ctx);
    t.diagnostic('Three SIGKILL restarts and both withdrawal / execution lock orders');
    await lateOriginal(ctx, true, amount);
    await lateOriginal(ctx, false, amount);
    await lateOriginal(ctx, true, changed);
    await unavailable(ctx);
    await Promise.all([ctx.server.stop(), ctx.other.stop()]);

    const results = [...ctx.results.values()];
    const sum = (key) => results.reduce((n, r) => n + r[key], 0);
    const totals = {
      tickets: results.length,
      rounds: sum('epoch'),
      writes: sum('writes'),
      executions: sum('executions'),
      snapshots: ctx.traces.length,
    };
    t.diagnostic(JSON.stringify({ ...totals, stale: ctx.stale }));
    assert.deepEqual(totals, { tickets: 11, rounds: 22, writes: 10, executions: 9, snapshots: 36 });
    assert.deepEqual(ctx.stale, { approve: 23, execute: 24, renew: 23 });
    for (const [command, row] of ctx.results) {
      if (command === 'no-authority') assert.deepEqual([row.writes, row.executions], [0, 0]);
      else if (command === 'original-true-' + changed)
        assert.deepEqual([row.writes, row.executions], [1, 0]);
      else assert.deepEqual([row.stage, row.writes, row.executions], ['done', 1, 1], command);
    }
    verify(ctx.traces);
    // Fabricate acceptance of an old approval, execution by a delayed
    // request, two successors or a duplicate business write.
    for (const wrong of [
      { ...example.pending, stage: 'approved' },
      { ...example.approved, stage: 'done', writes: 1, executions: 1, binding: '(bound one two)' },
      { ...example.pending, epoch: 3 },
      { ...example.done, writes: 2 },
      { ...example.done, executions: 2 },
    ])
      assert.throws(() => verify([wrong]), /TypeMismatch: in .case_1./);
  },
);
