import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyInTransaction, fingerprintOf, requestKey } from '../fingerprint/business.mjs';
import { scopedKey } from '../paths/requests.mjs';

const require = createRequire(import.meta.url);
const { PostgresStorage } = require('../../../src/storage/postgres.storage.ts');
const { encodeReplayBody } = require('../../../src/utils/replay-body.ts');
const root = resolve(
  process.env.ACTIONS_DIR ?? resolve(import.meta.dirname, '../../../../actions'),
);
const actions = createRequire(resolve(root, 'package.json'));
assert.equal(actions('./package.json').version, '0.2.0');
const { Action, ActionsService, ActionError } = actions('@nestarc/actions');
const { PostgresActionStore, bindApproval } = actions('@nestarc/actions/postgres');
export const migration = (name) =>
  readFileSync(actions.resolve('@nestarc/actions/sql/' + name + '.sql'), 'utf8');

export const name = 'recovery.retry';
export const actor = {
  tenantId: 't1',
  principalId: 'owner',
  agentId: 'worker',
  grantId: 'retry-authority',
};
export const manualKey = (command, ticket) => scopedKey(requestKey(command, { slot: ticket }));
function parse(data) {
  if (Object.keys(data).length !== 3) throw new ActionError('INVALID_INPUT');
  const { command, ticket, amount } = data;
  if (
    typeof command !== 'string' ||
    typeof ticket !== 'string' ||
    !Number.isSafeInteger(amount) ||
    amount <= 0
  )
    throw new ActionError('INVALID_INPUT');
  return { command, ticket, amount };
}
function body(input) {
  return { tenant: actor.tenantId, command: input.command, amount: input.amount, currency: 'KRW' };
}

// The plan binds the immutable target and amount. A late receipt can change
// the result of reconciliation, never the identity of the approved command.
class Retry {
  constructor(checkpoint) {
    this.checkpoint = checkpoint;
  }
  async preview({ input }, tx) {
    const { rows } = await tx.query(
      `SELECT 1 FROM manual_reviews m JOIN recovery_cases c USING (tenant,command)
        WHERE m.tenant=$1 AND m.command=$2 AND m.review_id::text=$3
          AND c.phase='manual' AND c.fingerprint=$4`,
      [actor.tenantId, input.command, input.ticket, fingerprintOf(body(input))],
    );
    if (rows.length !== 1) throw new ActionError('STALE_PLAN');
    return { version: input.ticket, summary: input };
  }

  async execute({ input, actionId, approverId }, tx) {
    const key = manualKey(input.command, input.ticket);
    const payload = body(input);
    const fingerprint = fingerprintOf(payload);
    const storage = new PostgresStorage({ pool: tx });
    const { acquired, token } = await storage.create(key, fingerprint, 60);
    if (!acquired) throw new ActionError('CONFLICT');
    const applied = await applyInTransaction(
      tx,
      { key, token, worker: 'manual', body: payload, fingerprint },
      () => this.checkpoint('written'),
    );
    if (applied.decision === 'conflict') throw new ActionError('CONFLICT');
    const result = applied.result;
    const status = await storage.complete(
      key,
      token,
      { statusCode: 201, body: encodeReplayBody(result) },
      60,
    );
    if (status !== 'ok') throw new ActionError('STALE_PLAN');
    await tx.query(
      `INSERT INTO review_resolutions(tenant,command,review_id,action_id,operator,decision,receipt)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        actor.tenantId,
        input.command,
        input.ticket,
        actionId,
        approverId,
        applied.decision,
        result.chargeId,
      ],
    );
    return result;
  }
}
Action({ name, mode: 'write', permission: name, parse })(Retry);

export { ActionError };

export function actionStore(db, checkpoint) {
  // One dedicated HTTP backend. The real store owns BEGIN/COMMIT/ROLLBACK.
  return new PostgresActionStore({
    async connect() {
      return {
        release() {},
        async query(sql, args) {
          if (sql === 'COMMIT') await checkpoint('beforeCommit');
          return db.query(sql, args);
        },
      };
    },
  });
}

export function service(store, checkpoint, { generationId, ttlMs } = {}) {
  return new ActionsService([new Retry(checkpoint)], {
    store,
    ttlMs,
    async authorize(check, tx) {
      assert.deepEqual(check.actor, actor);
      const writes = ['approve', 'reject', 'revoke', 'execute'].includes(check.phase);
      const requireGrant = async (operator) => {
        const { rows } = await tx.query(
          `SELECT issuance FROM operator_grants
         WHERE tenant=$1 AND command=$2 AND operator=$3 ` + (writes ? 'FOR SHARE' : ''),
          [actor.tenantId, check.input.command, operator],
        );
        if (!rows.length) throw new ActionError('FORBIDDEN');
        return rows[0].issuance;
      };
      if (check.phase === 'execute') await requireGrant(actor.agentId);
      const issuanceId = await requireGrant(check.approverId ?? actor.agentId);
      if (['approve', 'execute'].includes(check.phase)) {
        await bindApproval(check, tx, {
          issuanceId,
          generationId: generationId ?? check.input.ticket,
        });
      }
      if (writes) await checkpoint('authorized');
      return { allowed: true, version: 'one' };
    },
  });
}

// Identities and the actor are trusted fixtures. The loopback HTTP driver
// supplies the operator independently of the proposed action payload.
export async function handle(db, input, checkpoint) {
  const {
    rows: [{ rls }],
  } = await db.query("SELECT row_security_active('nestarc_actions') AS rls");
  assert.ok(rls);
  const svc = service(actionStore(db, checkpoint), checkpoint);
  const { op, id, operator } = input;
  const human = { tenantId: actor.tenantId, approverId: operator };
  try {
    let reply;
    if (op === 'propose') reply = await svc.propose(actor, name, input.data.ticket, input.data);
    else if (op === 'execute') reply = await svc.execute(actor, id);
    else if (op === 'review') reply = await svc.review(human, id);
    else reply = await svc.decide(human, id, op);
    await checkpoint('committed');
    return reply;
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    return { error: error.code };
  }
}
