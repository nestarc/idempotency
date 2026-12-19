import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(import.meta.url);
const { Pool } = require('pg');

test('I01-13 · public PostgreSQL adapter from a local npm tarball', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'i01-package-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const run = (cmd, args) =>
    execFileSync(cmd, args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, npm_config_cache: join(temp, 'cache'), npm_config_offline: 'true' },
    });
  run('npm', ['run', 'build']);
  const [pack] = JSON.parse(
    run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp]),
  );
  assert.equal(pack.name, '@nestarc/idempotency');
  assert.equal(pack.version, '1.1.0');
  assert.ok(!pack.files.some((f) => /^(verification|src|test)\//.test(f.path)));
  const modules = join(temp, 'node_modules');
  const target = join(modules, pack.name);
  mkdirSync(target, { recursive: true });
  run('tar', ['-xzf', join(temp, pack.filename), '-C', target, '--strip-components', '1']);
  // Reuse installed peers. Only the library under test comes from the tarball.
  for (const peer of ['@nestjs', 'pg', 'rxjs', 'reflect-metadata'])
    symlinkSync(join(root, 'node_modules', peer), join(modules, peer), 'dir');
  const consumer = createRequire(join(temp, 'consumer.cjs'));
  assert.equal(
    consumer.resolve(pack.name + '/postgres'),
    realpathSync(join(target, 'dist/postgres.js')),
  );
  const { PostgresStorage, PostgresSweepService } = consumer(pack.name + '/postgres');
  assert.equal(typeof consumer(pack.name).IdempotencyInterceptor, 'function');
  assert.equal(typeof PostgresSweepService, 'function');
  assert.ok(process.env.TEST_DATABASE_URL, 'Use the disposable PostgreSQL runner');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  t.after(() => pool.end());
  await PostgresStorage.createSchema(pool);
  const storage = new PostgresStorage({ pool });
  const key = 'example-tenant:charge:123';
  const a = await storage.create(key, 'same', 1);
  assert.ok(a.acquired);
  assert.equal((await storage.create(key, 'same', 60)).acquired, false);
  await pool.query(
    `SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))+0.01)
    FROM idempotency_records WHERE key=$1`,
    [key],
  );
  const b = await storage.create(key, 'same', 60);
  assert.ok(b.acquired && b.token !== a.token);
  const response = { statusCode: 201, body: 'stored body' };
  assert.equal(await storage.complete(key, a.token, response, 60), 'stale');
  assert.equal(await storage.delete(key, a.token), 'stale');
  assert.equal(await storage.complete(key, b.token, response, 60), 'ok');
  const current = await storage.get(key);
  assert.equal(current.token, b.token);
  assert.equal(current.responseBody, response.body);
  assert.equal(current.status, 'COMPLETED');

  // Distinct transport keys can both be acquired. A host-owned table
  // supplies the business invariant independently of request storage.
  await pool.query(
    'CREATE TABLE host_effects (command text PRIMARY KEY, receipt uuid DEFAULT gen_random_uuid())',
  );
  const receipt = async () =>
    pool.query(`INSERT INTO host_effects(command) VALUES('123')
    ON CONFLICT DO NOTHING RETURNING receipt`);
  const claims = await Promise.all(
    ['attempt-1', 'attempt-2'].map((raw) => storage.create(raw, 'same', 60)),
  );
  assert.ok(claims.every((c) => c.acquired));
  const writes = await Promise.all([receipt(), receipt()]);
  assert.equal(writes[0].rowCount + writes[1].rowCount, 1);
  assert.equal(
    (await pool.query('SELECT receipt FROM host_effects')).rows[0].receipt,
    writes.flatMap((r) => r.rows)[0].receipt,
  );
  t.diagnostic(
    pack.name +
      ' ' +
      pack.version +
      ', ' +
      pack.files.length +
      ' packed files, two acquisitions and one host effect',
  );
});
