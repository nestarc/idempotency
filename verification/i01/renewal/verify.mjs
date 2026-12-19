import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAnTT } from '../antt/check.mjs';

const claims = [
  'at_most_one_effect',
  'immutable_receipt',
  'terminal_forever',
  'at_most_one_execution',
  'stale_inert',
  'stale_forever',
  'progress_fresh',
  'progress_matching',
];
function nat(n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0);
  return ['z', 'one', 'two'][n] ?? '(s '.repeat(n) + 'z' + ')'.repeat(n);
}
function project({ ops, epoch, stage, binding, writes, executions }, index) {
  const terms = ops.map(([event, value]) => {
    assert.ok(['invalidate', 'approve', 'renew', 'executeAt', 'original', 'crash'].includes(event));
    return event === 'crash' ? event : event + ' ' + nat(value);
  });
  assert.ok(['pending', 'approved', 'invalid', 'done'].includes(stage));
  assert.ok(['fresh', '(bound one one)', '(bound one two)', '(bound two one)'].includes(binding));
  const name = 'case_' + (index + 1);
  const statement = `${name} : Id (N × Stage × Binding × N × N)
    (monitor (renewal one pending fresh) ${terms.length ? '[ ' + terms.join(', ') + ' ]' : '[]'})
    (${nat(epoch)}, ${stage}, ${binding}, ${nat(writes)}, ${nat(executions)})
${name} = refl\n`;
  return { name, statement };
}

export function verify(traces = []) {
  const cases = traces.map(project);
  const files = ['../fingerprint/Binding.antt', 'Renewal.antt'];
  checkAnTT(
    files.map((f) => join(import.meta.dirname, f)),
    claims,
    cases,
  );
  console.log(claims.length, 'claims,', cases.length, 'PostgreSQL projections');
  if (cases.length)
    console.log(
      'Equalities SHA-256',
      createHash('sha256')
        .update(cases.map((c) => c.statement).join('\n'))
        .digest('hex'),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verify();
