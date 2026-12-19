import assert from 'node:assert/strict';
import { manualKey } from './actions.mjs';
import { requestKey } from '../fingerprint/business.mjs';
import { scopedKey, receiptOf } from '../paths/requests.mjs';
import { amount, changed, digest } from './fixture.mjs';

// Read from a separate connection at a quiescent boundary or with every
// writer stopped. No expected model state or counters feed these queries.
export async function observe(ctx, c, ops, { businessKey = c.data.ticket } = {}) {
  const { db } = ctx;
  const { id, command, data } = c;
  const byCommand = async (sql) =>
    (await db.query(sql + " WHERE tenant='t1' AND command=$1", [command])).rows;
  const tickets = await byCommand('SELECT tenant,command,review_id,reason FROM manual_reviews');
  assert.deepEqual(tickets, [{ tenant: 't1', command, review_id: data.ticket, reason: 'limit' }]);
  const [budget] = await byCommand('SELECT phase,remaining,answer FROM recovery_cases');
  assert.deepEqual(budget, {
    phase: 'manual',
    remaining: 0,
    answer: { kind: 'manual', reason: 'limit', id: data.ticket },
  });
  const { rows: actions } = await db.query(
    "SELECT * FROM nestarc_actions WHERE tenant_id='t1' AND business_key=$1",
    [businessKey],
  );
  assert.equal(actions.length, 1);
  const [action] = actions;
  assert.equal(action.action_id, id);
  assert.deepEqual(action.input, data);
  const stage = action.state === 'pending' ? 'waiting' : action.state;
  assert.ok(['waiting', 'approved', 'rejected', 'revoked', 'executed'].includes(stage));
  const { rows: events } = await db.query(
    "SELECT state,performed_by FROM nestarc_action_events WHERE tenant_id='t1' AND action_id=$1 ORDER BY event_id",
    [id],
  );
  const states = events.map((e) => e.state);
  const approved = ['approved', 'executed', 'revoked'].includes(stage);
  assert.deepEqual(states, [
    'pending',
    ...(approved ? ['approved'] : []),
    ...(['waiting', 'approved'].includes(stage) ? [] : [stage]),
  ]);
  const decisions = states.filter((s) => s === 'approved' || s === 'rejected').length;
  const executions = states.filter((s) => s === 'executed').length;
  const { rows: bindings } = await db.query(
    `
    SELECT b.*,g.issuance FROM nestarc_approval_bindings b
      LEFT JOIN operator_grants g ON g.tenant=b.tenant_id AND g.command=$2 AND g.operator=b.approver_id
     WHERE b.tenant_id='t1' AND b.action_id=$1`,
    [id, command],
  );
  assert.equal(bindings.length, Number(approved));
  let grant = 'valid';
  if (approved) {
    const [b] = bindings;
    assert.equal(b.generation_id, businessKey);
    assert.equal(b.approver_id, action.approver_id);
    assert.equal(events[1].performed_by, b.approver_id);
    if (!b.issuance) grant = 'absent';
    else if (b.issuance !== b.issuance_id) grant = 'replaced';
  }

  const receipts = await byCommand('SELECT * FROM receipts');
  const effects = await byCommand('SELECT * FROM effects');
  assert.ok(effects.length <= 1, command);
  assert.equal(receipts.length, effects.length);
  const [receipt] = receipts;
  const [effect] = effects;
  let binding = 'fresh';
  if (receipt) {
    assert.ok(['A', 'manual'].includes(effect.worker));
    const value = receipt.result.amount;
    assert.ok([amount, changed].includes(value));
    assert.equal(receipt.fingerprint, digest(command, value));
    assert.equal(receipt.receipt, effect.receipt);
    assert.deepEqual(receipt.result, { chargeId: effect.receipt, amount: value, currency: 'KRW' });
    if (effect.worker === 'A') {
      const original = await ctx.observer.store.get(scopedKey(requestKey(command)));
      assert.equal(original.status, 'COMPLETED');
      assert.equal(original.token, effect.token);
      assert.equal(original.fingerprint, receipt.fingerprint);
      assert.deepEqual(receiptOf(original.responseBody), receipt.result);
    }
    // Quantize fingerprints and the identity of the winning candidate only
    // after checking the actual UUID, SHA-256 and complete stored response.
    binding = `(bound ${value === amount ? 'one' : 'two'} ${effect.worker === 'A' ? 'one' : 'two'})`;
  }
  const resolved = await byCommand('SELECT * FROM review_resolutions');
  const key = manualKey(command, data.ticket);
  const replay = await ctx.observer.store.get(key);
  if (stage === 'executed') {
    assert.equal(receipt.result.amount, amount);
    assert.deepEqual(action.result, receipt.result);
    assert.deepEqual(resolved, [
      {
        tenant: 't1',
        command,
        review_id: data.ticket,
        action_id: id,
        operator: action.approver_id,
        decision: effect.worker === 'A' ? 'recovered' : 'inserted',
        receipt: effect.receipt,
      },
    ]);
    assert.equal(replay.status, 'COMPLETED');
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.fingerprint, receipt.fingerprint);
    assert.deepEqual(receiptOf(replay.responseBody), receipt.result);
    if (effect.worker === 'manual') assert.equal(replay.token, effect.token);
  } else {
    assert.equal(action.result, null);
    assert.deepEqual(resolved, []);
    assert.equal(replay, null);
    assert.notEqual(effect?.worker, 'manual');
    assert.equal(
      (await db.query('SELECT 1 FROM idempotency_records WHERE key=$1', [key])).rowCount,
      0,
    );
  }
  return { ops: [...ops], stage, grant, binding, writes: effects.length, decisions, executions };
}
