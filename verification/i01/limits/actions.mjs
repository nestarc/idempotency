import assert from 'node:assert/strict';
import { actionStore, actor, ActionError } from '../manual/actions.mjs';
import { dispatch } from '../renewal/actions.mjs';

const tenant = actor.tenantId;
const held = (reason) => ({ state: 'held', reason });

// This row is also the serialization point for I01-9. Read the committed
// decisions in fresh statements after waiting for it.
async function apply(session, request, checkpoint) {
  const { tx } = session;
  const { command, ticket } = request.data;
  const key = [tenant, command, ticket];
  const locked = await tx.query(
    `SELECT 1 FROM manual_reviews WHERE tenant=$1 AND command=$2 AND review_id::text=$3 FOR UPDATE`,
    key,
  );
  if (!locked.rows.length) throw new ActionError('STALE_PLAN');
  const {
    rows: [policy],
  } = await tx.query(
    `
    SELECT l.cap,h.reason,r.action_id AS resolved
      FROM review_limits l LEFT JOIN review_holds h USING(review_id)
      LEFT JOIN review_resolutions r USING(review_id) WHERE l.review_id=$1`,
    [ticket],
  );
  if (!policy) throw new ActionError('INVALID_STATE');
  if (policy.reason) return held(policy.reason);
  if (policy.resolved) return dispatch(session, request, checkpoint);
  const expired = async () =>
    (
      await tx.query(
        'SELECT clock_timestamp()>=deadline AS expired FROM review_limits WHERE review_id=$1',
        [ticket],
      )
    ).rows[0].expired;
  async function stop(reason) {
    await tx.query('INSERT INTO review_holds(review_id,reason) VALUES ($1,$2)', [ticket, reason]);
    await checkpoint('held');
    return held(reason);
  }
  if (await expired()) return stop('deadline');

  // A final valid round may execute with zero slots left. Only a request
  // to replace an invalid round consumes capacity or triggers the limit.
  await tx.query('SAVEPOINT work');
  try {
    const reply = await dispatch(
      session,
      request,
      checkpoint,
      (previousEpoch) => previousEpoch - 1 >= policy.cap,
    );
    if (!(await expired())) {
      if (reply.state === 'limit') return stop('limit');
      return reply;
    }
  } catch (e) {
    if (!(e instanceof ActionError) || !(await expired())) throw e;
  }
  // Keep the ticket lock acquired before the savepoint. Discard even a
  // tentative receipt, resolution and executed event, then commit the hold.
  await tx.query('ROLLBACK TO SAVEPOINT work');
  return stop('deadline');
}

export async function handle(db, request, checkpoint) {
  assert.ok(
    (await db.query("SELECT row_security_active('nestarc_actions') AS active")).rows[0].active,
  );
  try {
    const reply = await actionStore(db, checkpoint).transaction(tenant, false, (s) =>
      apply(s, request, checkpoint),
    );
    await checkpoint('committed');
    return reply;
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    return { error: e.code };
  }
}

// On restart, close idle expired cases even if there is no next operator.
// The locked check still gives a committed resolution precedence.
export async function sweepAll(db) {
  const { rows } = await db.query(
    `
    SELECT m.command,m.review_id::text AS ticket FROM manual_reviews m
      JOIN review_limits l USING(review_id)
      LEFT JOIN review_resolutions r USING(review_id)
      LEFT JOIN review_holds h USING(review_id)
     WHERE m.tenant=$1 AND clock_timestamp()>=l.deadline AND r.action_id IS NULL AND h.reason IS NULL`,
    [tenant],
  );
  for (const data of rows)
    await handle(db, { op: 'current', data, operator: actor.agentId }, async () => {});
}
