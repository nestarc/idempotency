import test from 'node:test';
import assert from 'node:assert/strict';
import { laboratory, open, expectState, expectError } from '../renewal/driver.mjs';
import { audit } from '../renewal/audit.mjs';
import { queue, crash } from '../manual/fixture.mjs';
import { checkHistory } from '../frozen/project.mjs';

async function install(db, role) {
  await db.query(`
    CREATE TABLE review_limits (
      review_id uuid PRIMARY KEY REFERENCES manual_reviews(review_id),
      cap integer NOT NULL CHECK (cap>=0), deadline timestamptz NOT NULL
    );
    CREATE TABLE review_holds (
      review_id uuid PRIMARY KEY REFERENCES review_limits,
      reason text NOT NULL CHECK(reason IN ('deadline','limit')),
      decided timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    GRANT SELECT ON review_limits,review_holds TO ${role};
    GRANT INSERT ON review_holds TO ${role};
  `);
}

async function ticket(ctx, command, cap, ms = 60000, short = []) {
  let deadline;
  const c = await open(ctx, command, short, async (data) => {
    const result = await ctx.db.query(
      `
      INSERT INTO review_limits VALUES($1,$2,clock_timestamp()+$3*interval '1 millisecond')
      RETURNING deadline::text`,
      [data.ticket, cap, ms],
    );
    deadline = result.rows[0].deadline;
  });
  const moves = [];
  const key = [c.data.ticket];
  c.elapse = () =>
    ctx.db.query(
      `SELECT pg_sleep(GREATEST(0,extract(epoch FROM deadline-clock_timestamp()))+0.01)
    FROM review_limits WHERE review_id=$1`,
      key,
    );
  c.check = async (expected, ...events) => {
    moves.push(...events);
    const {
      rows: [policy],
    } = await ctx.db.query(
      `
      SELECT l.cap,l.deadline::text,h.reason,h.decided>=l.deadline AS on_time,
        (SELECT count(*)::int FROM review_rounds WHERE review_id=l.review_id AND reason<>'initial') AS used
      FROM review_limits l LEFT JOIN review_holds h USING(review_id)
      WHERE l.review_id=$1`,
      key,
    );
    assert.equal(policy.deadline, deadline);
    assert.equal(policy.cap, cap);
    assert.ok(policy.used <= cap);
    const { epoch, executions, writes } = await audit(ctx, c, []);
    assert.equal(epoch, policy.used + 1);
    assert.equal(writes, executions);
    assert.ok(!policy.reason || !executions);
    if (policy.reason === 'deadline') assert.ok(policy.on_time);
    if (policy.reason === 'limit') assert.equal(policy.used, cap);
    const phase =
      policy.reason === 'deadline'
        ? 'heldDeadline'
        : policy.reason === 'limit'
          ? 'heldLimit'
          : executions
            ? 'done'
            : 'running';
    assert.equal(phase, expected, command);
    ctx.traces.push({
      cap,
      remaining: cap - policy.used,
      deadlineUnchanged: policy.deadline === deadline,
      phase,
      used: policy.used,
      executions,
      moves: [...moves],
    });
  };
  c.invalidate = async (who) => {
    expectState(await c.call('approve', who), 'approved');
    await c.remove(who, true);
  };
  return c;
}
const held = (reason) => ({ state: 'held', reason });

test('I01-10 · shared renewal limits and fixed case deadline', { timeout: 90000 }, async (t) => {
  const ctx = await laboratory(t, { mode: 'limits', install });
  const c = await ticket(ctx, 'contested', 2);
  await c.invalidate('alice');
  const first = c.input('renew', 'bob');
  const winner = ctx.server.request(first, { pause: 'published' });
  const { pid } = await winner.paused;
  const others = await queue(
    { ...ctx, server: ctx.other },
    pid,
    ...Array.from({ length: 6 }, () => c.input('renew', 'cara')),
  );
  winner.release();
  await c.advance(await winner.reply, 'reissued');
  for (const x of others) expectError(await x.reply);
  await c.check('running', 'renew', ...others.map(() => 'idle'));
  await c.invalidate('bob');
  const replacement = c.input('renew', 'cara');
  await crash(ctx, ctx.server.request(replacement, { pause: 'beforeCommit' }));
  await c.check('running', 'idle');
  await crash(ctx, ctx.server.request(replacement, { pause: 'committed' }));
  expectError(await ctx.server.request(replacement).reply);
  c.ref = await ctx.server.request({ op: 'current', data: c.data, operator: 'alice' }).reply;
  assert.equal(c.ref.epoch, 3);
  await c.check('running', 'renew', 'idle');
  await c.invalidate('cara');
  await crash(ctx, ctx.server.request(c.input('renew', 'bob'), { pause: 'held' }));
  await c.check('running', 'idle');
  const responses = await Promise.all(
    Array.from(
      { length: 8 },
      (_, i) =>
        (i % 2 ? ctx.server : ctx.other).request(c.input('renew', i % 2 ? 'alice' : 'bob')).reply,
    ),
  );
  for (const r of responses) assert.deepEqual(r, held('limit'));
  assert.deepEqual(await c.call('execute'), held('limit'));
  await c.check('heldLimit', ...responses.map(() => 'renew'), 'finishCase');

  const last = await ticket(ctx, 'last', 1, 60000, [1]);
  await last.expire();
  await last.advance(await last.call('renew', 'bob'), 'expired');
  expectState(await last.call('approve', 'bob'), 'approved');
  await last.check('running', 'renew');
  const result = expectState(await last.call('execute'), 'executed');
  assert.deepEqual(await last.call('execute'), result);
  await last.check('done', 'finishCase', 'finishCase');

  const zero = await ticket(ctx, 'zero', 0);
  await zero.invalidate('alice');
  assert.deepEqual(await zero.call('renew', 'bob'), held('limit'));
  await zero.check('heldLimit', 'renew');

  for (const op of ['renew', 'execute']) {
    const active = await ticket(ctx, 'late-' + op, 2, 1500);
    expectState(await active.call('approve', 'alice'), 'approved');
    if (op === 'renew') await active.remove('alice');
    const work = ctx.server.request(active.input(op, 'bob'), {
      pause: op === 'renew' ? 'published' : 'written',
    });
    const leader = await work.paused;
    const [waiting] = await queue(
      { ...ctx, server: ctx.other },
      leader.pid,
      active.input('execute'),
    );
    await active.elapse();
    work.release();
    assert.deepEqual(await work.reply, held('deadline'));
    assert.deepEqual(await waiting.reply, held('deadline'));
    await active.check('heldDeadline', 'timeout', 'finishCase');
  }
  const offline = await ticket(ctx, 'offline', 3, 1500);
  await ctx.other.stop();
  await ctx.server.kill();
  await offline.elapse();
  ctx.server = await ctx.boot();
  await offline.check('heldDeadline', 'idle', 'timeout');
  assert.deepEqual(await offline.call('renew', 'bob'), held('deadline'));
  await c.check('heldLimit', 'idle');
  await last.check('done', 'idle');
  await ctx.server.stop();
  assert.equal((await ctx.db.query('SELECT * FROM review_holds')).rowCount, 5);
  t.diagnostic(
    '6 cases, 3 committed renewals, 2 limit holds, 3 deadline holds, 1 completion, 4 SIGKILLs',
  );
  checkHistory('limits', ctx.traces);
});
