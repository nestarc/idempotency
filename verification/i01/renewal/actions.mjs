import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { ActionError, actionStore, actor, name, service } from '../manual/actions.mjs';

const tenant = actor.tenantId;
const roundKey = (ticket, epoch) => ticket + '/' + epoch;

async function grant(tx, command, operator) {
  const { rows } = await tx.query(
    'SELECT issuance FROM operator_grants WHERE tenant=$1 AND command=$2 AND operator=$3 FOR SHARE',
    [tenant, command, operator],
  );
  return rows[0]?.issuance;
}

async function reason(session, previous) {
  if (!['pending', 'approved'].includes(previous.state)) throw new ActionError('INVALID_STATE');
  let loss;
  if (previous.state === 'approved') {
    const {
      rows: [binding],
    } = await session.tx.query(
      `SELECT * FROM nestarc_approval_bindings
        WHERE tenant_id=$1 AND action_id=$2 AND approver_id=$3 AND generation_id=$4`,
      [tenant, previous.actionId, previous.approverId, previous.businessKey],
    );
    if (!binding) throw new ActionError('STALE_PLAN');
    const current = await grant(session.tx, previous.input.command, previous.approverId);
    if (!current) loss = 'withdrawn';
    else if (current !== binding.issuance_id) loss = 'reissued';
  }
  // Sample the database clock after any grant wait. Never extend a deadline.
  if (previous.expiresAt <= (await session.now())) return 'expired';
  if (!loss) throw new ActionError('INVALID_STATE');
  return loss;
}

// Borrow the outer session so publishing the round, the action and its
// pending event cannot be split by a crash or a concurrent operator.
function within(session, checkpoint, key, ttlMs) {
  return service(
    {
      transaction(scope, readOnly, work) {
        assert.equal(scope, tenant);
        return work(session);
      },
    },
    checkpoint,
    { generationId: key, ttlMs },
  );
}

export async function dispatch(session, request, checkpoint, exhausted) {
  const { tx } = session;
  const { op, operator, id, epoch, data } = request;
  const { ticket, command } = data;
  // Always lock the stable ticket first. Read the latest committed round
  // in a separate READ COMMITTED statement after any wait.
  const ticketRow = await tx.query(
    `
    SELECT 1 FROM manual_reviews
     WHERE tenant=$1 AND command=$2 AND review_id::text=$3 FOR UPDATE`,
    [tenant, command, ticket],
  );
  if (!ticketRow.rows.length) throw new ActionError('STALE_PLAN');
  await checkpoint('ticket');
  const {
    rows: [head],
  } = await tx.query(
    `
    SELECT epoch,action_id FROM review_rounds WHERE tenant=$1 AND command=$2 AND review_id=$3
     ORDER BY epoch DESC LIMIT 1`,
    [tenant, command, ticket],
  );

  // Discovery is explicit. Never silently redirect an old approval or
  // execution to whichever action happens to be current.
  if (op === 'current') {
    if (!(await grant(tx, command, operator))) throw new ActionError('FORBIDDEN');
    if (!head) throw new ActionError('NOT_FOUND');
    return { id: head.action_id, epoch: head.epoch };
  }
  let previous;
  if (op === 'open') {
    if (head) throw new ActionError('STALE_PLAN');
  } else {
    if (!head || head.epoch !== epoch || head.action_id !== id) throw new ActionError('STALE_PLAN');
    previous = await session.find(id, true);
    if (
      !previous ||
      previous.name !== name ||
      previous.businessKey !== roundKey(ticket, epoch) ||
      !isDeepStrictEqual(previous.input, data) ||
      !isDeepStrictEqual(previous.actor, actor)
    )
      throw new ActionError('STALE_PLAN');
  }
  if (op === 'open' || op === 'renew') {
    if (!(await grant(tx, command, actor.agentId))) throw new ActionError('FORBIDDEN');
    if (previous && (operator === actor.agentId || !(await grant(tx, command, operator))))
      throw new ActionError('FORBIDDEN');
    const cause = previous ? await reason(session, previous) : 'initial';
    if (previous && exhausted?.(epoch)) return { state: 'limit' };
    const next = previous ? epoch + 1 : 1;
    const key = roundKey(ticket, next);
    const {
      rows: [window],
    } = await tx.query('SELECT ttl_ms FROM review_windows WHERE review_id=$1 AND epoch=$2', [
      ticket,
      next,
    ]);
    const proposed = await within(session, checkpoint, key, window?.ttl_ms).propose(
      actor,
      name,
      key,
      data,
    );
    if (proposed.state !== 'pending') throw new ActionError('INVALID_STATE');
    await tx.query(
      `
      INSERT INTO review_rounds(tenant,command,review_id,epoch,action_id,reason)
        VALUES($1,$2,$3,$4,$5,$6)`,
      [tenant, command, ticket, next, proposed.actionId, cause],
    );
    await checkpoint('published');
    if (proposed.expiresAt <= (await session.now())) throw new ActionError('EXPIRED');
    return { ...proposed, epoch: next };
  }
  const svc = within(session, checkpoint, previous.businessKey);
  const human = { tenantId: tenant, approverId: operator };
  if (op === 'approve') return svc.decide(human, id, 'approve');
  if (op === 'execute') return svc.execute(actor, id);
  if (op === 'review') return svc.review(human, id);
  throw new ActionError('INVALID_INPUT');
}

export async function handle(db, request, checkpoint) {
  const {
    rows: [{ rls }],
  } = await db.query("SELECT row_security_active('nestarc_actions') AS rls");
  assert.ok(rls);
  try {
    const result = await actionStore(db, checkpoint).transaction(tenant, false, (session) =>
      dispatch(session, request, checkpoint),
    );
    await checkpoint('committed');
    return result;
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    return { error: error.code };
  }
}
