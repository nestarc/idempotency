import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAnTT } from '../antt/check.mjs';

const claims = [
  'conservation',
  'within_budget',
  'fixed_deadline',
  'terminal_forever',
  'lost_reply',
  'no_double_admit',
  'exhausted',
  'last_result',
  'deadline_rule',
  'at_deadline',
  'last_crash',
  'delayed_result',
  'manual_no_entries',
  'at_most_one_entry',
];

const interpreter = `
abbrev states : Budget → Seq Move → Seq Budget
states b [] = []
states b (m ∷ ms) = let x = advance b m in x ∷ states x ms

abbrev monitor : Budget → Seq Move → Seq Budget × N × N
monitor b ms = (states b ms, admissions b ms, entries b ms)
`;

function nat(n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0);
  return '(s '.repeat(n) + 'z' + ')'.repeat(n);
}

// Retain the only time comparison used by the state machine. Exact
// timestamps and the deadline's immutability are checked against SQL.
function project({ cap, events, count, tickets }, index) {
  const steps = events.map((e) => {
    if (e.operation === 'interrupt') return 'interrupt';
    assert.ok(['sweep', 'admit', 'settleRead'].includes(e.operation));
    const op = e.operation + (e.expired ? ' one' : ' z');
    if (e.operation !== 'settleRead') return op;
    return op + (['found', 'conflict'].includes(e.evidence) ? ' on' : ' off');
  });
  const observed = events.map((e) => {
    assert.ok(['ready', 'checking', 'solved', 'manual'].includes(e.phase));
    return 'budget ' + nat(e.remaining) + ' one ' + e.phase;
  });
  const name = 'case_' + (index + 1);
  const statement = `${name} : Id (Seq Budget × N × N)
    (monitor (budget ${nat(cap)} one ready) [ ${steps.join(', ')} ])
    ([ ${observed.join(', ')} ], ${nat(count)}, ${nat(tickets)})
${name} = refl\n`;
  return { name, statement };
}

export function verify(traces = []) {
  const cases = traces.map(project);
  const files = ['../fingerprint/Binding.antt', '../recovery/Recovery.antt', 'Budget.antt'];
  checkAnTT(
    files.map((f) => join(import.meta.dirname, f)),
    claims,
    cases,
    interpreter,
  );
  console.log(
    claims.length,
    'claims,',
    cases.length,
    'histories,',
    traces.reduce((n, t) => n + t.events.length, 0),
    'observations',
  );
  if (cases.length)
    console.log(
      'Equalities SHA-256',
      createHash('sha256')
        .update(cases.map((c) => c.statement).join('\n'))
        .digest('hex'),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verify();
