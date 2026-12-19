import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  cpSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(import.meta.url);
const { Pool } = require('pg');

test('I01-13 · public PostgreSQL adapter from a local npm tarball', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'i01-package-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  // A local incremental build may leave stale files in dist. Mirror a
  // release build without cleaning the developer's working directory.
  const build = join(temp, 'build');
  mkdirSync(build);
  for (const entry of [
    'src',
    'sql',
    'tsconfig.json',
    'tsconfig.build.json',
    'package.json',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    '.npmignore',
  ]) {
    cpSync(join(root, entry), join(build, entry), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(build, 'node_modules'), 'dir');
  const run = (cmd, args) =>
    execFileSync(cmd, args, {
      cwd: build,
      encoding: 'utf8',
      env: { ...process.env, npm_config_cache: join(temp, 'cache'), npm_config_offline: 'true' },
    });
  run('npm', ['run', 'build']);
  const [pack] = JSON.parse(
    run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp]),
  );
  assert.equal(pack.name, '@nestarc/idempotency');
  assert.equal(pack.version, require('../../../package.json').version);
  assert.ok(!pack.files.some((f) => /^(verification|src|test)\//.test(f.path)));
  assert.ok(!pack.files.some((f) => f.path.endsWith('.tsbuildinfo')));
  const hash = createHash('sha256')
    .update(readFileSync(join(temp, pack.filename)))
    .digest('hex');
  t.diagnostic('Tarball SHA-256 ' + hash);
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
  if (process.env.ACTIONS_DIR) {
    await verifyActions(consumer, storage, pool);
    t.diagnostic('Actions transaction rolled back, committed and replayed');
  }
  t.diagnostic(
    pack.name +
      ' ' +
      pack.version +
      ', ' +
      pack.files.length +
      ' packed files, two acquisitions and one host effect',
  );
});

// Run as part of complete.sh with the built Actions checkout. The host
// transaction outlives the guarded callback. No private Idempotency imports,
// token interception or pool substitutions are needed.
async function verifyActions(consumer, storage, pool) {
  const actions = createRequire(resolve(process.env.ACTIONS_DIR, 'package.json'));
  const { PostgresActionStore } = actions('@nestarc/actions/postgres');
  const host = new PostgresActionStore(pool);
  const { IdempotencyInterceptor, Idempotent, requireIdempotencyLease } =
    consumer('@nestarc/idempotency');
  const { Reflector } = consumer('@nestjs/core');
  const { ExecutionContextHost } = consumer('@nestjs/core/helpers/execution-context-host');
  const { firstValueFrom, defer } = consumer('rxjs');
  const interceptor = new IdempotencyInterceptor(new Reflector(), storage, {
    storage,
    scope: () => ['tenant-1', 'operator'],
    replayHeaders: false,
  });
  class Controller {
    submit() {}
  }
  const handler = Controller.prototype.submit;
  Idempotent()(
    Controller.prototype,
    'submit',
    Object.getOwnPropertyDescriptor(Controller.prototype, 'submit'),
  );
  let calls = 0;
  function submit(key, abort) {
    const req = {
      method: 'POST',
      originalUrl: '/submit',
      headers: { 'idempotency-key': key },
      body: { command: '456' },
    };
    const res = { statusCode: 201, status() {}, setHeader() {} };
    const context = new ExecutionContextHost([req, res], Controller, handler);
    return firstValueFrom(
      interceptor.intercept(context, {
        handle: () =>
          defer(() =>
            host.transaction('tenant-1', false, async (session) => {
              calls++;
              const result = await storage.withLeaseInTransaction(
                requireIdempotencyLease(req),
                session.tx,
                async (tx) => {
                  const { rows } = await tx.query(
                    `INSERT INTO host_effects(command) VALUES ('456')
                     RETURNING receipt, current_setting('nestarc.tenant_id') AS tenant`,
                  );
                  assert.equal(rows[0].tenant, 'tenant-1');
                  return rows[0];
                },
              );
              if (abort) throw new Error('host rejected');
              return result;
            }),
          ),
      }),
    );
  }
  const stored = async () =>
    (await pool.query("SELECT receipt FROM host_effects WHERE command='456'")).rows;
  await assert.rejects(submit('rollback', true), /host rejected/);
  assert.deepEqual(await stored(), []);
  const result = await submit('accepted', false);
  assert.deepEqual(await stored(), [{ receipt: result.receipt }]);
  assert.deepEqual(await submit('accepted', false), result);
  assert.equal(calls, 2);
}
