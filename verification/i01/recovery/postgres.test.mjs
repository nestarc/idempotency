import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../postgres/fixture.mjs';
import { scopedKey } from '../paths/requests.mjs';
import { fingerprintOf, prepare, requestKey, send } from '../fingerprint/business.mjs';
import { inspect, recover } from './recover.mjs';
import { verify } from './verify.mjs';

const actor = { tenant: 't1', id: 'owner' };
const original = 100000,
  changed = 1000000;
const maxReads = 3;
const key = (cmd) => scopedKey(requestKey(cmd));

async function grant(ctx, cmd, who = actor) {
  await ctx.observer.db.query('INSERT INTO read_grants VALUES($1,$2,$3)', [
    who.tenant,
    cmd,
    who.id,
  ]);
}

async function record(ctx, cmd, tenant = 't1') {
  const { rows } = await ctx.observer.db.query(
    'SELECT fingerprint,receipt,result,xmin::text AS version FROM receipts WHERE tenant=$1 AND command=$2',
    [tenant, cmd],
  );
  return rows[0];
}

async function assertLedger(ctx, cmd, first, tenant = 't1') {
  const { rows } = await ctx.observer.db.query(
    'SELECT token,receipt FROM effects WHERE tenant=$1 AND command=$2',
    [tenant, cmd],
  );
  const row = await record(ctx, cmd, tenant);
  if (!first) {
    assert.deepEqual(rows, []);
    assert.equal(row, undefined);
    return;
  }
  assert.equal(first.kind, 'inserted');
  assert.deepEqual(rows, [{ token: first.trial.token, receipt: first.result.chargeId }]);
  assert.equal(row.fingerprint, first.trial.fingerprint);
  assert.equal(row.receipt, first.result.chargeId);
  assert.deepEqual(row.result, first.result);
}

// At each controlled step a fourth session checks the grant and the
// actual binding independently. No writer advances until observation ends.
async function lookup(ctx, cmd, amount, expected, { who = actor, budget = maxReads, after } = {}) {
  const probes = [];
  const read = async (identity, command, fp) => {
    assert.deepEqual(identity, who);
    assert.equal(command, cmd);
    assert.ok(probes.length < budget, 'Read budget exceeded');
    const event = await inspect(ctx.C.db, identity, command, fp);
    if (event.kind === 'unavailable') {
      // Verify that this observation occurred while the writer actually
      // held the table lock. Other database errors must surface.
      const locks = await ctx.observer.db.query(
        "SELECT 1 FROM pg_locks WHERE pid=$1 AND relation='receipts'::regclass AND mode='AccessExclusiveLock' AND granted",
        [ctx.B.db.processID],
      );
      assert.equal(locks.rowCount, 1);
      probes.push('unavailable');
    } else {
      const { rowCount } = await ctx.observer.db.query(
        'SELECT 1 FROM read_grants WHERE tenant=$1 AND command=$2 AND reader=$3',
        [who.tenant, cmd, who.id],
      );
      const binding = await record(ctx, cmd, who.tenant);
      probes.push(!rowCount ? 'revoked' : (binding ?? 'missing'));
    }
    await after?.(probes.length, event.kind);
    return event;
  };
  const answer = await recover(read, who, cmd, amount, budget);
  assert.deepEqual(answer, expected);
  assert.equal(answer.reads, probes.length);
  if (answer.kind === 'pending') assert.equal(answer.reads, budget);
  const access = Boolean(who?.id && who.tenant);
  const submitted = access
    ? fingerprintOf({ tenant: who.tenant, command: cmd, amount, currency: 'KRW' })
    : null;
  ctx.traces.push({ access, budget, submitted, probes, answer });
}

