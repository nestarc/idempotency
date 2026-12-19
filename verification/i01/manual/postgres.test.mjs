import assert from 'node:assert/strict';
import test from 'node:test';
import { amount, changed, setup, open, blocked, queue, original, crash } from './fixture.mjs';
import { observe } from './audit.mjs';
import { verify } from './verify.mjs';

const rerun = 'rerun one two';
const delayed = 'original one one';

// The two losers may drain in either order. Both only see a decided row.
async function vote(ctx, c, first = 'approve', during = async () => {}) {
  const leader = ctx.server.request(c.input(first, 'alice'), { pause: 'authorized' });
  const { pid } = await leader.paused;
  const others = await queue(ctx, pid, c.input('approve', 'bob'), c.input('reject', 'cara'));
  await during();
  leader.release();
  assert.equal((await leader.reply).state, first === 'approve' ? 'approved' : 'rejected');
  for (const f of others) assert.deepEqual(await f.reply, { error: 'INVALID_STATE' });
  return [first, 'approve', 'reject'];
}

function withdraw(ctx, c, operator = 'alice') {
  return ctx.B.db
    .query("DELETE FROM operator_grants WHERE tenant='t1' AND command=$1 AND operator=$2", [
      c.command,
      operator,
    ])
    .then((result) => assert.equal(result.rowCount, 1));
}

async function race(ctx, check, first, value) {
  const command = first + '-' + value;
  const a = await original(
    ctx,
    command,
    value,
    first === 'original' ? 'beforeCheck' : 'beforeApply',
  );
  try {
    const c = await open(ctx, command);
    const votes = await vote(ctx, c);
    const input = c.input('execute');
    const event = value === amount ? delayed : 'original two one';
    let request;
    if (first === 'original') {
      [request] = await queue(ctx, ctx.A.db.processID, input);
    } else {
      request = ctx.server.request(input, { pause: 'beforeCommit' });
      const { pid } = await request.paused;
      a.release();
      await blocked(ctx.db, pid, ctx.A.db.processID);
    }
    await check(c, votes);
    if (first === 'original') a.release();
    else request.release();
    const [automatic, manual] = await Promise.all([a.reply, request.reply]);
    if (first === 'original') {
      assert.equal(automatic.kind, 'inserted');
      if (value === changed) assert.deepEqual(manual, { error: 'CONFLICT' });
      else assert.deepEqual(manual.result, automatic.result);
    } else {
      assert.equal(manual.state, 'executed');
      assert.equal(automatic.kind, value === changed ? 'conflict' : 'recovered');
      if (value === changed) assert.equal(automatic.result, undefined);
      else assert.deepEqual(automatic.result, manual.result);
    }
    assert.deepEqual(await c.call('execute'), manual);
    await check(c, [...votes, ...(first === 'original' ? [event, rerun] : [rerun, event]), rerun]);
  } finally {
    a.release();
  }
}

