import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAnTT } from '../antt/check.mjs';

const claims = [
  'refuse_invalid',
  'bind_first',
  'recover_matching',
  'block_mismatch',
  'binding_stable',
  'single_insert',
  'after_response_expiry',
  'serialized_pair',
];

const interpreter = `
abbrev outcomes : Binding → Seq Proposal → Seq Decision × Binding
outcomes b [] = ([], b)
outcomes b (x ∷ xs) =
    let y = submit b x in
    let zs = outcomes y.0 xs in (y.1 ∷ zs.0, zs.1)
`;

// Renumber only opaque identifiers. No SQL decisions enter the left side.
// The trial captures the locked lease at the last check, so only its
// visibility and token matter to 'live'. Use one tick and omit the unused cached payload.
function equality({ trials, saved }, index) {
  function names(ids) {
    const values = [...new Set(ids)];
    return (value) => {
      const i = values.indexOf(value);
      assert.ok(value && i >= 0, 'Foreign identifier in database response');
      return '(s '.repeat(i + 1) + 'z' + ')'.repeat(i + 1);
    };
  }
  const token = names(trials.map((t) => t.token));
  const fp = names(trials.map((t) => t.fingerprint));
  const receipt = names(trials.map((t) => t.candidate.chargeId));
  const input = trials.map((t) => {
    const l = t.lease;
    let slot = 'vacant z';
    if (l?.live) {
      assert.ok(['PROCESSING', 'COMPLETED'].includes(l.status));
      slot =
        l.status === 'PROCESSING'
          ? 'processing ' + token(l.token) + ' z'
          : 'cached ' + token(l.token) + ' z z';
    }
    return (
      'propose (' +
      slot +
      ') ' +
      token(t.token) +
      ' ' +
      fp(t.fingerprint) +
      ' ' +
      receipt(t.candidate.chargeId)
    );
  });
  const output = trials.map((t) => {
    assert.ok(['refused', 'conflict', 'recovered', 'inserted'].includes(t.decision));
    return t.result ? t.decision + ' ' + receipt(t.result.chargeId) : t.decision;
  });
  const final = 'bound ' + fp(saved.fingerprint) + ' ' + receipt(saved.result.chargeId);
  const name = 'postgres_' + (index + 1);
  return {
    name,
    statement:
      name +
      ' : Id (Seq Decision × Binding)\n  (outcomes fresh [ ' +
      input.join(', ') +
      ' ])\n  ([ ' +
      output.join(', ') +
      ' ], ' +
      final +
      ')\n' +
      name +
      ' = refl\n',
  };
}

export function verify(histories = []) {
  const paths = histories.map(equality);
  checkAnTT([join(import.meta.dirname, 'Binding.antt')], claims, paths, interpreter);
  console.log(
    claims.length,
    'claims,',
    paths.length,
    'PostgreSQL histories,',
    histories.reduce((s, h) => s + h.trials.length, 0),
    'business decisions',
  );
  if (paths.length)
    console.log(
      'Normalized equalities SHA-256',
      createHash('sha256')
        .update(paths.map((p) => p.statement).join('\n'))
        .digest('hex'),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verify();
