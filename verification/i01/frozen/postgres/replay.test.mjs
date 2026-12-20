import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { schedules, simulate } from '../../model.mjs';
import { load } from '../replay.mjs';

const { inputs, expected } = load('postgres');

test('I01-1 / all 12 schedules under four policies reproduce the I01-2 digest', () => {
  const paths = [...schedules()];
  assert.equal(paths.length, 12);
  const cases = ['unprotected', 'owner', 'key', 'both'].flatMap((policy) =>
    paths.map(({ pause, commands }, i) => ({
      key: [policy, pause, i + 1].join('-'),
      policy,
      commands,
    })),
  );
  assert.deepEqual(inputs, cases);
  assert.equal(expected.length, inputs.length);
  const digest = createHash('sha256');
  for (const [i, { key, commands, policy }] of inputs.entries()) {
    const row = JSON.stringify([key, simulate(commands, policy)]);
    assert.equal(row, JSON.stringify(expected[i]), key);
    digest.update(row + '\n');
  }
  assert.equal(
    digest.digest('hex'),
    '35760aed0eb26899c2dbf975f33dcf63878382b9dc33b6af24c1abfecfdf16a4',
  );
});

// Keep the commands fixed when removing a business guard. Require the
// particular changed reply and receipt, not just a difference or an error.
function witness(path, policy) {
  const { commands } = inputs.find((row) => row.key === 'both-' + path);
  return simulate(commands, policy);
}

for (const [policy, lateA, handoffB] of [
  ['both', 'denied', 'reused'],
  ['key', 'committed', 'reused'],
  ['owner', 'denied', 'committed'],
  ['unprotected', 'committed', 'committed'],
]) {
  test('I01-3 / ' + policy + ' / guarded_late and guarded_handoff on paths 1 and 7', () => {
    const late = witness('before-1', policy);
    const apply = late.trace.find((s) => s.command === 'A.apply');
    assert.equal(apply.now, 11);
    assert.equal(apply.before.token, 2);
    assert.equal(apply.reply, lateA);
    assert.equal(late.commits[0].worker, lateA === 'denied' ? 'B' : 'A');
    if (policy === 'key') {
      assert.equal(late.trace.find((s) => s.command === 'B.apply').reply, 'reused');
      assert.equal(late.record.receipt, late.commits[0].receipt);
    }

    const handoff = witness('after-7', policy);
    assert.equal(handoff.trace.find((s) => s.command === 'A.apply').reply, 'committed');
    assert.equal(handoff.trace.find((s) => s.command === 'A.finish').reply, 'stale');
    assert.equal(handoff.trace.find((s) => s.command === 'B.apply').reply, handoffB);
    assert.deepEqual(
      handoff.commits.map((c) => c.worker),
      handoffB === 'reused' ? ['A'] : ['A', 'B'],
    );
    assert.equal(handoff.record.receipt, handoffB === 'reused' ? 'receipt-1' : 'receipt-2');
  });
}

test('I01-3 / removing both guards leaves B’s cached result intact on path 6', () => {
  const { trace, commits, record } = witness('before-6', 'unprotected');
  assert.deepEqual(
    commits.map((c) => c.worker),
    ['B', 'A'],
  );
  const stale = trace.at(-1);
  assert.equal(stale.command, 'A.finish');
  assert.equal(stale.reply, 'stale');
  assert.equal(stale.request.receipt, 'receipt-2');
  assert.deepEqual(record, stale.before);
  assert.equal(record.token, 2);
  assert.equal(record.receipt, 'receipt-1');
});
