import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const declarations = {
  both: 'protectedPaths',
  owner: 'ownerPaths',
  key: 'keyPaths',
  unprotected: 'tokenPaths',
};

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// AnTT prints constructor applications in parentheses and sequences with ∷.
// Decode only data. Nothing in the printed term is evaluated as JavaScript.
function decode(text) {
  const parts = text.match(/\[\]|[A-Za-z]+|\S/gu) ?? [];
  let i = 0;
  function take(tag) {
    assert.equal(parts[i++], tag, 'Unexpected AnTT token at ' + i + ', expected ' + tag);
  }
  function value() {
    const head = parts[i++];
    if (head === 'z') return 0;
    if (head !== '(') {
      assert.match(head, /^[A-Za-z]+$/);
      return head;
    }
    const tag = parts[i++];
    const args = [];
    while (parts[i] !== ')') args.push(value());
    take(')');
    if (tag === 's') {
      assert.equal(args.length, 1);
      assert.ok(Number.isInteger(args[0]));
      return args[0] + 1;
    }
    if (tag === 'storage' || tag === 'call') {
      assert.equal(args.length, 1);
      return args[0];
    }
    return [tag, ...args];
  }
  const paths = [];
  while (parts[i] !== '[]') {
    take('(');
    const steps = [];
    const writers = [];
    while (parts[i] !== '[]') {
      take('sample');
      const op = value(),
        event = value(),
        reply = value(),
        lease = value(),
        book = value();
      assert.ok(Array.isArray(event) && Array.isArray(lease));
      if (reply[0] === 'wrote') writers.push(reply[1]);
      // Positive lifetimes are encoded as n-1 in the proof. Wait uses n directly.
      if (['create', 'complete'].includes(event[0])) event[event.length - 1]++;
      if (lease[0] !== 'vacant') lease[lease.length - 1]++;
      steps.push({ op, event, reply, lease, book, writers: [...writers] });
      take('∷');
    }
    take('[]');
    take(')');
    take('∷');
    paths.push(steps);
  }
  take('[]');
  assert.equal(i, parts.length);
  return paths;
}

// Independent coverage check. Each pair of pause points leaves three queues
// of lengths a, b, 2. Count their order-preserving interleavings.
function checkCoverage(paths) {
  const commands = paths.map((path) => path.map((step) => step.op));
  const counts = new Map();
  for (const ops of commands) {
    const split = ops.indexOf('claimC');
    const tail = ops.slice(split + 1);
    const cuts = ['A', 'B'].map((id) => {
      const actions = tail
        .filter((op) => op.endsWith(id))
        .map((op) => op.slice(0, -1))
        .join(' ');
      const cut = { 'use end': 'early', end: 'written', '': 'answered', error: 'failed' }[actions];
      assert.ok(cut, 'Invalid queue ' + actions);
      return cut;
    });
    const prefix = (id, cut) =>
      cut === 'answered' ? ['use' + id, 'end' + id] : cut === 'written' ? ['use' + id] : [];
    assert.deepEqual(ops.slice(0, split + 1), [
      'claimA',
      ...prefix('A', cuts[0]),
      'probeB',
      'expire',
      'claimB',
      ...prefix('B', cuts[1]),
      'probeC',
      'expire',
      'claimC',
    ]);
    assert.ok(tail.every((op) => /^(use|end|error)[ABC]$/.test(op)));
    assert.deepEqual(
      tail.filter((op) => op.endsWith('C')),
      ['useC', 'endC'],
    );
    const pair = cuts.join('/');
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  assert.equal(new Set(commands.map((ops) => ops.join(' '))).size, paths.length);
  const factorial = [1, 1, 2, 6, 24, 120, 720];
  const sizes = { early: 2, written: 1, answered: 0, failed: 1 };
  for (const [first, a] of Object.entries(sizes)) {
    for (const [second, b] of Object.entries(sizes)) {
      assert.equal(
        counts.get(first + '/' + second),
        factorial[a + b + 2] / (factorial[a] * factorial[b] * 2),
      );
    }
  }
  assert.equal(paths.length, 283);
  return commands;
}

export function generate() {
  const temp = mkdtempSync(join(tmpdir(), 'i01-4-'));
  function run(name, args) {
    const exe = process.env.ANTT_BIN_DIR ? resolve(process.env.ANTT_BIN_DIR, name) : name;
    const result = spawnSync(exe, args, {
      cwd: temp,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(name + ' failed: ' + result.stderr + result.stdout.slice(0, 2000));
    return result.stdout;
  }
  try {
    const root = import.meta.dirname;
    mkdirSync(join(temp, 'src'));
    copyFileSync(join(root, '../antt/antt-project.json'), join(temp, 'antt-project.json'));
    const source = ['../antt/src/Lib.antt', 'Paths.antt']
      .map((f) => readFileSync(join(root, f), 'utf8'))
      .join('\n');
    writeFileSync(join(temp, 'src/Lib.antt'), source);
    run('antt', ['check', '--no-cache', 'src']);
    writeFileSync(
      join(temp, 'paths.core.antt'),
      run('antt', ['print', '--no-cache', 'src/Lib.antt']),
    );
    const kernel = process.platform === 'linux' ? 'both' : 'new';
    const show = Object.values(declarations).flatMap((name) => ['--show', 'i01.' + name]);
    const report = run('antt-core', ['--kernel', kernel, ...show, 'paths.core.antt']);
    console.log(report.split('\n\n')[0]);

    const cases = [];
    let order;
    for (const [policy, name] of Object.entries(declarations)) {
      const paths = decode(run('antt', ['nf', '--whole', '--no-cache', 'src/Lib.antt', name]));
      const commands = checkCoverage(paths);
      order ??= commands;
      assert.deepEqual(commands, order);
      paths.forEach((steps, i) => cases.push({ key: policy + '-' + (i + 1), policy, steps }));
    }
    return cases;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cases = generate();
  console.log(
    cases.length,
    'runs,',
    cases.reduce((sum, c) => sum + c.steps.length, 0),
    'observations',
  );
  console.log('AnTT trace SHA-256', digest(cases));
  if (process.argv[2]) {
    const selected = cases.find((c) => c.key === process.argv[2]);
    assert.ok(selected, 'Expected a path ID such as both-223');
    for (const step of selected.steps) console.log(JSON.stringify(step));
  }
}
