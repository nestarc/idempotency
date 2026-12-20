import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { check, load } from '../frozen/replay.mjs';
import { processingTtl, responseTtl, simulate } from '../model.mjs';
import { apply, effects, fingerprint, fixture, transaction, waitUntil } from './fixture.mjs';

const policies = ['unprotected', 'owner', 'key', 'both'];

// Compare microseconds in SQL and use the actual transaction start as the
// origin of each TTL. The adapter uses now(), which is fixed inside BEGIN.
async function storageCall(db, now, work) {
  return transaction(db, async () => {
    const { rows } = await db.query('SELECT (extract(epoch FROM now()) * 1000000)::bigint AS us');
    return { result: await work(), clock: { us: Number(rows[0].us), now } };
  });
}

function label(map, value) {
  assert.ok(map.has(value), 'Unknown database identifier ' + value);
  return map.get(value);
}

async function observe({ db, store }, state) {
  const { key, tokens, receipts } = state;
  const {
    rows: [raw],
  } = await db.query(
    `SELECT token, status, fingerprint, response_code, response_body, response_headers,
            (extract(epoch FROM created_at)*1000000)::bigint AS created,
            (extract(epoch FROM expires_at)*1000000)::bigint AS expires,
            expires_at > clock_timestamp() AS live
       FROM idempotency_records WHERE key=$1`,
    [key],
  );
  const record = await store.get(key);
  if (!raw?.live) {
    assert.equal(record, null);
    return { raw, visible: null };
  }
  const owner = label(tokens, raw.token);
  const done = raw.status === 'COMPLETED';
  const base = done ? state.completion : owner.clock;
  assert.equal(Number(raw.created), owner.clock.us);
  assert.equal(raw.fingerprint, fingerprint);
  assert.equal(raw.response_code, done ? 201 : null);
  assert.equal(raw.response_headers, null);
  if (!done) assert.equal(raw.response_body, null);
  assert.deepEqual(record, {
    key,
    token: raw.token,
    fingerprint,
    status: raw.status,
    createdAt: new Date(Number(raw.created) / 1000),
    expiresAt: new Date(Number(raw.expires) / 1000),
    responseBody: raw.response_body ?? undefined,
    statusCode: raw.response_code ?? undefined,
    responseHeaders: undefined,
  });
  const ttl = (Number(raw.expires) - base.us) / 1000000;
  const visible = {
    token: owner.id,
    status: raw.status,
    createdAt: owner.clock.now,
    expiresAt: base.now + ttl,
  };
  if (done) visible.receipt = label(receipts, raw.response_body);
  return { raw, visible };
}

// Derive all worker inputs from DB results, including the body to complete
// with and whether to clean up on failure. Never feed simulated replies to SQL.
async function step(ctx, state, command) {
  const { key, now, tokens, receipts, policy } = state;
  const [name, action] = command.split('.');
  const { db, store } = ctx[name];
  const worker = state[name];
  const before = await observe(ctx.observer, state);
  let request;
  let reply;

  if (action === 'create') {
    if (name === 'B') {
      assert.equal(before.raw.token, state.A.token);
      assert.equal(before.visible, null);
    }
    const { result, clock } = await storageCall(db, now, () =>
      store.create(key, fingerprint, processingTtl),
    );
    assert.ok(result.acquired && result.token && !tokens.has(result.token));
    worker.token = result.token;
    const id = tokens.size + 1;
    tokens.set(result.token, { id, clock });
    request = { method: 'create', token: id };
    reply = 'acquired';
  } else if (action === 'apply') {
    const outcome = await apply(db, policy, key, name, worker.token);
    reply = outcome.reply;
    worker.receipt = outcome.receipt;
    assert.equal(Boolean(worker.receipt), reply !== 'denied');
  } else {
    assert.ok(action === 'finish' || action === 'fail');
    const token = label(tokens, worker.token).id;
    if (action === 'fail' || !worker.receipt) {
      request = { method: 'delete', token };
      reply = await store.delete(key, worker.token);
    } else {
      request = { method: 'complete', token, receipt: label(receipts, worker.receipt) };
      const { result, clock } = await storageCall(db, now, () =>
        store.complete(key, worker.token, { statusCode: 201, body: worker.receipt }, responseTtl),
      );
      reply = result;
      if (reply === 'ok') state.completion = clock;
    }
  }

  const rows = await effects(ctx.observer.db, key);
  const commits = rows.map((row) => {
    assert.equal(row.token, state[row.worker].token);
    if (!receipts.has(row.receipt)) {
      assert.equal(action, 'apply');
      assert.equal(row.worker, name);
      assert.equal(row.receipt, worker.receipt);
      receipts.set(row.receipt, 'receipt-' + (receipts.size + 1));
      state.commits.push({ worker: row.worker, now, receipt: label(receipts, row.receipt) });
    }
    return { worker: row.worker, receipt: label(receipts, row.receipt) };
  });
  assert.deepEqual(
    commits,
    state.commits.map(({ worker, receipt }) => ({ worker, receipt })),
  );
  if (reply === 'reused') assert.equal(worker.receipt, rows[0].receipt);

  const after = await observe(ctx.observer, state);
  if (reply === 'stale' || action === 'apply') assert.deepEqual(after.raw, before.raw);
  state.trace.push({ command, now, request, reply, before: before.visible, after: after.visible });
}

