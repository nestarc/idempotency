import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { stages, compare, load, validateKeys, decode, manifest, jsonl, sha256 } from './replay.mjs';
import { predict } from './model.mjs';

test('pin both files, row order and observation keys for every stage', () => {
  const counts = [48, 1132, 32, 218, 10, 27, 36, 13, 9, 13, 4];
  assert.deepEqual(
    stages.map((stage) => load(stage).inputs.length),
    counts,
  );
  const pinned = load('adoption');
  for (const type of ['inputs', 'expected']) {
    const text = jsonl(pinned[type]);
    const digest = sha256(text);
    assert.throws(() => decode(text + '\n', digest, type), /SHA-256/);
    assert.throws(() => decode(text.trimEnd(), sha256(text.trimEnd()), type), /final LF/);
    assert.throws(() => decode(' ' + text, sha256(' ' + text), type), /stable JSON/);
  }
  const pins = readFileSync(new URL('SHA256SUMS', import.meta.url), 'utf8');
  assert.throws(() => manifest(pins.replace('postgres/expected', 'postgres/inputs')), /path 2/);
  assert.throws(() => manifest(pins.slice(pins.indexOf('\n') + 1)), /file count/);
  const { inputs, expected } = pinned;
  assert.throws(() => validateKeys('adoption', inputs.with(1, inputs[0]), expected), /duplicate/);
  assert.throws(() => validateKeys('adoption', inputs, expected.toReversed()), /row 1/);
  assert.throws(() => compare('adoption', pinned, inputs.slice(1), expected), /input count/);
  assert.throws(() => compare('adoption', pinned, inputs.toReversed(), expected), /package inputs/);
  assert.throws(() => compare('adoption', pinned, inputs, expected.slice(1)), /observation count/);
});

for (const stage of stages.slice(2, -1)) {
  test(stage + ' predictions match every pinned observation', () => {
    const pinned = load(stage);
    const actual = pinned.inputs.map((input) => predict(stage, input));
    compare(stage, pinned, pinned.inputs, actual);
    assert.equal(sha256(jsonl(actual)), sha256(jsonl(pinned.expected)));
  });
}

// Exercise the same 29 corruptions as the archived I01-5 through I01-12
// studies. Change only the reported observation. Require the comparator
// to identify that row (and step when applicable) for the right reason.
function reject(stage, key, change, step) {
  const pinned = load(stage);
  const pos = pinned.inputs.findIndex((x) => x.key === key);
  assert.notEqual(pos, -1);
  const row = structuredClone(pinned.expected[pos]);
  if (typeof change === 'function') change(row);
  else Object.assign(row, change);
  const actual = pinned.expected.with(pos, row);
  const label = stage + '/' + key + (step ? ' step ' + step : ' observation');
  assert.throws(
    () => compare(stage, pinned, pinned.inputs, actual),
    (error) => error.code === 'ERR_ASSERTION' && error.message.split('\n')[0] === label,
  );
}

test('fingerprint rejects conflict replay, expired replay and a second insert', () => {
  for (const [index, step, decision] of [
    [1, 2, 'recovered'],
    [27, 2, 'recovered'],
    [1, 3, 'inserted'],
  ]) {
    reject(
      'fingerprint',
      'fingerprint-' + index,
      (row) => {
        row.steps[step - 1] = { decision, receipt: decision === 'inserted' ? step : 1 };
      },
      step,
    );
  }
});

test('recovery rejects fabricated responses and excess reads', () => {
  reject('recovery', 'recovery-1', { kind: 'conflict', reads: 1 });
  reject('recovery', 'recovery-2', { kind: 'pending', reads: 1 });
  reject('recovery', 'recovery-210', { kind: 'conflict', reads: 1 });
  reject('recovery', 'recovery-203', { reads: 4 });
});

test('budget rejects a changed intermediate balance and incorrect totals', () => {
  reject('budget', 'budget-1', (row) => row.steps[1].remaining++, 2);
  reject('budget', 'budget-1', { count: 4 });
  reject('budget', 'budget-1', { tickets: 2 });
});

test('manual rejects changed writes, decisions, executions and receipt owner', () => {
  for (const change of [
    { writes: 2 },
    { decisions: 2 },
    { executions: 0 },
    { binding: '(bound one two)' },
  ])
    reject('manual', 'manual-3', change);
});

test('renewal rejects stale approval, premature execution, skipped epochs and duplicates', () => {
  reject('renewal', 'renewal-2', { stage: 'approved' });
  reject('renewal', 'renewal-3', {
    stage: 'done',
    writes: 1,
    executions: 1,
    binding: '(bound one two)',
  });
  reject('renewal', 'renewal-2', { epoch: 3 });
  reject('renewal', 'renewal-4', { writes: 2 });
  reject('renewal', 'renewal-4', { executions: 2 });
});

test('limits rejects a changed hold, deadline, charge or execution count', () => {
  for (const change of [
    { phase: 'running' },
    { deadlineUnchanged: false },
    { used: 1 },
    { executions: 1 },
  ])
    reject('limits', 'limits-9', change);
});

test('retention rejects replay after redaction, reopening and a hidden duplicate', () => {
  reject(
    'retention',
    'retention-3',
    (row) => {
      row.outcomes = row.outcomes.map((o) => (o === 'unavailable' ? 'replayed' : o));
    },
    4,
  );
  reject('retention', 'retention-4', { state: 'fresh' });
  reject('retention', 'retention-6', { count: 1 });
});

test('failover rejects premature promotion and changed duplicate counts on either restore', () => {
  reject('failover', 'failover-1', { epoch: 2, outcomes: ['promoted'] }, 1);
  reject('failover', 'failover-12', { duplicates: 1 });
  reject('failover', 'failover-13', { duplicates: 0 });
});

test('report the first changed intermediate step even when the final state matches', () => {
  reject('postgres', 'unprotected-before-1', (row) => (row[1].trace[0].reply = 'busy'), 1);
  reject('paths', 'both-1', (row) => (row.steps[1].reply = 'acquired'), 2);
  reject('recovery', 'contention', (row) => (row.steps[49][1] = 'acquired'), 50);
  reject('adoption', 'package', (row) => row.steps[0].excludedFiles.push('verification'), 1);
});
