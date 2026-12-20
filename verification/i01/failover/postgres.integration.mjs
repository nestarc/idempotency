import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { initialize, transaction, worker } from '../postgres/fixture.mjs';
import { install, deliver, clean } from '../retention/lifecycle.mjs';
import { cluster } from './cluster.mjs';
import { checkHistory } from '../frozen/project.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
// One quiescent cut. The host excludes all writes other than the guarded
// replay path once the independent witness has acknowledged this batch.
async function digest(db) {
  const {
    rows: [row],
  } = await db.query(`
    SELECT (SELECT jsonb_agg(to_jsonb(a) ORDER BY tenant,command) FROM admission a) AS admitted,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY tenant,command) FROM receipts r) AS receipts,
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY seq) FROM effects e) AS effects`);
  return hash(JSON.stringify(row));
}

// A request holds the independent owner lock through validation and
// replay. Replacement and replay both fence on the caller's epoch.
function site(label, node) {
  return Object.freeze({ label, use: (work) => node.use(work) });
}

function guarded(witness, candidate, epoch, replace, work) {
  const { label } = candidate;
  return witness.use((w) =>
    transaction(w, async () => {
      const {
        rows: [current],
      } = await w.query('SELECT owner,epoch,digest FROM authority WHERE singleton FOR UPDATE');
      if (!current || current.epoch !== epoch || (!replace && current.owner !== label))
        return 'refused';
      return candidate.use(async (db) => {
        if ((await digest(db)) !== current.digest) return 'refused';
        if (replace) {
          // Transient caches need not be trusted across restore.
          await db.query('TRUNCATE idempotency_records, aliases');
          await w.query('UPDATE authority SET owner=$1,epoch=epoch+1 WHERE singleton', [label]);
          return 'promoted';
        }
        return work(db);
      });
    }),
  );
}

test(
  'I01-12 · sealed backups, guarded takeover and return of the old primary',
  { timeout: 180000 },
  async (t) => {
    const [a, b, w] = await cluster(t);
    const names = Array.from({ length: 100 }, (_, i) => 'cmd-' + i);
    await a.use(async (db) => {
      await db.query('CREATE SCHEMA i01_archive');
      await initialize(db);
      await install({ observer: worker(db) }, names);
    });
    const early = a.archive();
    const expected = new Map();
    await a.use(async (db) => {
      const app = worker(db);
      for (const name of names) {
        const r = await deliver(app, name, 1);
        assert.equal(r.kind, 'inserted');
        expected.set(name, r.result);
      }
      await clean(db, names[98], 'redact');
      await clean(db, names[99], 'retire');
    });
    const image = a.archive();
    const seal = await a.use(digest);
    await w.use(async (db) => {
      await db.query(`CREATE SCHEMA i01_archive;
      CREATE TABLE authority(singleton boolean PRIMARY KEY CHECK(singleton),
        owner text NOT NULL,epoch integer NOT NULL,digest text NOT NULL,
        checksum text NOT NULL,archive bytea NOT NULL)`);
      await db.query("INSERT INTO authority VALUES(true,'A',1,$1,$2,$3)", [
        seal,
        hash(image),
        image,
      ]);
    });
    // Read back the independent copy only after taking the source offline.
    a.stop();
    const { archive, checksum } = await w.use(
      async (db) => (await db.query('SELECT archive,checksum FROM authority')).rows[0],
    );
    assert.equal(hash(archive), checksum);
    const primary = site('A', a);
    const stale = site('B', b.restore(early, 'restore_stale'));
    const gap = site('B', b.restore(archive, 'restore_gap'));
    const restored = site('B', b.restore(archive, 'restore_exact'));
    await gap.use(async (db) => {
      assert.equal((await db.query("DELETE FROM receipts WHERE command='cmd-55'")).rowCount, 1);
    });
    const ops = [],
      outcomes = [],
      rows = [];
    const current = () =>
      w.use(async (db) => (await db.query('SELECT epoch FROM authority')).rows[0].epoch);
    async function step(op, reply, expectedKind) {
      assert.equal(reply, expectedKind);
      ops.push(op);
      outcomes.push(reply);
      rows.push({
        ops: [...ops],
        outcomes: [...outcomes],
        epoch: await current(),
        duplicates: outcomes.filter((o) => o === 'inserted').length,
      });
    }
    const promote = (node, epoch) => guarded(w, node, epoch, true);
    const replay = (node, epoch) =>
      guarded(w, node, epoch, false, async (db) => {
        const r = await deliver(worker(db), names[0], 1, { slot: 'retry-' + epoch });
        assert.deepEqual(r.result, expected.get(names[0]));
        return r.kind;
      });
    await step('promote one off', await promote(stale, 1), 'refused');
    await step('promote one off', await promote(gap, 1), 'refused');
    await step('promote one on', await promote(restored, 1), 'promoted');
    await step('retry two on', await replay(restored, 2), 'replayed');
    await step('retry two off', await replay(gap, 2), 'refused');

    // Validate all 100 identities, with fresh request keys and reversed order.
    await guarded(w, restored, 2, false, async (db) => {
      const app = worker(db);
      for (const name of names.toReversed()) {
        const slot = 'delayed';
        const r = await deliver(app, name, 1, { slot });
        if (name === names[99]) assert.deepEqual(r, { kind: 'refused' });
        else if (name === names[98]) assert.deepEqual(r, { kind: 'unavailable' });
        else assert.deepEqual(r, { kind: 'replayed', result: expected.get(name) });
        const changed = await deliver(app, name, 2, { slot: 'changed' });
        assert.deepEqual(changed, { kind: name === names[99] ? 'refused' : 'conflict' });
      }
      const { rows: effects } = await db.query('SELECT command,receipt FROM effects');
      assert.equal(effects.length, 100);
      assert.equal(new Set(effects.map((e) => e.command)).size, 100);
      for (const item of effects) assert.equal(item.receipt, expected.get(item.command).chargeId);
      assert.equal(await digest(db), seal);
      return 'checked';
    }).then((result) => assert.equal(result, 'checked'));

    w.stop();
    let attempted = false;
    await assert.rejects(
      guarded(w, restored, 2, false, async () => {
        attempted = true;
      }),
      (e) =>
        ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(e.code) ||
        /terminated unexpectedly/i.test(e.message),
    );
    assert.equal(attempted, false);
    await w.restart();
    await step('offline', 'refused', 'refused');
    await a.restart();
    // Even a current epoch cannot substitute for the active site's identity.
    assert.equal(await replay(primary, 2), 'refused');
    await step('retry one on', await replay(primary, 1), 'refused');
    await step('promote one on', await promote(primary, 1), 'refused');
    await step('promote two on', await promote(primary, 2), 'promoted');
    await step('retry one on', await replay(primary, 1), 'refused');
    await step('retry two on', await replay(restored, 2), 'refused');
    await step('retry (s two) on', await replay(primary, 3), 'replayed');
    assert.equal(await a.use(digest), seal);
    // Counterexample on a separate logical restore that never becomes owner.
    const duplicate = await stale.use((db) => deliver(worker(db), names[0], 1));
    assert.notEqual(duplicate.result.chargeId, expected.get(names[0]).chargeId);
    await step('unsafe', duplicate.kind, 'inserted');
    t.diagnostic(
      'A → B → A, 100 preserved effects, 98 result replays, one redacted and one retired, duplicate on unsafe clone only',
    );
    checkHistory('failover', rows);
  },
);
