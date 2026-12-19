import { fingerprintOf } from '../fingerprint/business.mjs';

// Run on the primary in autocommit mode. A grant and the matching result
// are read in the same statement snapshot. A mismatch yields no payload.
export async function inspect(db, actor, command, fingerprint) {
  try {
    const {
      rows: [row],
    } = await db.query(
      `SELECT g.allowed, r.receipt IS NOT NULL AS present,
              CASE WHEN r.fingerprint=$4 THEN r.result END AS result
         FROM (SELECT EXISTS (
           SELECT 1 FROM read_grants
            WHERE tenant=$1 AND command=$2 AND reader=$3
         ) AS allowed) g
         LEFT JOIN receipts r ON g.allowed AND r.tenant=$1 AND r.command=$2`,
      [actor.tenant, command, actor.id, fingerprint],
    );
    if (!row.allowed) return { kind: 'forbidden' };
    if (!row.present) return { kind: 'missing' };
    if (row.result === null) return { kind: 'conflict' };
    return { kind: 'found', result: row.result };
  } catch (error) {
    // The experiment deliberately bounds lock waits with lock_timeout.
    // Surface unrelated errors and cancellations instead of retrying them.
    if (error.code !== '55P03') throw error;
    return { kind: 'unavailable' };
  }
}

// The caller supplies a trusted identity and a finite, server-chosen budget.
// Read-only reconciliation has no create, complete, delete or handler path.
export async function recover(read, actor, command, amount, budget) {
  if (!actor?.id || !actor.tenant) return { kind: 'forbidden', reads: 0 };
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Invalid read budget');
  const fingerprint = fingerprintOf({ currency: 'KRW', amount, command, tenant: actor.tenant });
  for (let reads = 1; reads <= budget; reads++) {
    const observation = await read(actor, command, fingerprint);
    if (observation.kind === 'missing' || observation.kind === 'unavailable') continue;
    return { ...observation, reads };
  }
  return { kind: 'pending', reads: budget };
}
