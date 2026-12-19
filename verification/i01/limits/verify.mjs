import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, list, nat } from '../antt/projections.mjs';
const claims = [
  'conservation',
  'renewals_bounded',
  'fixed_deadline',
  'timeout_holds',
  'exhausted_holds',
  'terminal_forever',
  'at_most_one_execution',
  'last_execution',
];
// The test compares the full PostgreSQL timestamp before abstracting it.
function project({ cap, moves, remaining, phase, used, executions, deadline = 1 }) {
  return `Id (N × N × Phase × N × N)
 (monitor (limits ${nat(cap)} one running) ${list(moves)})
 (${nat(remaining)}, ${nat(deadline)}, ${phase}, ${nat(used)}, ${nat(executions)})`;
}
export function verify(rows = []) {
  const r = rows.find((x) => x.phase === 'heldDeadline');
  compare(
    [join(import.meta.dirname, 'Limits.antt')],
    claims,
    project,
    rows,
    r
      ? [
          { ...r, phase: 'running' },
          { ...r, deadline: 2 },
          { ...r, used: r.used + 1 },
          { ...r, executions: 1 },
        ]
      : [],
  );
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) verify();
