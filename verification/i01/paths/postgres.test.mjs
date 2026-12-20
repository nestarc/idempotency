import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { load, check } from '../frozen/replay.mjs';
import { apply, fingerprint, fixture, waitUntil } from '../postgres/fixture.mjs';
import {
  claim,
  probe,
  scopedKey,
  silenceWarnings,
  receiptOf,
  processing,
  retention,
} from './requests.mjs';

const names = ['A', 'B', 'C'];

function id(map, value) {
  assert.ok(map.has(value), 'Unknown database identifier ' + value);
  return map.get(value);
}

// The DB side receives only the operation name. Derive ownership, responses,
// receipt identities, and the choice of completion/cleanup from the real run.
async function perform(ctx, state, op) {
  const { key, policy, tokens, receipts } = state;
  if (op === 'expire') {
    assert.ok(state.raw.live);
    const ticks = state.raw.status === 'PROCESSING' ? processing : retention;
    return { event: ['wait', ticks], reply: 'elapsed' };
  }
  const name = op.at(-1);
  const { db, store } = ctx[name];
  const actor = state[name];
  if (op.startsWith('probe')) {
    await probe(store, state);
    return { event: ['create', processing], reply: 'busy' };
  }
  if (op.startsWith('claim')) {
    assert.ok(!actor.token);
    const request = await claim(ctx[name], state);
    assert.ok(request.token && !tokens.has(request.token));
    state[name] = request;
    tokens.set(request.token, tokens.size + 1);
    return { event: ['create', processing], reply: 'acquired' };
  }

  const t = id(tokens, actor.token);
  if (op.startsWith('use')) {
    const result = await apply(db, policy, key, name, actor.token);
    actor.receipt = result.receipt;
    if (result.reply === 'committed') {
      assert.ok(result.receipt && !receipts.has(result.receipt));
      receipts.set(result.receipt, t);
    }
    const reply =
      result.reply === 'denied'
        ? 'denied'
        : [result.reply === 'committed' ? 'wrote' : 'reused', id(receipts, result.receipt)];
    return { event: ['apply', t, t], reply };
  }
  assert.match(op, /^(end|error)[ABC]$/);
  const reply = await actor.finish(actor.receipt);
  delete actor.finish;
  const event = actor.receipt
    ? ['complete', t, id(receipts, actor.receipt), retention]
    : ['remove', t];
  return { event, reply };
}

// Query committed state from a fourth PostgreSQL session after every
// operation. Numeric timestamp fields retain PostgreSQL microseconds.
async function snapshot(ctx, state, op) {
  const { key, tokens, receipts } = state;
  const reader = op === 'expire' ? ctx.C : ctx[op.at(-1)];
  const [result, visible] = await Promise.all([
    ctx.observer.db.query(
      `
      SELECT token, fingerprint, status, response_code, response_body, response_headers,
        (extract(epoch FROM created_at)*1000000)::bigint AS created,
        (extract(epoch FROM expires_at)*1000000)::bigint AS expires,
        expires_at > clock_timestamp() AS live,
        (SELECT receipt FROM receipts WHERE tenant='t1' AND command=$1) AS durable,
        (SELECT json_agg(json_build_array(worker,token,receipt) ORDER BY seq)
           FROM effects WHERE tenant='t1' AND command=$1) AS ledger
      FROM idempotency_records WHERE key=$1`,
      [key],
    ),
    reader.store.get(key),
  ]);
  assert.equal(result.rowCount, 1, 'Physical record must survive logical expiry');
  const { durable, ledger, ...raw } = result.rows[0];
  const writers = (ledger ?? []).map(([worker, token, receipt]) => {
    assert.equal(token, state[worker].token);
    assert.equal(id(tokens, token), id(receipts, receipt));
    return id(tokens, token);
  });
  const book = durable ? ['saved', id(receipts, durable)] : 'empty';
  const owner = id(tokens, raw.token);
  const done = raw.status === 'COMPLETED';
  const origin = done ? state.completed : state.created;
  assert.equal(Number(raw.created), state.created);
  assert.equal(raw.fingerprint, fingerprint);
  assert.equal(raw.response_code, done ? 201 : null);
  assert.equal(raw.response_headers, null);
  if (!done) assert.equal(raw.response_body, null);
  const ticks = (Number(raw.expires) - origin) / 1000000;
  assert.equal(ticks, done ? retention : processing);

  let lease;
  if (raw.live) {
    assert.deepEqual(visible, {
      key,
      token: raw.token,
      fingerprint,
      status: raw.status,
      createdAt: new Date(Number(raw.created) / 1000),
      expiresAt: new Date(Number(raw.expires) / 1000),
      statusCode: raw.response_code ?? undefined,
      responseBody: raw.response_body ?? undefined,
      responseHeaders: undefined,
    });
    lease = done
      ? ['cached', owner, id(receipts, receiptOf(visible.responseBody)), ticks]
      : ['processing', owner, ticks];
  } else {
    assert.equal(visible, null);
    lease = ['vacant', owner];
  }
  return { raw, lease, book, writers };
}

