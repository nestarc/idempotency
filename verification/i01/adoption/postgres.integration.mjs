import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  cpSync,
  existsSync,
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
import { load, check } from '../frozen/replay.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(import.meta.url);
const { Pool } = require('pg');

// The fixture records the public assertions below. UUIDs and machine-specific
// paths are compared by identity, never by copying values from a previous run.
async function replay({ key, ops }, commands) {
  assert.deepEqual([...ops].sort(), Object.keys(commands).sort(), key);
  const steps = [];
  for (const op of ops) steps.push({ op, ...(await commands[op]()) });
  return { key, steps };
}

test('I01-13 · public PostgreSQL adapter from a local npm tarball', async (t) => {
  const { inputs } = load('adoption');
  const [bundle, takeover, business, actions] = inputs;
  assert.deepEqual(
    inputs.map((row) => row.key),
    ['package', 'takeover', 'business', 'actions'],
  );
  const actionsDir = resolve(process.env.ACTIONS_DIR || join(root, '../actions'));
  assert.ok(
    existsSync(join(actionsDir, 'package.json')) &&
      existsSync(join(actionsDir, 'dist/postgres/index.js')),
    'Build the sibling Actions checkout or set ACTIONS_DIR to a built checkout: ' + actionsDir,
  );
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
  let pack, consumer;
  const installed = await replay(bundle, {
    pack() {
      run('npm', ['run', 'build']);
      [pack] = JSON.parse(
        run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp]),
      );
      const versionMatches = pack.version === require('../../../package.json').version;
      const excludedFiles = pack.files
        .map((f) => f.path)
        .filter(
          (path) => /^(verification|src|tests?)\//.test(path) || path.endsWith('.tsbuildinfo'),
        );
      assert.equal(pack.name, '@nestarc/idempotency');
      assert.ok(versionMatches);
      assert.deepEqual(excludedFiles, []);
      const hash = createHash('sha256')
        .update(readFileSync(join(temp, pack.filename)))
        .digest('hex');
      t.diagnostic('Tarball SHA-256 ' + hash);
      return { name: pack.name, versionMatches, excludedFiles };
    },
    import() {
      const modules = join(temp, 'node_modules');
      const target = join(modules, pack.name);
      mkdirSync(target, { recursive: true });
      run('tar', ['-xzf', join(temp, pack.filename), '-C', target, '--strip-components', '1']);
      // Reuse installed peers. Only the library under test comes from the tarball.
      for (const peer of ['@nestjs', 'pg', 'rxjs', 'reflect-metadata'])
        symlinkSync(join(root, 'node_modules', peer), join(modules, peer), 'dir');
      consumer = createRequire(join(temp, 'consumer.cjs'));
      const localPostgres =
        consumer.resolve(pack.name + '/postgres') ===
        realpathSync(join(target, 'dist/postgres.js'));
      assert.ok(localPostgres);
      const interceptor = typeof consumer(pack.name).IdempotencyInterceptor;
      const sweep = typeof consumer(pack.name + '/postgres').PostgresSweepService;
      assert.equal(interceptor, 'function');
      assert.equal(sweep, 'function');
      return { localPostgres, interceptor, sweep };
    },
  });
  const { PostgresStorage } = consumer(pack.name + '/postgres');
  assert.ok(process.env.TEST_DATABASE_URL, 'Use the disposable PostgreSQL runner');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  t.after(() => pool.end());
  await PostgresStorage.createSchema(pool);
  const storage = new PostgresStorage({ pool });
  const key = 'example-tenant:charge:123';
  const response = { statusCode: 201, body: 'stored body' };
  let a, b;
  const leases = await replay(takeover, {
    async claimA() {
      a = await storage.create(key, 'same', 1);
      assert.ok(a.acquired);
      return { acquired: a.acquired };
    },
    async probe() {
      const { acquired } = await storage.create(key, 'same', 60);
      assert.equal(acquired, false);
      return { acquired };
    },
    async expire() {
      await pool.query(
        `SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))+0.01)
         FROM idempotency_records WHERE key=$1`,
        [key],
      );
      return { visible: (await storage.get(key)) !== null };
    },
    async claimB() {
      b = await storage.create(key, 'same', 60);
      assert.ok(b.acquired && b.token !== a.token);
      return { acquired: b.acquired, fresh: b.token !== a.token };
    },
    async completeA() {
      const reply = await storage.complete(key, a.token, response, 60);
      assert.equal(reply, 'stale');
      return { reply };
    },
    async deleteA() {
      const reply = await storage.delete(key, a.token);
      assert.equal(reply, 'stale');
      return { reply };
    },
    async completeB() {
      const reply = await storage.complete(key, b.token, response, 60);
      assert.equal(reply, 'ok');
      return { reply };
    },
    async get() {
      const current = await storage.get(key);
      assert.equal(current.token, b.token);
      assert.equal(current.responseBody, response.body);
      assert.equal(current.status, 'COMPLETED');
      return {
        tokenMatches: current.token === b.token,
        body: current.responseBody,
        status: current.status,
      };
    },
  });

  // Distinct transport keys can both be acquired. A host-owned table
  // supplies the business invariant independently of request storage.
  await pool.query(
    'CREATE TABLE host_effects (command text PRIMARY KEY, receipt uuid DEFAULT gen_random_uuid())',
  );
  const receipt = async () =>
    pool.query(`INSERT INTO host_effects(command) VALUES('123')
    ON CONFLICT DO NOTHING RETURNING receipt`);
  let winner;
  const effects = await replay(business, {
    async claimBoth() {
      const claims = await Promise.all(
        ['attempt-1', 'attempt-2'].map((raw) => storage.create(raw, 'same', 60)),
      );
      assert.ok(claims.every((c) => c.acquired));
      return { acquired: claims.map((c) => c.acquired) };
    },
    async commitBoth() {
      const writes = await Promise.all([receipt(), receipt()]);
      const count = writes[0].rowCount + writes[1].rowCount;
      assert.equal(count, 1);
      winner = writes.flatMap((r) => r.rows)[0].receipt;
      return { writes: count };
    },
    async read() {
      const { rows } = await pool.query('SELECT receipt FROM host_effects');
      assert.equal(rows[0].receipt, winner);
      return { effects: rows.length, sameReceipt: rows[0].receipt === winner };
    },
  });
  const transactions = await verifyActions(consumer, storage, pool, actionsDir, actions);
  check('adoption', inputs, [installed, leases, effects, transactions]);
  t.diagnostic('Actions transaction rolled back, committed and replayed');
  t.diagnostic(
    pack.name +
      ' ' +
      pack.version +
      ', ' +
      pack.files.length +
      ' packed files, two acquisitions and one host effect',
  );
});

// Use the built Actions checkout in both the full and standalone runs. The host
// transaction outlives the guarded callback. No private Idempotency imports,
// token interception or pool substitutions are needed.
async function verifyActions(consumer, storage, pool, actionsDir, input) {
  const actions = createRequire(join(actionsDir, 'package.json'));
  assert.equal(
    actions.resolve('@nestarc/actions/postgres'),
    realpathSync(join(actionsDir, 'dist/postgres/index.js')),
  );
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
  async function observe(result) {
    const rows = await stored();
    assert.deepEqual(rows, [{ receipt: result.receipt }]);
    return {
      calls,
      effects: rows.length,
      sameReceipt: rows[0].receipt === result.receipt,
      tenant: result.tenant,
    };
  }
  let accepted;
  return replay(input, {
    async rollback() {
      await assert.rejects(submit('rollback', true), /host rejected/);
      const rows = await stored();
      assert.deepEqual(rows, []);
      return { calls, effects: rows.length };
    },
    async commit() {
      accepted = await submit('accepted', false);
      return observe(accepted);
    },
    async replay() {
      const result = await submit('accepted', false);
      assert.deepEqual(result, accepted);
      assert.equal(calls, 2);
      return observe(result);
    },
  });
}
