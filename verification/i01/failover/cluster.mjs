import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const { Client } = createRequire(import.meta.url)('pg');
const docker = (args, options = {}) =>
  execFileSync('docker', args, {
    timeout: 45000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
const cli = (...args) => docker(args).toString().trim();

// No external URLs or container IDs. The driver owns only the three
// ephemeral containers it starts and binds their ports to loopback.
async function node(t) {
  const password = randomBytes(24).toString('hex');
  const id = docker(
    [
      'run',
      '--detach',
      '--publish',
      '127.0.0.1::5432',
      '--env',
      'POSTGRES_PASSWORD',
      '--env',
      'POSTGRES_USER=i01',
      'postgres:16-alpine',
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: password } },
  )
    .toString()
    .trim();
  assert.match(id, /^[a-f0-9]{64}$/);
  t.after(() => {
    cli('rm', '-fv', id);
  });
  let port;
  async function ready() {
    for (let i = 0; i < 50; i++) {
      try {
        cli('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'i01', '-d', 'i01');
        const endpoint = cli('port', id, '5432/tcp');
        assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
        port = Number(endpoint.split(':')[1]);
        return;
      } catch {
        await delay(250);
      }
    }
    throw new Error('PostgreSQL did not become ready');
  }
  await ready();
  return {
    async use(work, database = 'i01') {
      const db = new Client({
        host: '127.0.0.1',
        port,
        user: 'i01',
        password,
        database,
        connectionTimeoutMillis: 3000,
      });
      try {
        await db.connect();
        await db.query("SET search_path TO i01_archive; SET statement_timeout='20s'");
        return await work(db);
      } finally {
        await db.end();
      }
    },
    stop() {
      cli('stop', '--time', '5', id);
    },
    async restart() {
      cli('start', id);
      await ready();
    },
    archive() {
      return docker([
        'exec',
        id,
        'pg_dump',
        '-Fc',
        '--no-owner',
        '--no-acl',
        '-U',
        'i01',
        '-d',
        'i01',
        '-n',
        'i01_archive',
      ]);
    },
    restore(image, database) {
      assert.match(database, /^restore_[a-z]+$/);
      cli('exec', id, 'createdb', '-U', 'i01', database);
      docker(
        [
          'exec',
          '-i',
          id,
          'pg_restore',
          '--single-transaction',
          '--no-owner',
          '--no-acl',
          '-U',
          'i01',
          '-d',
          database,
        ],
        { input: image },
      );
      return { use: (work) => this.use(work, database) };
    },
  };
}
export async function cluster(t) {
  const nodes = [];
  for (let i = 0; i < 3; i++) nodes.push(await node(t));
  const info = await Promise.all(
    nodes.map((n) =>
      n.use(
        async (db) =>
          (
            await db.query(`
    SELECT system_identifier,current_setting('server_version') AS version,
      current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS durable
    FROM pg_control_system()`)
          ).rows[0],
      ),
    ),
  );
  assert.equal(new Set(info.map((x) => x.system_identifier)).size, 3);
  for (const row of info) assert.deepEqual([row.fsync, row.durable], ['on', 'on']);
  t.diagnostic('3 independent PostgreSQL ' + info[0].version + ' servers');
  return nodes;
}
