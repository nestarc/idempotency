import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../postgres/fixture.mjs';
import { fingerprintOf, prepare, send } from '../fingerprint/business.mjs';
import { handle as recover } from '../budget/protocol.mjs';
import { start } from '../budget/clients.mjs';
import { migration } from './actions.mjs';

export const amount = 100000;
export const changed = 1000000;
export const digest = (command, value) =>
  fingerprintOf({ tenant: 't1', command, amount: value, currency: 'KRW' });

export async function setup(t, { mode = 'manual', install } = {}) {
  // Shut down paused children before the shared fixture tries to drop
  // relations that they may still hold locked on an assertion failure.
  const servers = new Set();
  t.after(async () => {
    await Promise.all([...servers].map((server) => server.stop()));
  });
  const ctx = await fixture(t);
  const { db } = ctx.observer;
  await prepare(ctx);
  const schema = (await db.query('select current_schema() as s')).rows[0].s;
  assert.match(schema, /^i01_[0-9a-f]{32}$/);
  const role = schema + '_ops';
  await db.query(readFileSync(new URL('../budget/schema.sql', import.meta.url), 'utf8'));
  await db.query(migration('001-actions'));
  await db.query(migration('003-approval-bindings'));
  await db.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  await db.query('CREATE ROLE ' + role + ' NOLOGIN NOSUPERUSER NOBYPASSRLS');
  // The shared fixture drops the schema and its privileges first.
  t.after(async () => {
    const { Client } = createRequire(import.meta.url)('pg');
    const cleanup = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await cleanup.connect();
    try {
      await cleanup.query('DROP ROLE ' + role);
    } finally {
      await cleanup.end();
    }
  });
  await db.query(`
    GRANT USAGE ON SCHEMA ${schema} TO ${role};
    GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role};
    GRANT INSERT ON nestarc_actions,nestarc_action_events,nestarc_approval_bindings,
      receipts,effects,review_resolutions TO ${role};
    GRANT UPDATE (state,approver_id,result,expires_at_ms) ON nestarc_actions TO ${role};
    GRANT UPDATE (lock_marker) ON operator_grants TO ${role};
    GRANT INSERT,UPDATE ON idempotency_records TO ${role};
  `);
  await install?.(db, role);
  const boot = async () => {
    const server = await start(t, schema, [], false, mode);
    servers.add(server);
    return server;
  };
  return { ...ctx, db, boot, server: await boot() };
}

// Use the actual last read from I01-7, while the original may still be running.
export async function enroll(ctx, command) {
  const { db } = ctx;
  const fingerprint = digest(command, amount);
  await db.query(
    `INSERT INTO recovery_cases(tenant,command,fingerprint,cap,remaining,opened,deadline)
      VALUES ('t1',$1,$2,1,1,now(),now()+interval '1 minute')`,
    [command, fingerprint],
  );
  await db.query("INSERT INTO read_grants VALUES ('t1',$1,'owner')", [command]);
  const ticket = await recover(
    ctx.B.db,
    { tenant: 't1', command, reader: 'owner', requestId: 'last', fingerprint },
    async () => {},
  );
  assert.deepEqual(ticket, { kind: 'manual', id: ticket.id, reason: 'limit' });
  const people = ['alice', 'bob', 'cara'];
  await db.query(
    `INSERT INTO operator_grants(tenant,command,operator)
      SELECT 't1',$1,unnest($2::text[])`,
    [command, ['worker', ...people]],
  );
  const data = { command, ticket: ticket.id, amount };
  return { data, people };
}

export async function open(ctx, command) {
  const { server } = ctx;
  const { data, people } = await enroll(ctx, command);
  const proposals = await Promise.all(
    people.map(() => server.request({ op: 'propose', data }).reply),
  );
  const id = proposals[0].actionId;
  assert.equal(proposals[0].state, 'pending', JSON.stringify(proposals[0]));
  assert.equal(typeof id, 'string');
  const input = (op, operator) => ({ op, id, operator });
  const call = (op, operator) => ctx.server.request(input(op, operator)).reply;
  const reviews = await Promise.all(people.map((person) => call('review', person)));
  for (const status of [...proposals, ...reviews]) assert.deepEqual(status, proposals[0]);
  return { command, data, id, input, call };
}

export async function original(ctx, command, value, hook) {
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const reply = send(ctx, 'A', command, value, {
    processingTtl: 60,
    ttl: 60,
    [hook]: async () => {
      entered.resolve(true);
      await gate.promise;
    },
  });
  assert.equal(await Promise.race([entered.promise, reply.then(() => false)]), true);
  return { reply, release: gate.resolve };
}

async function until(db, predicate) {
  const deadline = Date.now() + 8000;
  let rows;
  do {
    ({ rows } = await db.query(
      'SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database()',
    ));
    if (predicate(rows)) return;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('PostgreSQL wait graph timed out ' + JSON.stringify(rows));
}

// Another waiter may stand between a follower and the lock owner.
export function blocked(db, owner, ...pids) {
  assert.equal(new Set([owner, ...pids]).size, pids.length + 1);
  return until(db, (rows) => {
    const held = new Set([owner]);
    for (let i = 0; i < held.size; i++)
      for (const row of rows) if (row.blockers.some((pid) => held.has(pid))) held.add(row.pid);
    return pids.every((pid) => held.has(pid));
  });
}

export async function queue(ctx, owner, ...inputs) {
  const followers = inputs.map((input) => ctx.server.request(input, { pause: 'connected' }));
  const pids = await Promise.all(followers.map(async (f) => (await f.paused).pid));
  for (const f of followers) f.release();
  await blocked(ctx.db, owner, ...pids);
  return followers;
}

export async function crash(ctx, request, offline) {
  const { pid } = await request.paused;
  await ctx.server.kill();
  await assert.rejects(request.reply, { code: 'ECONNRESET' });
  await until(ctx.db, (rows) => rows.every((r) => r.pid !== pid));
  await offline?.();
  ctx.server = await ctx.boot();
}
