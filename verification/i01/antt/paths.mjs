import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { schedules, simulate } from '../model.mjs';

// Fixed by the ordered PostgreSQL run in I01-2. Keep the same case order
// and normalization. An independent DB rerun can be requested with --postgres.
export const postgresDigest = '35760aed0eb26899c2dbf975f33dcf63878382b9dc33b6af24c1abfecfdf16a4';
export const policies = {
  unprotected: 'rules off off',
  owner: 'rules on off',
  key: 'rules off on',
  both: 'rules on on',
};
const commands = {
  'A.create': 'start',
  'B.create': 'start',
  'A.apply': 'workA',
  'B.apply': 'workB',
  'A.finish': 'finishA',
  'B.finish': 'finishB',
  'A.fail': 'failA',
  10: 'advanceTen',
  11: 'advanceOne',
};
const worker = { A: 'one', B: 'two' };
const token = { 1: 'one', 2: 'two' };

// In this experiment each worker proposes at most one new receipt.
// Relabel receipt-1/2 by the actual writer, including B-first orders.
function observations(policy, input, { trace, commits }) {
  const ids = new Map(commits.map((c) => [c.receipt, worker[c.worker]]));
  const receipt = (id) => {
    assert.ok(ids.has(id));
    return ids.get(id);
  };
  const slot = (row, now) => {
    if (!row) return 'vacant one';
    const ttl = row.expiresAt - now;
    const remaining = { 9: '(s (s (s (s (s (s two))))))', 10: 'nine', 60: 'fiftyNine' }[ttl];
    assert.ok(remaining, 'Unexpected remaining time ' + ttl);
    return row.status === 'PROCESSING'
      ? 'processing ' + token[row.token] + ' ' + remaining
      : 'cached ' + token[row.token] + ' ' + receipt(row.receipt) + ' ' + remaining;
  };
  let book = 'empty';
  let index = 0;
  const expected = input.map((command) => {
    const row = trace[index];
    let event, result, after;
    if (typeof command === 'number') {
      event = command === 10 ? 'call (wait ten)' : 'call (wait one)';
      result = 'storage elapsed';
      after = row.before;
    } else {
      assert.equal(command, row.command);
      index++;
      after = row.after;
      const req = row.request;
      if (!req) {
        const id = worker[command[0]];
        event = 'apply ' + id + ' ' + id;
        if (row.reply === 'committed') {
          result = 'wrote ' + id;
          if (policy === 'both' || policy === 'key') book = 'saved ' + id;
        } else if (row.reply === 'reused') {
          result = 'reused ' + receipt(commits[0].receipt);
        } else {
          assert.equal(row.reply, 'denied');
          result = 'denied';
        }
      } else {
        result = 'storage ' + row.reply;
        if (req.method === 'create') event = 'call (create nine)';
        else if (req.method === 'delete') event = 'call (remove ' + token[req.token] + ')';
        else {
          assert.equal(req.method, 'complete');
          event = 'call (complete ' + token[req.token] + ' ' + receipt(req.receipt) + ' fiftyNine)';
        }
      }
    }
    return 'see (' + event + ') (' + result + ') (' + slot(after, row.now) + ', ' + book + ')';
  });
  assert.equal(index, trace.length);
  return expected;
}

export function paths() {
  const hash = createHash('sha256');
  const cases = [...schedules()];
  assert.equal(cases.length, 12);
  const checks = [];
  for (const [policy, flags] of Object.entries(policies)) {
    const duplicates = [];
    const expired = [];
    for (const [i, { pause, commands: input }] of cases.entries()) {
      const key = [policy, pause, i + 1].join('-');
      const observed = simulate(input, policy);
      hash.update(JSON.stringify([key, observed]) + '\n');
      if (observed.commits.length > 1) duplicates.push(i + 1);
      if (observed.commits.some((c) => c.worker === 'A' && c.now >= 10)) expired.push(i + 1);
      // Left side depends on commands and switches alone. Only the right
      // side uses I01-1 outcomes, linked to the database by the digest.
      const script = input.map((op) => {
        assert.ok(Object.hasOwn(commands, op));
        return commands[op];
      });
      const expected = observations(policy, input, observed);
      const name = 'path_' + policy + '_' + (i + 1);
      const statement =
        name +
        ' : Id (Seq Observation)\n  (execute (' +
        flags +
        ') [ ' +
        script.join(', ') +
        ' ])\n  [ ' +
        expected.join(',\n    ') +
        ' ]\n' +
        name +
        ' = refl\n';
      checks.push({ name, statement });
    }
    console.log(
      policy,
      'duplicates',
      JSON.stringify(duplicates),
      'late A',
      JSON.stringify(expired),
    );
  }
  assert.equal(hash.digest('hex'), postgresDigest, 'I01-2 trace digest changed');
  return checks;
}
