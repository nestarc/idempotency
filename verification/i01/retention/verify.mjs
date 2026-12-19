import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, list, nat } from '../antt/projections.mjs';
const claims = [
  'compact_match',
  'compact_mismatch',
  'no_resurrection',
  'no_second_insert',
  'redaction_persists',
  'at_most_one_effect',
  'unsafe_duplicate',
];
function project({ ops, outcomes, state, count }) {
  return `Id (Retention × N × Seq Outcome)
 (monitor ${list(ops)})
 (${state}, ${nat(count)}, ${list(outcomes)})`;
}
export function verify(rows = []) {
  const match = rows.find((r) => r.outcomes.includes('unavailable'));
  const closed = rows.find((r) => r.state === 'closed');
  const unsafe = rows.find((r) => r.count === 2);
  compare(
    [join(import.meta.dirname, 'Retention.antt')],
    claims,
    project,
    rows,
    rows.length
      ? [
          { ...match, outcomes: match.outcomes.map((x) => (x === 'unavailable' ? 'replayed' : x)) },
          { ...closed, state: 'fresh' },
          { ...unsafe, count: 1 },
        ]
      : [],
  );
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) verify();
