import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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
  const root = import.meta.dirname;
  const temp = mkdtempSync(join(tmpdir(), 'i01-5-'));
  function run(tool, args) {
    const bin = process.env.ANTT_BIN_DIR ? resolve(process.env.ANTT_BIN_DIR, tool) : tool;
    const r = spawnSync(bin, args, { cwd: temp, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(tool + ' failed\n' + r.stdout + r.stderr);
    return r;
  }
  try {
    mkdirSync(join(temp, 'src'));
    copyFileSync(join(root, '../antt/antt-project.json'), join(temp, 'antt-project.json'));
    const source = ['../antt/src/Lib.antt', 'Binding.antt'].map((f) =>
      readFileSync(join(root, f), 'utf8'),
    );
    if (paths.length) source.push(interpreter, ...paths.map((c) => c.statement));
    writeFileSync(join(temp, 'src/Lib.antt'), source.join('\n'));
    const checked = run('antt', ['check', '--no-cache', 'src']);
    const summary = checked.stdout + checked.stderr;
    assert.match(summary, /\b0 rejected, 0 with holes\b/, summary);
    console.log(summary.split('\n')[0]);
    writeFileSync(
      join(temp, 'binding.core.antt'),
      run('antt', ['print', '--no-cache', 'src/Lib.antt']).stdout,
    );
    const show = [...claims, ...paths.map((c) => c.name)].flatMap((n) => ['--show', 'i01.' + n]);
    const kernel = process.platform === 'linux' ? 'both' : 'new';
    const result = run('antt-core', ['--kernel', kernel, ...show, 'binding.core.antt']);
    console.log((result.stdout + result.stderr).split('\n\n')[0]);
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
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verify();