test(
  'I01-8 · concurrent manual review, delayed originals, SIGKILL and grant loss',
  { timeout: 120000 },
  async (t) => {
    const ctx = await setup(t);
    const traces = [];
    const final = new Map();
    async function check(c, ops) {
      const snapshot = await observe(ctx, c, ops);
      traces.push(snapshot);
      final.set(c.command, snapshot);
    }

    // One ticket cannot be split across alternate UUID spellings or amounts.
    const denied = await open(ctx, 'denied');
    for (const [change, error] of [
      [{ ticket: denied.data.ticket.replaceAll('-', '') }, 'STALE_PLAN'],
      [{ amount: changed }, 'CONFLICT'],
      [{ extra: true }, 'INVALID_INPUT'],
    ])
      assert.deepEqual(
        await ctx.server.request({ op: 'propose', data: { ...denied.data, ...change } }).reply,
        { error },
      );
    assert.deepEqual(await denied.call('approve', 'outsider'), { error: 'FORBIDDEN' });
    assert.deepEqual(await denied.call('execute'), { error: 'APPROVAL_REQUIRED' });
    const rejection = await vote(ctx, denied, 'reject');
    assert.deepEqual(await denied.call('execute'), { error: 'APPROVAL_REQUIRED' });
    await check(denied, [rerun, ...rejection, rerun]);

    // The original already owns a live token when the last recovery read
    // fails. It commits while three human decisions are outstanding.
    const a = await original(ctx, 'during-vote', amount, 'beforeApply');
    try {
      const c = await open(ctx, 'during-vote');
      const votes = await vote(ctx, c, 'approve', async () => {
        a.release();
        assert.equal((await a.reply).kind, 'inserted');
        await check(c, [delayed]);
      });
      assert.deepEqual((await c.call('execute')).result, (await a.reply).result);
      await check(c, [delayed, ...votes, rerun]);
    } finally {
      a.release();
    }
    for (const first of ['original', 'manual'])
      for (const value of [amount, changed]) await race(ctx, check, first, value);
    t.diagnostic(
      'Delayed original during voting and both unique-index wait directions with matching and different content',
    );

    const revoked = await open(ctx, 'revoked');
    const approved = await vote(ctx, revoked);
    assert.equal((await revoked.call('revoke', 'bob')).state, 'revoked');
    assert.deepEqual(await revoked.call('execute'), { error: 'APPROVAL_REQUIRED' });
    await check(revoked, [...approved, 'revoke', rerun]);

    // Terminate one server with tentative approval, binding and event.
    // The other server already has two reviewers waiting for that row.
    const other = await ctx.boot();
    const interrupted = await open(ctx, 'interrupted-vote');
    const firstVote = ctx.server.request(interrupted.input('approve', 'alice'), {
      pause: 'beforeCommit',
    });
    const reviewer = await firstVote.paused;
    const voters = await queue(
      { ...ctx, server: other },
      reviewer.pid,
      interrupted.input('approve', 'bob'),
      interrupted.input('approve', 'cara'),
    );
    await check(interrupted, []);
    await crash(ctx, firstVote, () => withdraw(ctx, interrupted));
    const outcomes = await Promise.all(voters.map((v) => v.reply));
    assert.deepEqual(outcomes.map((x) => x.state ?? x.error).sort(), ['INVALID_STATE', 'approved']);
    const winningOperator = outcomes[0].state === 'approved' ? 'bob' : 'cara';
    const {
      rows: [binding],
    } = await ctx.db.query(
      "SELECT approver_id FROM nestarc_approval_bindings WHERE tenant_id='t1' AND action_id=$1",
      [interrupted.id],
    );
    assert.equal(binding.approver_id, winningOperator);
    assert.equal((await interrupted.call('execute')).state, 'executed');
    // The deleted grant belonged to the rolled-back reviewer.
    await check(interrupted, ['crash', 'approve', 'approve', rerun]);

    // Lose the approval reply. Withdraw while the application is offline.
    const lost = await open(ctx, 'lost-approval');
    const pending = ctx.server.request(lost.input('approve', 'alice'), { pause: 'committed' });
    await pending.paused;
    await check(lost, ['approve']);
    await crash(ctx, pending, () => withdraw(ctx, lost));
    assert.deepEqual(await lost.call('approve', 'bob'), { error: 'INVALID_STATE' });
    assert.deepEqual(await lost.call('execute'), { error: 'FORBIDDEN' });
    const lostOps = ['approve', 'crash', 'withdraw', 'approve', rerun];
    await check(lost, lostOps);
    await ctx.B.db.query(
      "INSERT INTO operator_grants(tenant,command,operator) VALUES ('t1',$1,'alice')",
      [lost.command],
    );
    assert.deepEqual(await lost.call('execute'), { error: 'STALE_PLAN' });
    await check(lost, [...lostOps, 'reissue', rerun]);

    // Kill after the business write, with a delayed independent original
    // waiting on the tentative receipt and a grant deletion also waiting.
    const late = await original(ctx, 'mixed', amount, 'beforeApply');
    try {
      const c = await open(ctx, 'mixed');
      const votes = await vote(ctx, c);
      const request = ctx.server.request(c.input('execute'), { pause: 'written' });
      const { pid } = await request.paused;
      late.release();
      const reviewers = await queue(
        { ...ctx, server: other },
        pid,
        c.input('approve', 'bob'),
        c.input('reject', 'cara'),
      );
      const removal = withdraw(ctx, c);
      await blocked(ctx.db, pid, ctx.A.db.processID, ctx.B.db.processID);
      await check(c, votes);
      await crash(ctx, request);
      await removal;
      for (const r of reviewers) assert.deepEqual(await r.reply, { error: 'INVALID_STATE' });
      assert.equal((await late.reply).kind, 'inserted');
      assert.deepEqual(await c.call('execute'), { error: 'FORBIDDEN' });
      // These two post-crash commits touch disjoint rows and commute.
      await check(c, [...votes, 'crash', delayed, 'withdraw', 'approve', 'reject', rerun]);
    } finally {
      late.release();
    }

    await other.stop();

    // All writes including the executed event have been issued. Kill the
    // child just before COMMIT. A fresh process handles three executions.
    const retry = await open(ctx, 'retry');
    const decision = await vote(ctx, retry);
    const run = retry.input('execute');
    const failed = ctx.server.request(run, { pause: 'beforeCommit' });
    await failed.paused;
    await check(retry, decision);
    await crash(ctx, failed);
    await check(retry, [...decision, 'crash']);
    const winner = ctx.server.request(run, { pause: 'authorized' });
    const { pid } = await winner.paused;
    const followers = await queue(ctx, pid, run, run);
    winner.release();
    const reply = await winner.reply;
    assert.equal(reply.state, 'executed');
    for (const f of followers) assert.deepEqual(await f.reply, reply);
    await check(retry, [...decision, 'crash', rerun, rerun, rerun]);

    const durable = await open(ctx, 'lost-execution');
    const yes = await vote(ctx, durable);
    const executed = ctx.server.request(durable.input('execute'), { pause: 'committed' });
    await executed.paused;
    const visible = await durable.call('review', 'bob');
    assert.equal(visible.state, 'executed');
    await check(durable, [...yes, rerun]);
    await crash(ctx, executed);
    assert.deepEqual(await durable.call('execute'), visible);
    await check(durable, [...yes, rerun, 'crash', rerun]);
    t.diagnostic('Five HTTP process kills and restarts with verified TCP resets');

    const before = await open(ctx, 'withdraw-first');
    const grant = await vote(ctx, before);
    let waiting;
    await ctx.B.db.query('BEGIN');
    try {
      await withdraw(ctx, before);
      [waiting] = await queue(ctx, ctx.B.db.processID, before.input('execute'));
    } catch (e) {
      await ctx.B.db.query('ROLLBACK');
      throw e;
    }
    await ctx.B.db.query('COMMIT');
    assert.deepEqual(await waiting.reply, { error: 'FORBIDDEN' });
    await check(before, [...grant, 'withdraw', rerun]);

    const after = await open(ctx, 'execute-first');
    const accepted = await vote(ctx, after);
    const active = ctx.server.request(after.input('execute'), { pause: 'authorized' });
    const authorized = await active.paused;
    const removal = withdraw(ctx, after);
    await blocked(ctx.db, authorized.pid, ctx.B.db.processID);
    active.release();
    assert.equal((await active.reply).state, 'executed');
    await removal;
    assert.deepEqual(await after.call('execute'), await active.reply);
    await check(after, [...accepted, rerun, 'withdraw', rerun]);

    const worker = await open(ctx, 'worker');
    const allowed = await vote(ctx, worker);
    await withdraw(ctx, worker, 'worker');
    assert.deepEqual(await worker.call('execute'), { error: 'FORBIDDEN' });
    // The dispatcher was denied upstream. No rerun reached the model.
    await check(worker, allowed);
    await ctx.server.stop();

    const totals = {};
    for (const key of ['decisions', 'executions', 'writes'])
      totals[key] = [...final.values()].reduce((n, row) => n + row[key], 0);
    t.diagnostic(final.size + ' tickets, ' + JSON.stringify(totals));
    assert.equal(final.size, 15);
    assert.equal(traces.length, 27);
    assert.deepEqual(totals, { decisions: 15, executions: 8, writes: 10 });
    verify(traces);
    const example = final.get('original-' + amount);
    for (const corruption of [
      { writes: 2 },
      { decisions: 2 },
      { executions: 0 },
      { binding: '(bound one two)' },
    ])
      assert.throws(() => verify([{ ...example, ...corruption }]), /TypeMismatch: in .case_1./);
  },
);
