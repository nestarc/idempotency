import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policies, schedules, simulate, storageStep, visible } from './model.mjs';

const create = { method: 'create', token: 1 };
const complete = { method: 'complete', token: 1, receipt: 'old' };
const remove = { method: 'delete', token: 1 };
const paths = [...schedules()];

test('I01-1 / the deadline itself is expired, even before cleanup or takeover', () => {
  const { row } = storageStep(null, 0, create);
  assert.deepEqual(row, {
    token: 1,
    status: 'PROCESSING',
    createdAt: 0,
    expiresAt: 10,
  });
  const next = { method: 'create', token: 2 };
  assert.deepEqual(storageStep(row, 9, next), { row, reply: 'busy' });
  assert.equal(storageStep(row, 9, complete).reply, 'ok');
  assert.deepEqual(storageStep(row, 9, remove), { row: null, reply: 'ok' });
  for (const now of [10, 11]) {
    assert.equal(visible(row, now), null);
    assert.deepEqual(storageStep(row, now, complete), { row, reply: 'stale' });
    assert.deepEqual(storageStep(row, now, remove), { row, reply: 'ok' });
    assert.deepEqual(storageStep(row, now, next), {
      row: {
        token: 2,
        status: 'PROCESSING',
        createdAt: now,
        expiresAt: now + 10,
      },
      reply: 'acquired',
    });
  }
});

test('I01-1 / a successful owner completes once and its response has an independent TTL', () => {
  const { record, commits } = simulate(['A.create', 'A.apply', 3, 'A.finish'], 'both');
  assert.equal(commits.length, 1);
  assert.deepEqual(record, {
    token: 1,
    status: 'COMPLETED',
    createdAt: 0,
    expiresAt: 63,
    receipt: 'receipt-1',
  });
  assert.deepEqual(storageStep(record, 12, complete), {
    row: record,
    reply: 'stale',
  });
  const next = { method: 'create', token: 2 };
  assert.equal(storageStep(record, 62, next).reply, 'busy');
  assert.deepEqual(storageStep(record, 63, next).row, {
    token: 2,
    status: 'PROCESSING',
    createdAt: 63,
    expiresAt: 73,
  });
});

test('I01-1 / all distinct orderings preserve each worker’s program order', () => {
  assert.equal(new Set(paths.map(({ commands }) => JSON.stringify(commands))).size, 12);
  assert.deepEqual(
    ['before', 'after', 'error'].map((p) => paths.filter((x) => x.pause === p).length),
    [6, 3, 3],
  );
  for (const { pause, commands } of paths) {
    assert.deepEqual(
      commands.filter((c) => String(c).startsWith('B.')),
      ['B.create', 'B.apply', 'B.finish'],
    );
    assert.deepEqual(
      commands.filter((c) => String(c).startsWith('A.')),
      pause === 'error' ? ['A.create', 'A.fail'] : ['A.create', 'A.apply', 'A.finish'],
    );
    assert.equal(
      commands.indexOf('A.apply') < commands.indexOf('B.create') && pause !== 'error',
      pause === 'after',
    );
    assert.ok(
      commands.indexOf('B.create') < commands.indexOf(pause === 'error' ? 'A.fail' : 'A.finish'),
    );
  }
});

for (const policy of Object.keys(policies)) {
  test('I01-1 / ' + policy + ' / stale writes and committed business effects', (t) => {
    let duplicates = 0;
    let expiredWrites = 0;
    const stale = new Set();
    for (const { pause, commands } of paths) {
      const { trace, commits, record } = simulate(commands, policy);
      const context = commands.join(' → ');
      const old = trace.find((s) => s.command === 'A.finish' || s.command === 'A.fail');
      assert.equal(old.reply, 'stale', context);
      assert.deepEqual(old.after, old.before, context);
      assert.equal(old.before.token, 2, context);
      stale.add(old.request.method + '/' + old.before.status);
      const finish = trace.find((s) => s.command === 'B.finish');
      assert.equal(finish.reply, 'ok', context);
      assert.equal(finish.request.method, 'complete', context);
      assert.deepEqual(
        record,
        {
          token: 2,
          status: 'COMPLETED',
          createdAt: 10,
          expiresAt: 71,
          receipt: finish.request.receipt,
        },
        context,
      );

      const aFirst = commands.indexOf('A.apply') < commands.indexOf('B.apply');
      const writers =
        pause === 'error'
          ? ['B']
          : {
              unprotected: aFirst ? ['A', 'B'] : ['B', 'A'],
              owner: pause === 'after' ? ['A', 'B'] : ['B'],
              key: aFirst ? ['A'] : ['B'],
              both: pause === 'after' ? ['A'] : ['B'],
            }[policy];
      assert.deepEqual(
        commits.map((c) => c.worker),
        writers,
        context,
      );
      // B caches its own result, or the first receipt if the business key already exists.
      const bReceipt = writers.indexOf('B') === 1 ? 'receipt-2' : 'receipt-1';
      assert.equal(record.receipt, bReceipt, context);
      if (old.request.method === 'complete') {
        const aReceipt = writers.indexOf('A') === 1 ? 'receipt-2' : 'receipt-1';
        assert.equal(old.request.receipt, aReceipt, context);
      }
      assert.equal(
        old.request.method,
        pause === 'error' || (pause === 'before' && ['owner', 'both'].includes(policy))
          ? 'delete'
          : 'complete',
        context,
      );
      if (commits.length > 1) duplicates++;
      if (commits.some((c) => c.worker === 'A' && c.now >= 10)) expiredWrites++;
    }
    const expected = {
      unprotected: [9, 6],
      owner: [3, 0],
      key: [0, 3],
      both: [0, 0],
    };
    assert.deepEqual([duplicates, expiredWrites], expected[policy]);
    assert.deepEqual(
      stale,
      new Set([
        'complete/PROCESSING',
        'complete/COMPLETED',
        'delete/PROCESSING',
        'delete/COMPLETED',
      ]),
    );
    t.diagnostic(
      '12 stale mutations blocked, duplicate schedules=' +
        duplicates +
        ', expired A commits=' +
        expiredWrites,
    );
  });
}

test('I01-1 / A can receive a different result without changing B’s cached response', () => {
  const events = ['A.create', 10, 'B.create', 11, 'B.apply', 'B.finish', 'A.apply', 'A.finish'];
  const control = simulate(events, 'unprotected');
  assert.equal(control.trace.at(-1).request.receipt, 'receipt-2');
  assert.equal(control.record.receipt, 'receipt-1');
  const keyed = simulate(events, 'key');
  assert.equal(keyed.trace.at(-1).request.receipt, 'receipt-1');
  assert.equal(keyed.record.receipt, 'receipt-1');
});
