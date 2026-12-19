import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../postgres/fixture.mjs';
import { prepare, send, fingerprintOf } from '../fingerprint/business.mjs';
import { start } from './clients.mjs';
import { verify } from './verify.mjs';

const tenant = 't1';
const amount = 100000;
const lost = (reply) => assert.rejects(reply, { code: 'ECONNRESET' });

async function until(check, label) {
  const end = performance.now() + 5000;
  do {
    if (await check()) return;
    await delay(10);
  } while (performance.now() < end);
  assert.fail('Timed out waiting for ' + label);
}

async function enroll(ctx, command, cap, seconds = 90) {
  const db = ctx.observer.db;
  const fingerprint = fingerprintOf({ tenant, command, amount, currency: 'KRW' });
  const {
    rows: [initial],
  } = await db.query(
    `WITH origin AS MATERIALIZED (SELECT clock_timestamp() AS t)
       INSERT INTO recovery_cases(tenant,command,fingerprint,cap,remaining,opened,deadline)
       SELECT $1,$2,$3,$4,$4,t,t+make_interval(secs=>$5) FROM origin
       RETURNING opened::text,deadline::text`,
    [tenant, command, fingerprint, cap, seconds],
  );
  await db.query("INSERT INTO read_grants VALUES($1,$2,'alice'),($1,$2,'bob')", [tenant, command]);
  const c = { ctx, db, command, cap, initial, fingerprint, interrupts: [] };
  ctx.cases.push(c);
  return c;
}

async function publish(c, actual = amount, options = {}) {
  const first = await send(c.ctx, 'A', c.command, actual, options);
  assert.equal(first.kind, 'inserted');
  assert.equal(first.trial.fingerprint === c.fingerprint, actual === amount);
  c.first = first;
  c.binding = (
    await c.db.query(
      'SELECT xmin::text AS version,* FROM receipts WHERE tenant=$1 AND command=$2',
      [tenant, c.command],
    )
  ).rows[0];
}

function input(c, requestId, reader = 'alice') {
  return { tenant, command: c.command, reader, fingerprint: c.fingerprint, requestId };
}

async function state(c, phase, remaining) {
  const {
    rows: [row],
  } = await c.db.query(
    `SELECT cap,remaining,fingerprint,opened::text,deadline::text,phase,answer,
        (SELECT jsonb_agg(jsonb_build_object('kind','manual','reason',reason,'id',review_id))
         FROM manual_reviews WHERE tenant=$1 AND command=$2) AS tickets,
        (SELECT array_agg(ordinal ORDER BY ordinal) FROM reservations
         WHERE tenant=$1 AND command=$2) AS charges,
        (SELECT count(*)::int FROM decisions WHERE tenant=$1 AND command=$2) AS steps
       FROM recovery_cases WHERE tenant=$1 AND command=$2`,
    [tenant, c.command],
  );
  assert.deepEqual(
    [row.opened, row.deadline, row.cap, row.fingerprint],
    [c.initial.opened, c.initial.deadline, c.cap, c.fingerprint],
  );
  assert.equal(row.phase, phase, c.command);
  assert.equal(row.remaining, remaining, c.command);
  assert.deepEqual(
    row.charges ?? [],
    Array.from({ length: c.cap - remaining }, (_, i) => i + 1),
  );
  if (phase === 'manual') {
    assert.equal(row.answer.kind, 'manual');
    assert.deepEqual(row.tickets, [row.answer]);
  } else {
    assert.equal(row.tickets, null);
    if (phase === 'solved')
      assert.deepEqual(
        row.answer,
        c.first.trial.fingerprint === c.fingerprint
          ? { kind: 'found', result: c.first.result }
          : { kind: 'conflict' },
      );
    else assert.equal(row.answer, null);
  }
  return row;
}

// Interruptions leave no SQL entry of their own. Sample the committed
// state immediately before SIGKILL or after a confirmed lost HTTP reply.
function interrupted(c, row) {
  c.interrupts.push({
    after: row.steps,
    operation: 'interrupt',
    phase: row.phase,
    remaining: row.remaining,
  });
}

async function kill(c, server, op, phase, remaining) {
  const { pid } = await op.paused;
  interrupted(c, await state(c, phase, remaining));
  await server.kill();
  await lost(op.reply);
  await until(
    async () => !(await c.db.query('SELECT 1 FROM pg_stat_activity WHERE pid=$1', [pid])).rowCount,
    'killed backend disconnect',
  );
}