async function advance(ctx, state) {
  const op = state.ops[state.actual.length];
  const { event, reply } = await perform(ctx, state, op);
  const { raw, lease, book, writers } = await snapshot(ctx, state, op);
  if (op === 'expire') {
    assert.deepEqual(raw, { ...state.raw, live: false });
  } else if (reply === 'busy' || reply === 'stale' || event[0] === 'apply') {
    assert.deepEqual(raw, state.raw, 'Unexpected change to the processing or response record');
  }
  state.actual.push({ op, event, reply, lease, book, writers });
  state.raw = raw;
}

async function phase(ctx, cases, round) {
  // Each branch has its own key and replays its entire prefix. Only the
  // expiry barrier is shared. No artificial updates of database timestamps.
  if (round > 0) await waitUntil(ctx.observer.db, 'expires_at');
  for (const state of cases) {
    try {
      if (round > 0) {
        assert.equal(state.ops[state.actual.length], 'expire');
        await advance(ctx, state);
      }
      assert.equal(state.ops[state.actual.length], 'claim' + names[round]);
      while (
        state.actual.length < state.ops.length &&
        state.ops[state.actual.length] !== 'expire'
      ) {
        await advance(ctx, state);
      }
    } catch (error) {
      error.message =
        state.rawKey +
        ' step ' +
        (state.actual.length + 1) +
        ' ' +
        state.ops.join(' → ') +
        '\n' +
        error.message;
      throw error;
    }
  }
}

function summarize(t, runs) {
  // Check the report totals after comparing each step independently.
  const totals = {
    // effects, duplicate paths, late-writer paths, C reuses, cache-expiry duplicates
    both: [283, 0, 0, 121, 0],
    owner: [423, 121, 0, 0, 25],
    key: [283, 0, 90, 211, 0],
    unprotected: [735, 271, 222, 0, 25],
  };
  for (const [policy, expected] of Object.entries(totals)) {
    const subset = runs.filter((c) => c.policy === policy);
    let conflicts = 0,
      replays = 0,
      stale = 0,
      cacheDuplicates = 0,
      duplicates = 0,
      late = 0,
      effects = 0,
      caches = 0,
      doubleCache = 0,
      reused = 0;
    for (const { steps } of subset) {
      const end = steps.at(-1);
      assert.equal(end.lease[0], 'cached');
      assert.equal(end.lease[1], 3);
      effects += end.writers.length;
      if (end.writers.length > 1) duplicates++;
      let active = 0;
      let lateWriter = false;
      let expiredCaches = 0;
      for (const [i, s] of steps.entries()) {
        if (s.reply === 'acquired') active++;
        if (s.reply === 'stale') stale++;
        if (s.reply === 'busy') {
          if (s.lease[0] === 'processing') conflicts++;
          else replays++;
        }
        if (s.reply[0] === 'wrote' && s.reply[1] !== active) lateWriter = true;
        if (s.op === 'expire' && steps[i - 1].lease[0] === 'cached') expiredCaches++;
        if (s.op === 'useC' && s.reply[0] === 'reused') reused++;
      }
      assert.equal(active, 3);
      if (expiredCaches) {
        caches++;
        if (end.writers.length > 1) cacheDuplicates++;
      }
      if (expiredCaches === 2) doubleCache++;
      if (lateWriter) late++;
      if (policy === 'both') {
        assert.equal(end.writers.length, 1);
        assert.equal(end.lease[2], end.writers[0]);
      }
    }
    assert.deepEqual([caches, doubleCache], [25, 1]);
    assert.deepEqual([conflicts, replays, stale], [540, 26, 540]);
    assert.deepEqual([effects, duplicates, late, reused, cacheDuplicates], expected);
    t.diagnostic(
      JSON.stringify({
        policy,
        paths: subset.length,
        conflicts,
        replays,
        stale,
        effects,
        duplicates,
        late,
        caches,
        doubleCache,
        cacheDuplicates,
        reused,
      }),
    );
  }
}

test(
  'I01-4 / replay frozen schedules through IdempotencyInterceptor and PostgresStorage on PostgreSQL',
  { timeout: 240000 },
  async (t) => {
    silenceWarnings(t);
    const { inputs } = load('paths');
    const ctx = await fixture(t, { thirdWorker: true });
    await ctx.observer.db.query('CREATE INDEX ON effects(tenant,command,seq)');
    const cases = inputs.map(({ key, policy, ops }) => ({
      key: scopedKey(key),
      rawKey: key,
      policy,
      ops,
      actual: [],
      A: {},
      B: {},
      C: {},
      tokens: new Map(),
      receipts: new Map(),
    }));
    for (let round = 0; round < 3; round++) {
      await phase(ctx, cases, round);
      t.diagnostic('Completed ' + names[round] + ' acquisition phase');
    }
    const actual = cases.map(({ rawKey: key, policy, actual: steps }) => ({ key, policy, steps }));
    check('paths', inputs, actual);
    // The published digest is over the JSON array, not the JSONL file.
    const digest = createHash('sha256').update(JSON.stringify(actual)).digest('hex');
    assert.equal(digest, '2ece5032e48bccf603f777e525de860950bd624d9a3804755b1eb8668d5cf748');
    assert.equal(actual.length, 1132);
    assert.equal(
      actual.reduce((sum, c) => sum + c.steps.length, 0),
      14260,
    );
    summarize(t, actual);
    t.diagnostic('Matched historical I01-4 trace SHA-256 ' + digest);
  },
);
