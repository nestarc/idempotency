import assert from 'node:assert/strict';

// Original and manual writers share a single receipt across all approval rounds.
// A matching retry can finish the action while keeping the first writer's result.
function receipt() {
  let first;
  return {
    apply(payload, writer) {
      first ??= { payload, writer };
      return first.payload === payload;
    },
    observed() {
      const binding = first ? `(bound ${first.payload} ${first.writer})` : 'fresh';
      return { binding, writes: Number(Boolean(first)) };
    },
  };
}

function manual({ ops }) {
  const business = receipt();
  let stage = 'waiting';
  let grant = 'valid';
  for (const op of ops) {
    const [event, payload, writer] = op.split(' ');
    if (event === 'original') business.apply(payload, writer);
    else if (event === 'approve' || event === 'reject') {
      if (stage === 'waiting') stage = event === 'approve' ? 'approved' : 'rejected';
    } else if (event === 'revoke') {
      if (stage === 'approved') stage = 'revoked';
    } else if (event === 'withdraw' || event === 'reissue') {
      if (['approved', 'revoked', 'executed'].includes(stage)) {
        grant = event === 'withdraw' ? 'absent' : 'replaced';
      }
    } else if (event === 'rerun') {
      if (stage === 'approved' && grant === 'valid' && business.apply(payload, writer)) {
        stage = 'executed';
      }
    } else assert.equal(event, 'crash');
  }
  return {
    stage,
    grant,
    ...business.observed(),
    decisions: Number(stage !== 'waiting'),
    executions: Number(stage === 'executed'),
  };
}

function renewal({ ops }) {
  const business = receipt();
  let epoch = 1;
  let stage = 'pending';
  for (const [event, value] of ops) {
    if (event === 'crash') continue;
    if (event === 'original') {
      business.apply(value === 1 ? 'one' : 'two', 'one');
      continue;
    }
    // Delayed calls still name their original round. Only an invalid round can rotate.
    if (value !== epoch || stage === 'done') continue;
    if (event === 'invalidate') stage = 'invalid';
    else if (event === 'renew') {
      if (stage === 'invalid') {
        epoch++;
        stage = 'pending';
      }
    } else if (event === 'approve') {
      if (stage === 'pending') stage = 'approved';
    } else {
      assert.equal(event, 'executeAt');
      if (stage === 'approved' && business.apply('one', 'two')) stage = 'done';
    }
  }
  return { epoch, stage, ...business.observed(), executions: Number(stage === 'done') };
}

function limits({ cap, moves }) {
  let used = 0;
  let phase = 'running';
  for (const move of moves) {
    if (phase !== 'running') break;
    if (move === 'timeout') phase = 'heldDeadline';
    else if (move === 'finishCase') phase = 'done';
    else if (move === 'renew') {
      // An exhausted budget blocks replacement, but the last round can still finish.
      if (used === cap) phase = 'heldLimit';
      else used++;
    } else assert.equal(move, 'idle');
  }
  return {
    remaining: cap - used,
    deadlineUnchanged: true,
    phase,
    used,
    executions: Number(phase === 'done'),
  };
}

function retention({ ops }) {
  let status = 'fresh';
  let fingerprint;
  let count = 0;
  const outcomes = ops.map((op) => {
    const [event, payload] = op.split(' ');
    if (event === 'deliver') {
      if (status === 'closed') return 'refused';
      if (status === 'fresh') {
        fingerprint = payload;
        status = 'full';
        count++;
        return 'inserted';
      }
      if (payload !== fingerprint) return 'conflict';
      return status === 'full' ? 'replayed' : 'unavailable';
    }
    if (event === 'retire') status = 'closed';
    else if (event === 'erase') {
      if (status !== 'closed') status = 'fresh';
    } else if (event === 'redact') {
      if (status === 'full') status = 'compact';
    } else assert.equal(event, 'sweep');
    return 'noop';
  });
  const state = ['full', 'compact'].includes(status) ? `${status} ${fingerprint}` : status;
  return { outcomes, state, count };
}

function failover({ ops }) {
  // The recorded operations distinguish the initial owner and two promotions.
  const epochs = ['one', 'two', '(s two)'];
  let epoch = 1;
  let duplicates = 0;
  const outcomes = ops.map((op) => {
    if (op === 'offline') return 'refused';
    if (op === 'unsafe') {
      duplicates++;
      return 'inserted';
    }
    const match = /^(promote|retry) (.+) (on|off)$/.exec(op);
    assert.ok(match && epochs.includes(match[2]), op);
    const [, event, expected, complete] = match;
    if (complete === 'off' || expected !== epochs[epoch - 1]) return 'refused';
    if (event === 'retry') return 'replayed';
    epoch++;
    return 'promoted';
  });
  return { outcomes, epoch, duplicates };
}

const models = { manual, renewal, limits, retention, failover };

export function predictReview(stage, input) {
  assert.ok(Object.hasOwn(models, stage), stage);
  return models[stage](input);
}
