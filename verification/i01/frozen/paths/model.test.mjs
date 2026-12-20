import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { reconstruct } from './model.mjs';

test('I01-4 / reconstruct all commands and observations with the I01-1 storage model', () => {
  const { inputs, expected } = reconstruct();
  assert.equal(inputs.length, 1132);
  assert.equal(
    expected.reduce((count, row) => count + row.steps.length, 0),
    14260,
  );
  assert.equal(
    createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
    '2ece5032e48bccf603f777e525de860950bd624d9a3804755b1eb8668d5cf748',
  );

  for (const [name, rows] of Object.entries({ inputs, expected })) {
    const file = new URL(name + '.jsonl', import.meta.url);
    const lines = readFileSync(file, 'utf8').split('\n');
    assert.equal(lines.pop(), '', name + ' must end in LF');
    assert.equal(lines.length, rows.length);
    rows.forEach((row, i) => assert.equal(lines[i], JSON.stringify(row), name + ' ' + row.key));
  }
});