async function contention(ctx) {
  const cmd = 'hot';
  await grant(ctx, cmd);
  const first = await send(ctx, 'A', cmd, original, { ttl: 1 });
  const retained = await record(ctx, cmd);
  await ctx.observer.db.query(
    `SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))::float8)
       FROM idempotency_records WHERE key=$1`,
    [key(cmd)],
  );
  assert.equal(await ctx.observer.store.get(key(cmd)), null);
  const tokens = new Set([first.trial.token]);
  const rounds = [];
  for (let i = 0; i < 100; i++) {
    let rejected;
    const during = async () => {
      const hold = await ctx.observer.store.get(key(cmd));
      assert.equal(hold.status, 'PROCESSING');
      assert.ok(!tokens.has(hold.token));
      tokens.add(hold.token);
      // The same key gives a misleading 422 to the original caller and
      // a 409 to a changed caller. Neither reaches the application.
      const same = await send(ctx, 'A', cmd, original);
      const other = await send(ctx, 'A', cmd, changed);
      assert.deepEqual(same, { kind: 'mismatch' });
      assert.deepEqual(other, { kind: 'busy' });

      // No row lock in beforeApply. Directly measure the create reply too.
      rejected = await ctx.A.store.create(key(cmd), first.trial.fingerprint, 20);
      assert.equal(rejected.acquired, false);
      await lookup(ctx, cmd, original, { kind: 'found', reads: 1, result: first.result });
      await lookup(ctx, cmd, changed, { kind: 'conflict', reads: 1 });
      assert.deepEqual(await ctx.observer.store.get(key(cmd)), hold);
    };
    const rival = await send(ctx, 'B', cmd, changed, { beforeApply: during });
    assert.equal(rival.kind, 'conflict');
    assert.equal(rival.cleanup, 'ok');
    assert.notEqual(rival.trial.fingerprint, retained.fingerprint);
    assert.equal(await ctx.observer.store.get(key(cmd)), null);
    assert.deepEqual(await record(ctx, cmd), retained);
    rounds.push([
      rival.trial.token ? 'acquired' : 'busy',
      rejected.acquired ? 'acquired' : 'busy',
      rival.trial.decision,
      rival.cleanup,
    ]);
  }
  assert.equal(tokens.size, rounds.length + 1);
  await assertLedger(ctx, cmd, first);
  return rounds;
}

// Pause an actual business transaction with its effect and receipt still
// uncommitted. Release on a specific read, or roll back without publishing.
async function publication(ctx, cmd, amount, abort = false) {
  await grant(ctx, cmd);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rollback = new Error('Roll back the provisional effect');
  const writer = send(ctx, 'B', cmd, original, {
    beforeCheck: async () => {
      entered.resolve(true);
      await release.promise;
      if (abort) throw rollback;
    },
  });
  try {
    assert.ok(await Promise.race([entered.promise, writer.then(() => false)]));
    await assertLedger(ctx, cmd, null);
    assert.equal(
      (await send(ctx, 'A', cmd, amount)).kind,
      amount === original ? 'busy' : 'mismatch',
    );
    const {
      rows: [{ result }],
    } = await ctx.B.db.query('SELECT result FROM receipts WHERE tenant=$1 AND command=$2', [
      actor.tenant,
      cmd,
    ]);
    const expected = abort
      ? { kind: 'pending', reads: 3 }
      : amount === original
        ? { kind: 'found', reads: 3, result }
        : { kind: 'conflict', reads: 3 };
    await lookup(ctx, cmd, amount, expected, {
      after: async (n, kind) => {
        if (n <= 2) assert.equal(kind, 'missing');
        if (n === 2) {
          release.resolve();
          if (abort) await assert.rejects(writer, (e) => e === rollback);
          else await writer;
        }
      },
    });
  } finally {
    release.resolve();
    await writer.catch(() => {});
  }
  if (abort) {
    await assertLedger(ctx, cmd, null);
    const later = await send(ctx, 'A', cmd, changed);
    await lookup(ctx, cmd, original, { kind: 'conflict', reads: 1 });
    await lookup(ctx, cmd, changed, { kind: 'found', reads: 1, result: later.result });
    await assertLedger(ctx, cmd, later);
  } else await assertLedger(ctx, cmd, await writer);
}