// Each client uses its own TCP socket and PostgreSQL backend. Inspect
// pg_locks while the first server holds the recovery lock across commits.
async function queue(c, servers, count) {
  const calls = Array.from({ length: count }, (_, i) =>
    servers[i % servers.length].request(input(c, 'client-' + i, i % 2 ? 'alice' : 'bob'), {
      pause: 'connected',
    }),
  );
  const connections = await Promise.all(calls.map((call) => call.paused));
  const pids = connections.map((x) => x.pid);
  assert.equal(new Set(pids).size, count);
  for (const op of calls) op.release();
  await until(async () => {
    const result = await c.db.query(
      "SELECT DISTINCT pid FROM pg_locks WHERE pid=ANY($1::int[]) AND locktype='advisory' AND NOT granted",
      [pids],
    );
    return result.rowCount === count;
  }, 'all clients to contend on the same key');
  return calls;
}

async function expire(c) {
  await c.db.query(
    `SELECT pg_sleep(GREATEST(0,extract(epoch FROM deadline-clock_timestamp()))::float8)
       FROM recovery_cases WHERE tenant=$1 AND command=$2`,
    [tenant, c.command],
  );
}

async function audit(c) {
  const params = [tenant, c.command];
  const { rows } = await c.db.query(
    `SELECT operation,phase,remaining,deadline::text,decided>=deadline AS expired,evidence,conclusive
       FROM decisions WHERE tenant=$1 AND command=$2 ORDER BY seq`,
    params,
  );
  const events = [];
  for (let i = 0; i < rows.length; i++) {
    const e = rows[i];
    assert.equal(e.deadline, c.initial.deadline);
    assert.equal(e.conclusive, ['found', 'conflict'].includes(e.evidence));
    events.push(e, ...c.interrupts.filter((x) => x.after === i + 1));
  }
  assert.equal(events.length, rows.length + c.interrupts.length);
  const { rowCount: count, rows: charges } = await c.db.query(
    'SELECT * FROM reservations WHERE tenant=$1 AND command=$2',
    params,
  );
  const probes = c.ctx.probes.filter((p) => p.command === c.command).map((p) => p.requestId);
  assert.equal(
    new Set(probes).size,
    probes.length,
    'Repeated receipt lookup for the same reservation',
  );
  for (const id of probes)
    assert.ok(
      charges.some((r) => r.request_id === id),
      'Uncharged probe',
    );
  assert.equal(probes.length, count - (['retry', 'too-late'].includes(c.command) ? 1 : 0));
  const last = events.at(-1);
  assert.equal(count + last.remaining, c.cap);
  const final = await state(c, last.phase, last.remaining);
  const { rows: effects } = await c.db.query(
    'SELECT receipt,token FROM effects WHERE tenant=$1 AND command=$2',
    params,
  );
  assert.deepEqual(effects, [{ receipt: c.first.result.chargeId, token: c.first.trial.token }]);
  const saved = await c.db.query(
    'SELECT xmin::text AS version,* FROM receipts WHERE tenant=$1 AND command=$2',
    params,
  );
  assert.deepEqual(saved.rows, [c.binding]);
  return { events, cap: c.cap, count, tickets: final.tickets?.length ?? 0 };
}

