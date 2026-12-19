import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Check the unchanged I01-3 library, optional extensions and concrete
// equalities as a single temporary AnTT project, without a proof cache.
export function checkAnTT(libraries, claims, paths, interpreter = '') {
  const temp = mkdtempSync(join(tmpdir(), 'i01-check-'));
  function run(tool, args) {
    const bin = process.env.ANTT_BIN_DIR ? resolve(process.env.ANTT_BIN_DIR, tool) : tool;
    const r = spawnSync(bin, args, { cwd: temp, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(tool + ' failed\n' + r.stdout + r.stderr);
    return r;
  }
  try {
    mkdirSync(join(temp, 'src'));
    copyFileSync(join(import.meta.dirname, 'antt-project.json'), join(temp, 'antt-project.json'));
    const source = [join(import.meta.dirname, 'src/Lib.antt'), ...libraries].map((f) =>
      readFileSync(f, 'utf8'),
    );
    if (paths.length) source.push(interpreter, ...paths.map((c) => c.statement));
    writeFileSync(join(temp, 'src/Lib.antt'), source.join('\n'));
    const checked = run('antt', ['check', '--no-cache', 'src']);
    const summary = checked.stdout + checked.stderr;
    assert.match(summary, /\b0 rejected, 0 with holes\b/, summary);
    console.log(summary.split('\n')[0]);
    writeFileSync(
      join(temp, 'checked.core.antt'),
      run('antt', ['print', '--no-cache', 'src/Lib.antt']).stdout,
    );
    const show = [...claims, ...paths.map((c) => c.name)].flatMap((n) => ['--show', 'i01.' + n]);
    const kernel = process.platform === 'linux' ? 'both' : 'new';
    const result = run('antt-core', ['--kernel', kernel, ...show, 'checked.core.antt']);
    console.log((result.stdout + result.stderr).split('\n\n')[0]);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
