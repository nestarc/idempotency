import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, list, nat } from '../antt/projections.mjs';
const claims = [
  'no_duplicates',
  'incomplete_refused',
  'witness_required',
  'stale_refused',
  'nondecreasing',
  'stale_forever',
  'exact_promotion',
  'promotion_fences',
  'current_replay',
  'promote_and_retry',
  'unsafe_duplicate',
];
function project({ ops, epoch, duplicates, outcomes }) {
  return `Id (N × N × Seq Outcome)
 (monitor one ${list(ops)})
 (${nat(epoch)}, ${nat(duplicates)}, ${list(outcomes)})`;
}
export function verify(rows = []) {
  compare(
    [join(import.meta.dirname, 'Failover.antt')],
    claims,
    project,
    rows,
    rows.length
      ? [
          { ...rows[0], epoch: 2, outcomes: ['promoted'] },
          { ...rows.at(-2), duplicates: 1 },
          { ...rows.at(-1), duplicates: 0 },
        ]
      : [],
  );
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) verify();