async function phase(ctx, cases, now) {
  for (const state of cases) {
    state.now = now;
    while (typeof state.commands[0] === 'string') {
      const command = state.commands.shift();
      try {
        await step(ctx, state, command);
      } catch (error) {
        error.message = state.key + ' ' + command + ' — ' + error.message;
        throw error;
      }
    }
  }
}

test(
  'I01-2 / PostgreSQL matches I01-1 at every step of all 48 runs',
  { timeout: 90000 },
  async (t) => {
    const { inputs } = load('postgres');
    const cases = inputs.map(({ key, policy, commands }) => ({
      key,
      policy,
      input: commands,
      commands: [...commands],
      A: {},
      B: {},
      tokens: new Map(),
      receipts: new Map(),
      commits: [],
      trace: [],
    }));
    assert.equal(cases.length, 48);
    assert.equal(new Set(cases.map((s) => s.key)).size, 48);
    assert.equal(new Set(cases.map((c) => JSON.stringify([c.policy, c.input]))).size, 48);
    const ctx = await fixture(t);

    // Batch the independent keys so all 48 leases age in parallel. No timestamp edits.
    await phase(ctx, cases, 0);
    for (const s of cases) assert.equal(s.commands.shift(), processingTtl);
    await waitUntil(ctx.observer.db, 'expires_at');
    await phase(ctx, cases, processingTtl);
    for (const s of cases) assert.equal(s.commands.shift(), processingTtl + 1);
    await waitUntil(ctx.observer.db, 'created_at', 1);
    await phase(ctx, cases, processingTtl + 1);

    const actual = [];
    const counts = {};
    for (const policy of policies) {
      let duplicates = 0;
      let expired = 0;
      let changes = 0;
      const group = cases.filter((s) => s.policy === policy);
      assert.equal(group.length, 12);
      for (const state of group) {
        const { key, input, trace, commits } = state;
        assert.equal(state.commands.length, 0);
        const observed = { trace, commits, record: trace.at(-1).after };
        assert.deepEqual(observed, simulate(input, policy), key + ' ' + input.join(' → '));
        const { rows } = await ctx.observer.db.query(
          "SELECT receipt FROM receipts WHERE tenant='t1' AND command=$1",
          [key],
        );
        assert.deepEqual(
          rows.map((r) => label(state.receipts, r.receipt)),
          policy === 'key' || policy === 'both' ? [commits[0].receipt] : [],
        );
        for (const s of trace) counts[s.reply] = (counts[s.reply] ?? 0) + 1;
        if (commits.length > 1) duplicates++;
        if (commits.some((c) => c.worker === 'A' && c.now >= processingTtl)) expired++;
        changes += commits.length;
        actual.push([key, observed]);
      }
      t.diagnostic(
        `${policy}: 12 schedules, commits=${changes}, duplicates=${duplicates}, expired A writes=${expired}`,
      );
    }
    assert.deepEqual(counts, {
      acquired: 96,
      ok: 48,
      stale: 48,
      committed: 60,
      denied: 12,
      reused: 12,
    });
    t.diagnostic(JSON.stringify(counts));
    // I01-2 omits undefined request fields on business-only steps.
    const rows = JSON.parse(JSON.stringify(actual));
    check('postgres', inputs, rows);
    const hash = createHash('sha256');
    for (const row of rows) hash.update(JSON.stringify(row) + '\n');
    t.diagnostic('Normalized SHA-256 ' + hash.digest('hex'));
  },
);
