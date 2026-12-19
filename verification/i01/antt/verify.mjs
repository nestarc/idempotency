import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { paths, policies, postgresDigest } from './paths.mjs';

const project = import.meta.dirname;
const args = process.argv.slice(2);
assert.ok(
  !args.length || (args.length === 1 && args[0] === '--postgres'),
  'Usage: node verification/i01/antt/verify.mjs [--postgres]',
);

function run(tool, args, cwd, status = 0) {
  const bin =
    process.env.ANTT_BIN_DIR && tool.startsWith('antt')
      ? resolve(process.env.ANTT_BIN_DIR, tool)
      : tool;
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== status)
    throw new Error(
      tool +
        ' exited with ' +
        (result.status ?? result.signal) +
        '\n' +
        result.stdout +
        result.stderr,
    );
  return result;
}

const claims = [
  'expires',
  'retired_forever',
  'after_expiry',
  'stale_complete',
  'stale_delete',
  'expiry_is_final',
  'authorized_write',
  'retired_denied',
  'commit_saves',
  'retained',
  'no_second_commit',
  'same_receipt',
  'retry_and_cache',
  'normal_commit',
];
const examples = [
  'example_normal',
  'example_takeover',
  'guarded_late',
  'guarded_handoff',
  'example_without_owner',
  'example_without_key',
  'example_without_both',
];

const check = ['check', '--no-cache', 'src'];
const temp = mkdtempSync(join(tmpdir(), 'idempotency-i01-3-'));
const file = join(temp, 'src/Lib.antt');

// Change only the policy used by the two concrete expectations. Require a
// type mismatch at exactly the affected witness, never a generic CLI failure.
function removeGuard(source, policy, failures) {
  let copy = source;
  for (const name of ['late', 'handoff']) {
    const original = '(' + name + ' both)';
    assert.equal(copy.split(original).length, 2);
    copy = copy.replace(original, '(' + name + ' (' + policies[policy] + '))');
  }
  writeFileSync(file, copy);
  const { stdout, stderr } = run('antt', check, temp, 1);
  const errors = [...(stdout + stderr).matchAll(/TypeMismatch: in `([^`]+)`/g)]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(errors, failures, stdout + stderr);
  console.log(policy + ' rejected ' + errors.join(', '));
}

try {
  const source = readFileSync(join(project, 'src/Lib.antt'), 'utf8');
  const checks = paths();
  assert.equal(checks.length, 48);
  mkdirSync(join(temp, 'src'));
  copyFileSync(join(project, 'antt-project.json'), join(temp, 'antt-project.json'));
  writeFileSync(file, source + '\n' + checks.map((c) => c.statement).join('\n'));
  const report = run('antt', check, temp);
  process.stdout.write(report.stdout + report.stderr);

  const core = run('antt', ['print', '--no-cache', 'src/Lib.antt'], temp).stdout;
  const out = join(temp, 'i01.core.antt');
  writeFileSync(out, core);
  const kernel = process.platform === 'linux' ? 'both' : 'new';
  const names = [...claims, ...examples, ...checks.map((c) => c.name)];
  const selected = names.flatMap((name) => ['--show', 'i01.' + name]);
  const verified = run('antt-core', ['--kernel', kernel, ...selected, out], temp);
  console.log((verified.stdout + verified.stderr).split('\n\n')[0]);
  console.log('Core SHA-256', createHash('sha256').update(core).digest('hex'));
  console.log(
    claims.length,
    'named claims,',
    examples.length,
    'witnesses,',
    checks.length,
    'trace equalities checked',
  );

  removeGuard(source, 'key', ['guarded_late']);
  removeGuard(source, 'owner', ['guarded_handoff']);
  removeGuard(source, 'unprotected', ['guarded_handoff', 'guarded_late']);

  if (args.includes('--postgres')) {
    const db = run('sh', ['verification/i01/postgres/run.sh'], resolve(project, '../../..'));
    process.stdout.write(db.stdout + db.stderr);
    const digests = [...(db.stdout + db.stderr).matchAll(/Normalized SHA-256 ([a-f0-9]{64})/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(digests, [postgresDigest]);
    console.log('Fresh PostgreSQL digest matched I01-2 and the reference model.');
  } else {
    console.log('Matched the recorded I01-2 digest. Use --postgres to repeat the database run.');
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
