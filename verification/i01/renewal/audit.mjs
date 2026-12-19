import assert from 'node:assert/strict';
import { observe } from '../manual/audit.mjs';

// Keep actual history across server restarts. The clock and current grant
// are deliberately excluded from the immutable snapshots.
const histories = new WeakMap();

export async function audit(ctx, c, ops) {
  const { db } = ctx;
  const { command, data } = c;
  const { ticket } = data;
  // Match either side independently. An action without a round or an
  // approval pointing at a different ticket must not disappear in a join.
  const { rows } = await db.query(
    `SELECT to_jsonb(r) AS round, to_jsonb(a) AS action, to_jsonb(b) AS approval,
            a.expires_at_ms <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS expired,
            (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.event_id)
               FROM nestarc_action_events e
              WHERE e.tenant_id=a.tenant_id AND e.action_id=a.action_id) AS events
       FROM review_rounds r
       FULL JOIN nestarc_actions a ON a.tenant_id=r.tenant AND a.action_id=r.action_id
       FULL JOIN nestarc_approval_bindings b ON b.tenant_id=a.tenant_id AND b.action_id=a.action_id
      WHERE (r.tenant='t1' AND (r.command=$1 OR r.review_id::text=$2))
         OR (a.tenant_id='t1' AND (a.input->>'ticket'=$2 OR a.input->>'command'=$1
                                  OR split_part(a.business_key,'/',1)=$2))
         OR (b.tenant_id='t1' AND split_part(b.generation_id,'/',1)=$2)
      ORDER BY r.epoch`,
    [command, ticket],
  );
  if (!histories.has(db)) histories.set(db, new Map());
  const { snapshots: previous = [], frozenThrough = 0 } = histories.get(db).get(ticket) ?? {};
  assert.ok(rows.length > 0 && rows.length >= previous.length, command);
  const snapshots = [];
  let executions = 0;
  for (const [i, row] of rows.entries()) {
    const { expired, ...snapshot } = row;
    const { round, action, approval, events } = snapshot;
    assert.ok(round && action && events, 'Unpaired review round, action or event for ' + command);
    const key = ticket + '/' + (i + 1);
    assert.equal(round.epoch, i + 1);
    assert.equal(round.command, command);
    assert.equal(round.review_id, ticket);
    assert.equal(action.name, 'recovery.retry');
    assert.equal(action.business_key, key);
    assert.deepEqual(action.input, data);
    assert.deepEqual(action.summary, data);
    if (i === 0) assert.equal(round.reason, 'initial');
    else assert.ok(['expired', 'withdrawn', 'reissued'].includes(round.reason));

    const approved = action.state !== 'pending';
    const executed = action.state === 'executed';
    assert.ok(['pending', 'approved', 'executed'].includes(action.state));
    assert.deepEqual(
      events.map((e) => [e.state, e.performed_by]),
      [
        ['pending', action.agent_id],
        ...(approved ? [['approved', action.approver_id]] : []),
        ...(executed ? [['executed', action.agent_id]] : []),
      ],
    );
    executions += events.filter((e) => e.state === 'executed').length;
    if (approved) {
      assert.ok(approval?.issuance_id);
      assert.equal(approval.approver_id, action.approver_id);
      assert.equal(approval.generation_id, key);
    } else {
      assert.equal(action.approver_id, null);
      assert.equal(approval, null);
    }
    if (i + 1 < rows.length) {
      assert.ok(!executed);
      assert.equal(action.result, null);
      if (rows[i + 1].round.reason === 'expired') assert.ok(expired);
      else assert.ok(approved, 'Only an approved round can lose its bound grant');
    }
    const prior = previous[i];
    if (prior) {
      assert.deepEqual(round, prior.round);
      assert.deepEqual(events.slice(0, prior.events.length), prior.events);
      if (prior.approval) assert.deepEqual(approval, prior.approval);
      if (i < frozenThrough)
        assert.deepEqual(snapshot, prior, 'Retired or completed action changed');
    }
    snapshots.push(snapshot);
  }
  assert.ok(executions <= 1);
  const { round, action, expired } = rows.at(-1);
  const current = await observe(ctx, { ...c, id: round.action_id }, ops, {
    businessKey: action.business_key,
  });
  assert.equal(current.executions, executions);
  let stage = action.state;
  if (stage === 'executed') stage = 'done';
  else if (expired || (stage === 'approved' && current.grant !== 'valid')) stage = 'invalid';
  histories.get(db).set(ticket, {
    snapshots,
    frozenThrough: ['done', 'invalid'].includes(stage) ? rows.length : rows.length - 1,
  });
  return {
    ops: [...ops],
    epoch: round.epoch,
    stage,
    binding: current.binding,
    writes: current.writes,
    executions,
  };
}
