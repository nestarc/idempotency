// I01-1. Two workers, one scoped request, one tenant/command, identical content.
// Times are logical seconds. A token names an acquisition, never a worker.
export const processingTtl = 10;
export const responseTtl = 60;

export function visible(row, now) {
  return row && now < row.expiresAt ? row : null;
}

// Model the storage contract separately from the business transaction.
// An expired physical row can remain until the next successful create.
export function storageStep(row, now, request) {
  const live = visible(row, now);
  const { method, token } = request;
  if (method === 'create') {
    if (live) return { row, reply: 'busy' };
    return {
      row: {
        token,
        status: 'PROCESSING',
        createdAt: now,
        expiresAt: now + processingTtl,
      },
      reply: 'acquired',
    };
  }
  if (method === 'delete') {
    if (!live) return { row, reply: 'ok' };
    return live.token === token ? { row: null, reply: 'ok' } : { row, reply: 'stale' };
  }
  if (method !== 'complete') throw new Error('Unknown storage operation');
  if (live?.status !== 'PROCESSING' || live.token !== token) return { row, reply: 'stale' };
  return {
    row: {
      ...live,
      status: 'COMPLETED',
      receipt: request.receipt,
      expiresAt: now + responseTtl,
    },
    reply: 'ok',
  };
}

// All four policies have the same token checks on complete/delete.
// Only the business commit rule varies.
export const policies = {
  unprotected: { checkOwner: false, unique: false },
  owner: { checkOwner: true, unique: false },
  key: { checkOwner: false, unique: true },
  both: { checkOwner: true, unique: true },
};

export function simulate(commands, policyName) {
  if (!Object.hasOwn(policies, policyName)) throw new Error('Unknown business policy');
  const policy = policies[policyName];
  const workers = new Map();
  const commits = [];
  const trace = [];
  let now = 0;
  let issued = 0;
  let row = null;

  for (const command of commands) {
    if (typeof command === 'number') {
      if (!Number.isSafeInteger(command) || command < now) throw new Error('Invalid clock');
      now = command;
      continue;
    }

    const [name, action] = command.split('.');
    const worker = workers.get(name);
    // Preserve the pre-operation snapshot even if a future rule mutates a row.
    const before = structuredClone(visible(row, now));
    let request;
    let reply;
    if (action === 'create') {
      if (worker) throw new Error('Each worker starts one request');
      request = { method: 'create', token: ++issued };
    } else {
      if (!worker || worker.done) throw new Error('Inactive worker');
      const { token } = worker;
      if (action === 'apply') {
        if (worker.outcome) throw new Error('Business step already attempted');
        // One atomic business step. No preflight read can substitute for this check.
        const owns = before?.status === 'PROCESSING' && before.token === token;
        if (policy.checkOwner && !owns) {
          reply = 'denied';
        } else if (policy.unique && commits.length > 0) {
          worker.receipt = commits[0].receipt;
          reply = 'reused';
        } else {
          worker.receipt = 'receipt-' + (commits.length + 1);
          commits.push({ worker: name, now, receipt: worker.receipt });
          reply = 'committed';
        }
        worker.outcome = reply;
      } else if (action === 'finish' && worker.outcome) {
        // A failed handler cleans up. A successful handler keeps its result
        // even if storing that result later returns stale.
        request =
          worker.outcome === 'denied'
            ? { method: 'delete', token }
            : { method: 'complete', token, receipt: worker.receipt };
        worker.done = true;
      } else if (action === 'fail' && !worker.outcome) {
        request = { method: 'delete', token };
        worker.done = true;
      } else {
        throw new Error('Invalid worker step ' + command);
      }
    }
    if (request) {
      ({ row, reply } = storageStep(row, now, request));
      if (reply === 'acquired') workers.set(name, { token: request.token });
    }
    trace.push({
      command,
      now,
      request,
      reply,
      before,
      after: visible(row, now),
    });
  }
  return { trace, commits, record: visible(row, now) };
}

// Interleave two ordered lists without changing either worker's program order.
function* interleave(left, right) {
  if (!left.length || !right.length) {
    yield [...left, ...right];
    return;
  }
  for (const rest of interleave(left.slice(1), right)) yield [left[0], ...rest];
  for (const rest of interleave(left, right.slice(1))) yield [right[0], ...rest];
}

export function* schedules() {
  for (const [pause, early, resume] of [
    ['before', [], ['A.apply', 'A.finish']],
    ['after', ['A.apply'], ['A.finish']],
    ['error', [], ['A.fail']],
  ]) {
    const prefix = ['A.create', ...early, processingTtl, 'B.create', processingTtl + 1];
    for (const steps of interleave(resume, ['B.apply', 'B.finish'])) {
      yield { pause, commands: [...prefix, ...steps] };
    }
  }
}
