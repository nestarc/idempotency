import assert from 'node:assert/strict';
import { policies, storageStep, visible } from '../../model.mjs';

// Reconstruct the historical order from the four pause points and A/B/C
// queue priority. Each path has its own request, issued tokens and receipts.
function pauses(worker) {
  const use = 'use' + worker;
  const end = 'end' + worker;
  return [
    [[], [use, end]],
    [[use], [end]],
    [[use, end], []],
    [[], ['error' + worker]],
  ];
}

function* shuffle(queues) {
  if (queues.every((queue) => !queue.length)) yield [];
  for (const [i, queue] of queues.entries()) {
    if (!queue.length) continue;
    const [op, ...rest] = queue;
    for (const tail of shuffle(queues.with(i, rest))) yield [op, ...tail];
  }
}

function schedules() {
  const paths = [];
  const factorial = [1, 1, 2, 6, 24, 120, 720];
  for (const [earlyA, a] of pauses('A')) {
    for (const [earlyB, b] of pauses('B')) {
      const prefix = [
        'claimA',
        ...earlyA,
        'probeB',
        'expire',
        'claimB',
        ...earlyB,
        'probeC',
        'expire',
        'claimC',
      ];
      const tails = [...shuffle([a, b, ['useC', 'endC']])];
      assert.equal(
        tails.length,
        factorial[a.length + b.length + 2] / (factorial[a.length] * factorial[b.length] * 2),
      );
      for (const tail of tails) paths.push([...prefix, ...tail]);
    }
  }
  assert.equal(paths.length, 283);
  assert.equal(new Set(paths.map((ops) => ops.join(' '))).size, paths.length);
  return paths;
}

// I01-1's storage clock jumps to the actual deadline. I01-4 observes only
// complete lifetimes, expressed as two processing or three retention ticks.
function replay(ops, { checkOwner, unique }) {
  const receipts = new Map();
  const writers = [];
  let row = null;
  let now = 0;
  let issued = 0;
  return ops.map((op) => {
    const token = 'ABC'.indexOf(op.at(-1)) + 1;
    const before = visible(row, now);
    let event, reply;
    if (op === 'expire') {
      event = ['wait', before.status === 'PROCESSING' ? 2 : 3];
      now = before.expiresAt;
      reply = 'elapsed';
    } else if (op.startsWith('claim') || op.startsWith('probe')) {
      event = ['create', 2];
      ({ row, reply } = storageStep(row, now, { method: 'create', token: issued + 1 }));
      if (reply === 'acquired') assert.equal(++issued, token);
    } else if (op.startsWith('use')) {
      event = ['apply', token, token];
      const owns = before?.status === 'PROCESSING' && before.token === token;
      if (checkOwner && !owns) {
        reply = 'denied';
      } else {
        const reuse = unique && writers.length > 0;
        const receipt = reuse ? writers[0] : token;
        receipts.set(token, receipt);
        if (!reuse) writers.push(token);
        reply = [reuse ? 'reused' : 'wrote', receipt];
      }
    } else {
      assert.match(op, /^(end|error)[ABC]$/);
      const receipt = receipts.get(token);
      event = receipt ? ['complete', token, receipt, 3] : ['remove', token];
      const method = receipt ? 'complete' : 'delete';
      ({ row, reply } = storageStep(row, now, { method, token, receipt }));
    }
    const live = visible(row, now);
    const lease = !live
      ? ['vacant', issued]
      : live.status === 'PROCESSING'
        ? ['processing', live.token, 2]
        : ['cached', live.token, live.receipt, 3];
    const book = unique && writers.length ? ['saved', writers[0]] : 'empty';
    return { op, event, reply, lease, book, writers: [...writers] };
  });
}

export function reconstruct() {
  const paths = schedules();
  const inputs = [];
  const expected = [];
  for (const policy of ['both', 'owner', 'key', 'unprotected']) {
    for (const [i, ops] of paths.entries()) {
      const key = policy + '-' + (i + 1);
      inputs.push({ key, policy, ops });
      expected.push({ key, policy, steps: replay(ops, policies[policy]) });
    }
  }
  return { inputs, expected };
}