test(
  'I01-7 / persistent recovery budget across competing HTTP clients, lost replies and SIGKILL',
  { timeout: 150000 },
  async (t) => {
    const ctx = await fixture(t);
    ctx.cases = [];
    const db = ctx.observer.db;
    await prepare(ctx);
    await db.query(readFileSync(new URL('schema.sql', import.meta.url), 'utf8'));
    const schema = (await db.query('SELECT current_schema() AS name')).rows[0].name;
    ctx.probes = [];
    const boot = (periodic = false) => start(t, schema, ctx.probes, periodic);
    let a = await boot();
    const b = await boot();
    assert.notEqual(a.pid, b.pid);

    // Two processes, one cap. An actual table lock forces all three allowed
    // lookups to time out while the committed business receipt remains intact.
    const crowd = await enroll(ctx, 'crowd', 3);
    await publish(crowd);
    await ctx.B.db.query('BEGIN');
    try {
      await ctx.B.db.query('LOCK TABLE receipts IN ACCESS EXCLUSIVE MODE');
      const head = a.request(input(crowd, 'head'), { pause: 'reserved' });
      await head.paused;
      const followers = await queue(crowd, [a, b], 8);
      await state(crowd, 'checking', 2);
      head.release();
      const replies = await Promise.all([head, ...followers].map((c) => c.reply));
      const { answer } = await state(crowd, 'manual', 0);
      assert.equal(answer.reason, 'limit');
      assert.equal(replies.filter((r) => r.kind === 'pending').length, 2);
      assert.equal(replies.filter((r) => r.id === answer.id).length, 7);
    } finally {
      await ctx.B.db.query('ROLLBACK');
    }
    const ticket = (await state(crowd, 'manual', 0)).answer;
    assert.deepEqual(await b.request(input(crowd, 'after-unlock')).reply, ticket);
    t.diagnostic('Nine clients on two servers shared three reservations and one manual review');

    // The first missing observation commits, but its HTTP reply is lost.
    // Killing the next writer before COMMIT rolls back that reservation.
    const retry = await enroll(ctx, 'retry', 3);
    const id = input(retry, 'first');
    await lost(a.request(id, { drop: true }).reply);
    interrupted(retry, await state(retry, 'ready', 2));
    await kill(
      retry,
      a,
      a.request(input(retry, 'second'), { pause: 'beforeReserveCommit' }),
      'ready',
      2,
    );
    a = await boot();
    assert.deepEqual(await a.request(id).reply, { kind: 'pending' });
    await state(retry, 'ready', 2);
    await kill(retry, a, a.request(input(retry, 'second'), { pause: 'reserved' }), 'checking', 1);
    a = await boot();
    await state(retry, 'ready', 1);
    assert.deepEqual(await a.request(input(retry, 'second')).reply, { kind: 'pending' });
    await state(retry, 'ready', 1);
    await publish(retry);
    const last = a.request(input(retry, 'third'), { pause: 'settled' });
    await kill(retry, a, last, 'solved', 0);
    a = await boot();
    const found = { kind: 'found', result: retry.first.result };
    assert.deepEqual(await a.request(input(retry, 'third')).reply, found);
    assert.deepEqual(await b.request(input(retry, 'another', 'bob')).reply, found);
    await db.query("DELETE FROM read_grants WHERE command='retry' AND reader='alice'");
    assert.deepEqual(await a.request(id).reply, { kind: 'forbidden' });
    assert.deepEqual(
      await b.request({ ...input(retry, 'bad', 'bob'), fingerprint: 'different' }).reply,
      { kind: 'wrong-request' },
    );
    await state(retry, 'solved', 0);
    t.diagnostic('A retry ID survived a lost reply. The last successful result survived SIGKILL');

    // A server dies while other clients are already queued on a second
    // process. A charged but unfinished last attempt is never refunded.
    const orphan = await enroll(ctx, 'orphan', 1);
    await publish(orphan);
    const victim = a.request(input(orphan, 'lost'), { pause: 'inspected' });
    await victim.paused;
    const waiting = await queue(orphan, [b], 6);
    await kill(orphan, a, victim, 'checking', 0);
    const results = await Promise.all(waiting.map((op) => op.reply));
    const manual = (await state(orphan, 'manual', 0)).answer;
    assert.equal(manual.reason, 'limit');
    for (const r of results) assert.deepEqual(r, manual);
    a = await boot();
    assert.deepEqual(await a.request(input(orphan, 'replay')).reply, manual);

    // Both the ticket and the manual state roll back. Startup alone repairs
    // the orphan before listening for a new request.
    const review = await enroll(ctx, 'review', 1);
    const provisional = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writer = publish(review, amount, {
      beforeCheck: async () => {
        provisional.resolve(true);
        await release.promise;
      },
    });
    let durable;
    try {
      assert.ok(await Promise.race([provisional.promise, writer.then(() => false)]));
      await kill(
        review,
        a,
        a.request(input(review, 'first'), { pause: 'beforeManualCommit' }),
        'checking',
        0,
      );
      await state(review, 'checking', 0);
      a = await boot();
      durable = (await state(review, 'manual', 0)).answer;
      assert.equal((await db.query("SELECT 1 FROM effects WHERE command='review'")).rowCount, 0);
    } finally {
      release.resolve();
      await writer;
    }
    await lost(a.request(input(review, 'lost'), { drop: true }).reply);
    interrupted(review, await state(review, 'manual', 0));
    assert.deepEqual(await b.request(input(review, 'again')).reply, durable);
    t.diagnostic(
      'Orphaned final slots closed once on takeover or startup, even after a late receipt',
    );

    // A positive probe that returns too late cannot settle. The waiting
    // client observes the same durable review after the winner loses its reply.
    const late = await enroll(ctx, 'late', 4, 2);
    await publish(late);
    const paused = a.request(input(late, 'held'), { pause: 'inspected', drop: true });
    await paused.paused;
    const [queued] = await queue(late, [b], 1);
    await expire(late);
    paused.release();
    await lost(paused.reply);
    const reply = await queued.reply;
    const delayed = await state(late, 'manual', 3);
    interrupted(late, delayed);
    assert.equal(delayed.answer.reason, 'deadline');
    assert.deepEqual(reply, delayed.answer);

    // A reservation is never refunded, even if the deadline prevents
    // starting the read. No receipt query may occur after this pause.
    const missed = await enroll(ctx, 'too-late', 2, 1);
    await publish(missed);
    const overdueRead = b.request(input(missed, 'first'), { pause: 'reserved' });
    await overdueRead.paused;
    await expire(missed);
    overdueRead.release();
    const rejected = await overdueRead.reply;
    assert.deepEqual(rejected, (await state(missed, 'manual', 1)).answer);
    assert.equal(rejected.reason, 'deadline');

    // Revocation while a result is in flight prevents publishing it.
    // A peer using the same request ID cannot spend another slot.
    const revoked = await enroll(ctx, 'revoked', 2);
    await publish(revoked);
    const held = a.request(input(revoked, 'same'), { pause: 'inspected' });
    await held.paused;
    const duplicate = b.request(input(revoked, 'same', 'bob'));
    await db.query("DELETE FROM read_grants WHERE command='revoked' AND reader='alice'");
    held.release();
    assert.deepEqual(await held.reply, { kind: 'forbidden' });
    assert.deepEqual(await duplicate.reply, { kind: 'pending' });
    await state(revoked, 'ready', 1);
    assert.deepEqual(await b.request(input(revoked, 'distinct', 'bob')).reply, {
      kind: 'found',
      result: revoked.first.result,
    });
    await state(revoked, 'solved', 0);

    const different = await enroll(ctx, 'different', 2);
    await publish(different, amount * 10);
    await lost(a.request(input(different, 'first'), { drop: true }).reply);
    interrupted(different, await state(different, 'solved', 1));

    // Both HTTP servers are down at expiry.
    await b.stop();
    const downtime = await enroll(ctx, 'downtime', 4, 2);
    assert.deepEqual(await a.request(input(downtime, 'missing')).reply, { kind: 'pending' });
    interrupted(downtime, await state(downtime, 'ready', 3));
    await a.kill();
    await expire(downtime);
    a = await boot(true);
    const overdue = await state(downtime, 'manual', 3);
    assert.equal(overdue.answer.reason, 'deadline');
    await publish(downtime);
    assert.deepEqual(await a.request(input(downtime, 'new')).reply, overdue.answer);
    t.diagnostic(
      'A delayed result and restart after the deadline both preserved three unspent slots',
    );

    assert.deepEqual(await a.request(input(different, 'after-restart')).reply, {
      kind: 'conflict',
    });
    await state(different, 'solved', 1);

    const idle = await enroll(ctx, 'idle', 2, 1);
    assert.deepEqual(await a.request(input(idle, 'missing')).reply, { kind: 'pending' });
    await until(
      async () =>
        (await db.query("SELECT 1 FROM manual_reviews WHERE command='idle'")).rowCount === 1,
      'periodic sweep without a caller',
    );
    const idleState = await state(idle, 'manual', 1);
    assert.equal(idleState.answer.reason, 'deadline');
    await publish(idle);
    await a.stop();
    const histories = [];
    for (const c of ctx.cases) histories.push(await audit(c));
    const charges = histories.reduce((sum, c) => sum + c.count, 0);
    const tickets = (await db.query('SELECT * FROM manual_reviews')).rowCount;
    assert.deepEqual([charges, ctx.probes.length, tickets], [15, 13, 7]);
    t.diagnostic(
      charges +
        ' charges, ' +
        ctx.probes.length +
        ' actual probes, ' +
        tickets +
        ' distinct manual reviews',
    );
    verify(histories);
    // Corrupt one state or one independently observed total at a time.
    const [one] = histories;
    const changed = structuredClone(one);
    changed.events.find((e) => e.phase === 'checking').remaining++;
    for (const wrong of [changed, { ...one, count: one.count + 1 }, { ...one, tickets: 2 }]) {
      assert.throws(() => verify([wrong]), /TypeMismatch: in `case_1`/);
    }
  },
);
