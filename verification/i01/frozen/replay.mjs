import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const stages = [
  'postgres',
  'paths',
  'fingerprint',
  'recovery',
  'budget',
  'manual',
  'renewal',
  'limits',
  'retention',
  'failover',
  'adoption',
];

const read = (file) => readFileSync(new URL(file, import.meta.url));
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');

export function manifest(text) {
  const files = stages.flatMap((stage) =>
    ['inputs', 'expected'].map((key) => stage + '/' + key + '.jsonl'),
  );
  const lines = text.split('\n');
  assert.equal(lines.pop(), '', 'SHA256SUMS final LF');
  assert.equal(lines.length, files.length, 'SHA256SUMS file count');
  return new Map(
    lines.map((line, i) => {
      const digest = line.slice(0, 64);
      assert.match(digest, /^[a-f0-9]{64}$/);
      assert.equal(line.slice(64), '  ' + files[i], 'SHA256SUMS path ' + (i + 1));
      return [files[i], digest];
    }),
  );
}

export function decode(bytes, pin, file) {
  assert.equal(sha256(bytes), pin, file + ' SHA-256');
  const lines = bytes.toString('utf8').split('\n');
  assert.equal(lines.pop(), '', file + ' final LF');
  assert.ok(lines.length, file + ' empty');
  const rows = lines.map((line) => JSON.parse(line));
  assert.equal(sha256(jsonl(rows)), pin, file + ' stable JSON encoding');
  return rows;
}

export function load(stage) {
  assert.ok(stages.includes(stage), 'Unknown I01 stage');
  const pins = manifest(read('SHA256SUMS').toString('utf8'));
  function rows(name) {
    const file = stage + '/' + name + '.jsonl';
    return decode(read(file), pins.get(file), file);
  }
  const inputs = rows('inputs');
  const expected = rows('expected');
  validateKeys(stage, inputs, expected);
  return { inputs, expected };
}

export function validateKeys(stage, inputs, expected) {
  assert.equal(inputs.length, expected.length, stage + ' row count');
  const keys = new Set();
  for (const [i, input] of inputs.entries()) {
    const { key } = input;
    assert.ok(
      typeof key === 'string' && key.length && !keys.has(key),
      stage + ' duplicate or missing key ' + key,
    );
    keys.add(key);
    assert.equal(
      stage === 'postgres' ? expected[i][0] : expected[i].key,
      key,
      stage + ' row ' + (i + 1),
    );
  }
}

// Compare ordered inputs as well as outputs. Prefixes may have identical
// final states even though an earlier response or receipt was wrong.
export function compare(stage, pinned, inputs, actual) {
  assert.equal(inputs.length, pinned.inputs.length, stage + ' input count');
  assert.equal(actual.length, pinned.expected.length, stage + ' observation count');
  for (const [i, input] of inputs.entries()) {
    const label = stage + '/' + pinned.inputs[i].key;
    assert.deepEqual(input, pinned.inputs[i], label + ' inputs');
    const row = actual[i];
    const expected = pinned.expected[i];
    const steps = stage === 'postgres' ? row[1].trace : (row.steps ?? row.outcomes);
    const target = stage === 'postgres' ? expected[1].trace : (expected.steps ?? expected.outcomes);
    if (target) {
      assert.ok(Array.isArray(steps), label + ' missing steps');
      assert.equal(steps.length, target.length, label + ' step count');
      for (const [j, step] of target.entries()) {
        assert.deepEqual(steps[j], step, label + ' step ' + (j + 1));
      }
    }
    assert.deepEqual(row, expected, label + ' observation');
  }
}

// Re-read the sealed inputs after execution so runtime mutations cannot
// silently modify the reference. Evidence output is always create-only.
export function check(stage, inputs, actual) {
  const pinned = load(stage);
  compare(stage, pinned, inputs, actual);
  const observed = jsonl(actual);
  const digest = sha256(observed);
  assert.equal(digest, sha256(jsonl(pinned.expected)), stage + ' observed SHA-256');
  console.log(stage, actual.length, 'matched rows, observed SHA-256', digest);
  if (process.env.I01_OUTPUT_DIR) {
    writeFileSync(join(process.env.I01_OUTPUT_DIR, stage + '.observed.jsonl'), observed, {
      flag: 'wx',
    });
  }
}
