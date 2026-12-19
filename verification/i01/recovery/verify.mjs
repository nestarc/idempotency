import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAnTT } from '../antt/check.mjs';

const claims = [
  'no_access',
  'reads_bounded',
  'pending_without_evidence',
  'stop_revoked',
  'find_original',
  'detect_mismatch',
  'read_retained',
  'one_conflict',
  'busy_rounds',
  'repeated_interference',
];

function number(n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0);
  return '(s '.repeat(n) + 'z' + ')'.repeat(n);
}

function equality(name, type, input, output) {
  return {
    name,
    statement: `${name} : Id (${type})\n    (${input})\n    (${output})\n${name} = refl\n`,
  };
}

// One business key per trace. The first digest and charge ID are assigned
// independently from the observer's durable row. The output code and count
// come from the application, never from an evaluation of the AnTT model.
function project({ access, budget, submitted, probes, answer }, i) {
  const input = probes.map((probe) => {
    if (typeof probe === 'string') {
      assert.ok(['missing', 'unavailable', 'revoked'].includes(probe));
      return probe;
    }
    return 'visible ' + (probe.fingerprint === submitted ? 'one' : 'two') + ' one';
  });
  // The application calls a durable mismatch a conflict. A request-level
  // mismatch by itself is never an input to this decision.
  const kind = answer.kind === 'conflict' ? 'mismatch' : answer.kind;
  assert.ok(['found', 'pending', 'forbidden', 'mismatch'].includes(kind));
  if (kind === 'found') {
    const committed = probes.at(-1);
    assert.deepEqual(answer.result, committed.result);
  } else assert.equal(answer.result, undefined);
  return equality(
    'lookup_' + (i + 1),
    'Resolution × N',
    'poll ' +
      (access ? 'on' : 'off') +
      ' one ' +
      number(budget) +
      (input.length ? ' [ ' + input.join(', ') + ' ]' : ' []'),
    '(' + (kind === 'found' ? 'found one' : kind) + ', ' + number(answer.reads) + ')',
  );
}

export function verify(traces = [], rounds = []) {
  const checks = traces.map(project);
  if (rounds.length) {
    const log = rounds.map((r) => 'round ' + r.join(' '));
    checks.push(
      equality(
        'contention',
        'Seq Round',
        'races one ' + number(rounds.length) + ' one one two',
        '[ ' + log.join(', ') + ' ]',
      ),
    );
  }
  const root = import.meta.dirname;
  checkAnTT(
    [join(root, '../fingerprint/Binding.antt'), join(root, 'Recovery.antt')],
    claims,
    checks,
  );
  console.log(
    claims.length,
    'claims,',
    traces.length,
    'lookups,',
    rounds.length,
    'contested acquisitions',
  );
  if (checks.length)
    console.log(
      'Equality SHA-256',
      createHash('sha256')
        .update(checks.map((c) => c.statement).join('\n'))
        .digest('hex'),
    );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verify();
