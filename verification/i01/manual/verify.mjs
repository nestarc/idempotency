import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAnTT } from '../antt/check.mjs';

const claims = [
  'at_most_one_effect',
  'immutable_receipt',
  'single_review',
  'stale_approval',
  'withdraw_and_reissue',
  'crash_stutters',
  'manual_conflict',
  'original_first',
  'manual_first',
  'closed_case',
];

const interpreter = `
abbrev monitor : Seq Op → Review × N × N × N
monitor ops =
    let x = review waiting valid fresh in
    (runReview x ops, writes x ops, decisions x ops, executions x ops)
`;

function project({ ops, stage, grant, binding, writes, decisions, executions }, i) {
  const name = 'case_' + (i + 1);
  const counts = [writes, decisions, executions].map((n) => {
    assert.ok([0, 1, 2].includes(n));
    return ['z', 'one', 'two'][n];
  });
  const statement = `${name} : Id (Review × N × N × N)
    (monitor ${ops.length ? '[ ' + ops.join(', ') + ' ]' : '[]'})
    (review ${stage} ${grant} ${binding}, ${counts.join(', ')})
${name} = refl\n`;
  return { name, statement };
}

export function verify(traces = []) {
  const cases = traces.map(project);
  const files = ['../fingerprint/Binding.antt', 'Review.antt'];
  checkAnTT(
    files.map((f) => join(import.meta.dirname, f)),
    claims,
    cases,
    interpreter,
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
