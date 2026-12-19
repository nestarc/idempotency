import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const { Client } = createRequire(import.meta.url)('pg');
const schema = process.argv[2];
assert.match(schema, /^i01_[0-9a-f]{32}$/);
assert.ok(process.send && process.env.TEST_DATABASE_URL);
// Only the driver can choose the handler and PostgreSQL role at startup.
const mode = process.argv[4] ?? 'budget';
assert.ok(['budget', 'manual', 'renewal', 'limits'].includes(mode));
const { handle, sweepAll } =
  mode === 'budget' ? await import('./protocol.mjs') : await import('../' + mode + '/actions.mjs');
const secret = randomUUID();
const gates = new Map();
process.on('message', ({ release }) => gates.get(release)?.());
process.on('disconnect', () => process.exit(0));

// A session spans all transactions for one request. A killed process
// disconnects the PostgreSQL backend and releases its session locks.
async function session(work) {
  const db = new Client({
    connectionString: process.env.TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  try {
    await db.connect();
    await db.query(
      'SET search_path TO ' +
        schema +
        "; SET statement_timeout = '25s'; SET default_transaction_isolation = 'read committed'",
    );
    if (mode !== 'budget') await db.query('SET ROLE ' + schema + '_ops');
    return await work(db);
  } finally {
    await db.end();
  }
}

if (sweepAll) await session(sweepAll);
// A single designated server can also close idle cases without a caller.
if (mode === 'budget' && process.argv[3] === 'periodic') {
  async function sweep() {
    await session(sweepAll);
    setTimeout(sweep, 200);
  }
  setTimeout(sweep, 200);
}
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.headers['x-fixture'] !== secret) {
    res.writeHead(403).end();
    return;
  }
  try {
    req.setEncoding('utf8');
    let body = '';
    for await (const part of req) body += part;
    const { id, input, pause, drop } = JSON.parse(body);
    const result = await session(async (db) => {
      let reached = false;
      async function checkpoint(label) {
        if (label === 'inspected')
          process.send({ probe: { command: input.command, requestId: input.requestId } });
        if (label !== pause || reached) return;
        reached = true;
        const gate = Promise.withResolvers();
        gates.set(id, gate.resolve);
        process.send({ id, label, pid: db.processID });
        await gate.promise;
        gates.delete(id);
      }
      await checkpoint('connected');
      return handle(db, input, checkpoint);
    });
    // Commit and release before losing the entire HTTP reply.
    if (drop) res.destroy();
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(500).end(error.message);
  }
});
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, secret }));
