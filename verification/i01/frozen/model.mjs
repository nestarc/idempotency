import assert from 'node:assert/strict';
import { predictReview } from './reviews.mjs';

// Compare a proposal with the first accepted payload only after verifying
// that the caller owns a live processing lease.
function bind({ proposals }) {
  let binding;
  const steps = proposals.map(({ token, payload, candidate, lease }) => {
    if (lease?.status !== 'PROCESSING' || token !== lease.token)
      return { decision: 'refused', receipt: null };
    if (!binding) {
      binding = { payload, receipt: candidate };
      return { decision: 'inserted', receipt: candidate };
    }
    if (binding.payload !== payload) return { decision: 'conflict', receipt: null };
    return { decision: 'recovered', receipt: binding.receipt };
  });
  return { steps, binding };
}

function recover({ access, budget, evidence, rounds }) {
  if (rounds !== undefined) {
    // A changed request owns the transport key temporarily, but cannot
    // replace the first payload. Its cleanup releases the next round.
    return { steps: Array.from({ length: rounds }, () => ['acquired', 'busy', 'conflict', 'ok']) };
  }
  let reads = 0;
  if (!access) return { kind: 'forbidden', reads };
  for (const probe of evidence) {
    assert.ok(++reads <= budget);
    if (probe === 'revoked') return { kind: 'forbidden', reads };
    if (probe === 'match') return { kind: 'found', reads };
    if (probe === 'mismatch') return { kind: 'conflict', reads };
    assert.ok(['missing', 'unavailable'].includes(probe));
  }
  assert.equal(reads, budget);
  return { kind: 'pending', reads };
}

function monitor({ cap, moves }) {
  let remaining = cap;
  let phase = 'ready';
  const steps = moves.map(({ operation, expired, evidence }) => {
    if (operation === 'admit' && phase === 'ready') {
      if (expired || remaining === 0) phase = 'manual';
      else {
        remaining--;
        phase = 'checking';
      }
    } else if (operation === 'settleRead' && phase === 'checking') {
      if (expired) phase = 'manual';
      else if (['found', 'conflict'].includes(evidence)) phase = 'solved';
      else phase = remaining ? 'ready' : 'manual';
    } else if (operation === 'sweep' && ['ready', 'checking'].includes(phase)) {
      phase = expired || !remaining ? 'manual' : 'ready';
    }
    return { phase, remaining };
  });
  return { steps, count: cap - remaining, tickets: Number(phase === 'manual') };
}

export function predict(stage, input) {
  const models = { fingerprint: bind, recovery: recover, budget: monitor };
  const state = Object.hasOwn(models, stage) ? models[stage](input) : predictReview(stage, input);
  return { key: input.key, ...state };
}
