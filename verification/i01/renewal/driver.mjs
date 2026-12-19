import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enroll, setup } from '../manual/fixture.mjs';
import { audit } from './audit.mjs';

export async function laboratory(t, { mode = 'renewal', install } = {}) {
  const ctx = await setup(t, {
    mode,
    async install(db, role) {
      await db.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
      await db.query(`
        GRANT UPDATE (lock_marker) ON manual_reviews TO ${role};
        GRANT SELECT, INSERT ON review_rounds TO ${role};
        GRANT SELECT ON review_windows TO ${role};
      `);
      await install?.(db, role);
    },
  });
  ctx.other = await ctx.boot();
  ctx.traces = [];
  ctx.stale = { approve: 0, execute: 0, renew: 0 };
  ctx.results = new Map();
  return ctx;
}

export function expectError(reply, error = 'STALE_PLAN') {
  assert.deepEqual(reply, { error });
}
export function expectState(reply, state) {
  assert.equal(reply.state, state, JSON.stringify(reply));
  return reply;
}

export async function open(ctx, command, short = [], beforeOpen) {
  const { data } = await enroll(ctx, command);
  for (const epoch of short)
    await ctx.db.query('INSERT INTO review_windows VALUES ($1,$2,1500)', [data.ticket, epoch]);
  await beforeOpen?.(data);
  const first = expectState(await ctx.server.request({ op: 'open', data }).reply, 'pending');
  assert.equal(first.epoch, 1);
  const c = { command, data, ref: { id: first.actionId, epoch: first.epoch }, ops: [] };
  c.input = (op, operator, ref = c.ref) => ({ op, operator, data, ...ref });
  // Keep the expected round supplied on the wire. Even an unsuccessful
  // delayed call is an input to AnTT. Upstream denials use raw requests.
  c.record = (...requests) => {
    for (const { op, epoch } of requests) {
      assert.ok(['approve', 'renew', 'execute'].includes(op));
      c.ops.push([op === 'execute' ? 'executeAt' : op, epoch]);
    }
  };
  c.call = async (op, operator, ref) => {
    const req = c.input(op, operator, ref);
    const reply = await ctx.server.request(req).reply;
    c.record(req);
    return reply;
  };
  c.advance = async (reply, cause) => {
    expectState(reply, 'pending');
    assert.notEqual(reply.actionId, c.ref.id);
    assert.equal(reply.epoch, c.ref.epoch + 1);
    c.ref = { id: reply.actionId, epoch: reply.epoch };
    const { rows } = await ctx.db.query(
      'SELECT reason FROM review_rounds WHERE review_id=$1 AND epoch=$2',
      [data.ticket, c.ref.epoch],
    );
    assert.deepEqual(rows, [{ reason: cause }]);
  };
  c.observe = async (stage) => {
    const row = await audit(ctx, c, c.ops);
    assert.equal(row.stage, stage, command);
    assert.equal(row.epoch, c.ref.epoch);
    ctx.traces.push(row);
    ctx.results.set(command, row);
    return row;
  };
  c.remove = async (operator, reissue = false) => {
    const key = [command, operator];
    const deleted = await ctx.B.db.query(
      "DELETE FROM operator_grants WHERE tenant='t1' AND command=$1 AND operator=$2 RETURNING issuance",
      key,
    );
    assert.equal(deleted.rowCount, 1);
    if (reissue) {
      const issued = await ctx.B.db.query(
        "INSERT INTO operator_grants(tenant,command,operator) VALUES('t1',$1,$2) RETURNING issuance",
        key,
      );
      assert.notEqual(deleted.rows[0].issuance, issued.rows[0].issuance);
    }
    c.ops.push(['invalidate', c.ref.epoch]);
  };
  c.expire = async () => {
    // Wait on the primary's clock. The admin never updates an action TTL.
    const key = [c.ref.id];
    const deadline = ` FROM nestarc_actions WHERE tenant_id='t1' AND action_id=$1`;
    const clock = 'extract(epoch FROM clock_timestamp())*1000';
    const wait = await ctx.db.query(
      'SELECT pg_sleep(GREATEST(0,(expires_at_ms-' + clock + ')/1000)+0.005)' + deadline,
      key,
    );
    assert.equal(wait.rowCount, 1);
    assert.ok(
      (await ctx.db.query('SELECT expires_at_ms<=' + clock + ' AS expired' + deadline, key)).rows[0]
        .expired,
    );
    c.ops.push(['invalidate', c.ref.epoch]);
  };
  return c;
}
