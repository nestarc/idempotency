import assert from 'node:assert/strict';
import { transaction } from '../postgres/fixture.mjs';
import { inspect } from '../recovery/recover.mjs';

// Dedicated backend, held over two commits. A contender cannot reclaim an
// outstanding reservation while its owner still holds the session lock.
// The hash only routes locks. All data predicates use the exact tuple.
async function exclusive(db, key, work, startup = false) {
  const fn = startup ? 'pg_try_advisory_lock' : 'pg_advisory_lock';
  const lock = 'hashtextextended(jsonb_build_array($1::text,$2::text)::text,7)';
  const {
    rows: [row],
  } = await db.query('SELECT ' + fn + '(' + lock + ') AS acquired', key);
  if (startup && !row.acquired) return;
  try {
    return await work();
  } finally {
    await db.query('SELECT pg_advisory_unlock(' + lock + ')', key);
  }
}

async function allowed(db, key, reader) {
  const grant = await db.query(
    'SELECT 1 FROM read_grants WHERE tenant=$1 AND command=$2 AND reader=$3 FOR SHARE',
    [...key, reader],
  );
  return grant.rowCount === 1;
}

// Call after taking the session lock. Take every time sample on PostgreSQL
// after waiting for the row. Preserve microseconds through text, not JS Date.
async function step(db, key, operation, { input, observation, checkpoint } = {}) {
  return transaction(db, async () => {
    const {
      rows: [row],
    } = await db.query(
      'SELECT * FROM recovery_cases WHERE tenant=$1 AND command=$2 FOR UPDATE',
      key,
    );
    if (!row) return { kind: 'forbidden' };
    const authorized = !input || (await allowed(db, key, input.reader));
    if (operation === 'admit') {
      if (!authorized) return { kind: 'forbidden' };
      if (row.fingerprint !== input.fingerprint) return { kind: 'wrong-request' };
      if (row.answer) return row.answer;
      const seen = await db.query(
        'SELECT 1 FROM reservations WHERE tenant=$1 AND command=$2 AND request_id=$3',
        [...key, input.requestId],
      );
      if (seen.rowCount) return { kind: 'pending' };
      assert.equal(row.phase, 'ready');
    }
    if (operation === 'settleRead') assert.equal(row.phase, 'checking');
    const {
      rows: [{ at, expired }],
    } = await db.query(
      `WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS t)
       SELECT t::text AS at, t>=deadline AS expired FROM tick,recovery_cases
        WHERE tenant=$1 AND command=$2`,
      key,
    );
    const conclusive = authorized && ['found', 'conflict'].includes(observation?.kind);
    let { phase, remaining, answer } = row;
    if (!answer) {
      if (expired) phase = 'manual';
      else if (conclusive) {
        phase = 'solved';
        answer = observation;
      } else if (!remaining) phase = 'manual';
      else if (operation === 'admit') {
        phase = 'checking';
        remaining--;
        await db.query(
          'INSERT INTO reservations(tenant,command,request_id,ordinal) VALUES($1,$2,$3,$4)',
          [...key, input.requestId, row.cap - remaining],
        );
      } else phase = 'ready';

      if (phase === 'manual') {
        const {
          rows: [ticket],
        } = await db.query(
          `INSERT INTO manual_reviews(tenant,command,reason) VALUES($1,$2,$3)
             RETURNING review_id AS id,reason`,
          [...key, expired ? 'deadline' : 'limit'],
        );
        answer = { kind: 'manual', ...ticket };
      }
      if (phase !== row.phase) {
        await db.query(
          'UPDATE recovery_cases SET phase=$3,remaining=$4,answer=$5 WHERE tenant=$1 AND command=$2',
          [...key, phase, remaining, answer],
        );
      }
    }
    await db.query(
      `INSERT INTO decisions(tenant,command,operation,decided,evidence,conclusive,phase,remaining,deadline)
       SELECT tenant,command,$3,$4,$6,$5,phase,remaining,deadline FROM recovery_cases
        WHERE tenant=$1 AND command=$2`,
      [...key, operation, at, conclusive, authorized ? observation?.kind : 'forbidden'],
    );
    if (checkpoint && phase === 'checking') await checkpoint('beforeReserveCommit');
    if (checkpoint && phase === 'manual') await checkpoint('beforeManualCommit');
    if (!authorized || observation?.kind === 'forbidden') return { kind: 'forbidden' };
    return answer ?? { kind: phase === 'checking' ? 'reserved' : 'pending' };
  });
}

// Startup and the next client can reconcile an abandoned charge. Neither
// refunds a slot, creates a new case or extends the enrollment deadline.
export async function sweepAll(db) {
  const { rows } = await db.query(
    `SELECT tenant,command FROM recovery_cases
      WHERE phase='checking' OR (phase='ready' AND deadline<=clock_timestamp())`,
  );
  for (const { tenant, command } of rows) {
    const key = [tenant, command];
    await exclusive(db, key, () => step(db, key, 'sweep'), true);
  }
}

export async function handle(db, input, checkpoint) {
  const { tenant, command, reader, requestId, fingerprint } = input;
  if (
    ![tenant, command, reader, requestId, fingerprint].every(
      (x) => typeof x === 'string' && x.length,
    )
  )
    return { kind: 'forbidden' };
  const key = [tenant, command];
  return exclusive(db, key, async () => {
    await step(db, key, 'sweep', { checkpoint });
    const admission = await step(db, key, 'admit', { input, checkpoint });
    if (admission.kind !== 'reserved') return admission;
    await checkpoint('reserved');

    // At most one read for a committed charge. Skip the read entirely if
    // the server paused past the deadline. Recheck at the decision as well.
    const active = await db.query(
      'SELECT 1 FROM recovery_cases WHERE tenant=$1 AND command=$2 AND deadline>clock_timestamp()',
      key,
    );
    let observation = { kind: 'expired' };
    if (active.rowCount) {
      await db.query("SET lock_timeout='120ms'; SET default_transaction_read_only=on");
      observation = await inspect(db, { tenant, id: reader }, command, fingerprint);
      await db.query('RESET default_transaction_read_only; RESET lock_timeout');
      await checkpoint('inspected');
    }
    const outcome = await step(db, key, 'settleRead', { input, observation, checkpoint });
    await checkpoint('settled');
    return outcome;
  });
}