async function lockDelay(ctx, releaseAt, revoke = false) {
  const cmd = 'locked-' + releaseAt + '-' + revoke;
  await grant(ctx, cmd);
  const first = await send(ctx, 'A', cmd, original);
  await ctx.B.db.query('BEGIN');
  let locked = true;
  try {
    await ctx.B.db.query('LOCK TABLE receipts IN ACCESS EXCLUSIVE MODE');
    const expected = revoke
      ? { kind: 'forbidden', reads: releaseAt + 1 }
      : releaseAt === maxReads
        ? { kind: 'pending', reads: maxReads }
        : { kind: 'found', reads: releaseAt + 1, result: first.result };
    await lookup(ctx, cmd, original, expected, {
      after: async (n, kind) => {
        if (n <= releaseAt) assert.equal(kind, 'unavailable');
        if (n === releaseAt) {
          if (revoke)
            await ctx.observer.db.query('DELETE FROM read_grants WHERE command=$1', [cmd]);
          await ctx.B.db.query('ROLLBACK');
          locked = false;
        }
      },
    });
  } finally {
    if (locked) await ctx.B.db.query('ROLLBACK');
  }
  if (releaseAt === maxReads)
    await lookup(ctx, cmd, original, { kind: 'found', reads: 1, result: first.result });
  await assertLedger(ctx, cmd, first);
}

async function accessChecks(ctx) {
  const cmd = 'hot';
  const other = { tenant: 't2', id: actor.id };
  await lookup(ctx, cmd, original, { kind: 'forbidden', reads: 0 }, { who: null });
  await lookup(ctx, cmd, original, { kind: 'pending', reads: 0 }, { budget: 0 });
  for (const name of [cmd, 'unknown']) {
    await lookup(
      ctx,
      name,
      original,
      { kind: 'forbidden', reads: 1 },
      { who: { tenant: 't1', id: 'guest' } },
    );
  }
  await lookup(ctx, cmd, original, { kind: 'forbidden', reads: 1 }, { who: other });
  await grant(ctx, cmd, other);
  await lookup(ctx, cmd, original, { kind: 'pending', reads: 3 }, { who: other });
  const first = await send(ctx, 'A', cmd, original, { tenant: other.tenant });
  await lookup(
    ctx,
    cmd,
    original,
    { kind: 'found', reads: 1, result: first.result },
    { who: other },
  );
  assert.notEqual(first.result.chargeId, (await record(ctx, cmd)).receipt);
  await assertLedger(ctx, cmd, first, other.tenant);
}

test(
  'I01-6 / bounded recovery with sustained contention and incomplete evidence',
  { timeout: 90000 },
  async (t) => {
    const ctx = await fixture(t, { thirdWorker: true });
    ctx.traces = [];
    await prepare(ctx);
    await ctx.observer.db.query(`CREATE TABLE read_grants (
    tenant text, command text, reader text, PRIMARY KEY (tenant,command,reader))`);
    await ctx.C.db.query("SET default_transaction_read_only = on; SET lock_timeout = '120ms'");
    assert.equal(
      (await ctx.C.db.query('SHOW transaction_read_only')).rows[0].transaction_read_only,
      'on',
    );
    const rounds = await contention(ctx);
    t.diagnostic('100 changed owners, 100 missed original acquisitions, 100 first-read recoveries');
    await publication(ctx, 'publishing', original);
    await publication(ctx, 'divergent', changed);
    await publication(ctx, 'aborted', original, true);
    for (const n of [1, 2, 3]) await lockDelay(ctx, n);
    await lockDelay(ctx, 1, true);
    await accessChecks(ctx);
    const totals = { found: 0, conflict: 0, pending: 0, forbidden: 0, reads: 0 };
    for (const { answer } of ctx.traces) {
      totals[answer.kind]++;
      totals.reads += answer.reads;
    }
    assert.deepEqual(totals, { found: 106, conflict: 102, pending: 4, forbidden: 5, reads: 229 });
    t.diagnostic(JSON.stringify(totals));
    verify(ctx.traces, rounds);
    // Require a type error for each corrupted observation, not a tool failure.
    for (const [kind, change] of [
      ['found', { kind: 'conflict', reads: 1 }],
      ['conflict', { kind: 'pending', reads: 1 }],
      ['forbidden', { kind: 'conflict', reads: 1 }],
      ['pending', { kind: 'pending', reads: 4 }],
    ]) {
      const trace = ctx.traces.find((t) => t.answer.kind === kind && t.answer.reads > 0);
      assert.throws(() => verify([{ ...trace, answer: change }]), /TypeMismatch: in .lookup_1./);
    }
    t.diagnostic('AnTT rejected four altered decisions or read counts');
  },
);
