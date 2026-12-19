import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkAnTT } from './check.mjs';

export function nat(n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0);
  return ['z', 'one', 'two'][n] ?? '(s '.repeat(n) + 'z' + ')'.repeat(n);
}
export function list(ops) {
  return ops.length ? '[ ' + ops.join(', ') + ' ]' : '[]';
}

// Compare concrete SQL observations by definitional equality. A negative
// control must fail on its own witness, never on a project or CLI error.
export function compare(libraries, claims, project, traces = [], controls = []) {
  function run(rows) {
    const cases = rows.map((row, i) => {
      const name = 'case_' + (i + 1);
      return { name, statement: name + ' : ' + project(row) + '\n' + name + ' = refl\n' };
    });
    checkAnTT(libraries, claims, cases);
    if (cases.length)
      console.log(
        'Equalities SHA-256',
        createHash('sha256')
          .update(cases.map((c) => c.statement).join('\n'))
          .digest('hex'),
      );
  }
  run(traces);
  for (const bad of controls) assert.throws(() => run([bad]), /TypeMismatch: in .case_1./);
  console.log(
    claims.length,
    'claims,',
    traces.length,
    'projections,',
    controls.length,
    'negative controls',
  );
}
