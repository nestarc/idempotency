import assert from 'node:assert/strict';
import { check } from './replay.mjs';

// Opaque identifiers are local to one history. Reject foreign results
// instead of assigning a new label to an unexpected UUID.
function labels(ids) {
  const unique = [...new Set(ids)];
  return (value) => {
    const index = unique.indexOf(value);
    assert.ok(value && index >= 0, 'Unknown identifier in observed history');
    return index + 1;
  };
}

function fingerprint({ trials, saved }) {
  const token = labels(trials.map((t) => t.token));
  const payload = labels(trials.map((t) => t.fingerprint));
  const receipt = labels(trials.map((t) => t.candidate.chargeId));
  const proposals = trials.map((t) => ({
    token: token(t.token),
    payload: payload(t.fingerprint),
    candidate: receipt(t.candidate.chargeId),
    lease: t.lease?.live ? { status: t.lease.status, token: token(t.lease.token) } : null,
  }));
  const steps = trials.map((t) => ({
    decision: t.decision,
    receipt: t.result ? receipt(t.result.chargeId) : null,
  }));
  const binding = { payload: payload(saved.fingerprint), receipt: receipt(saved.result.chargeId) };
  return [{ proposals }, { steps, binding }];
}

function lookup({ access, budget, submitted, probes, answer }) {
  const evidence = probes.map((probe) => {
    if (typeof probe === 'string') return probe;
    assert.equal(probe.receipt, probe.result.chargeId);
    return probe.fingerprint === submitted ? 'match' : 'mismatch';
  });
  if (answer.kind === 'found') assert.deepEqual(answer.result, probes.at(-1).result);
  else assert.equal(answer.result, undefined);
  return [
    { access, budget, evidence },
    { kind: answer.kind, reads: answer.reads },
  ];
}

function budget({ cap, events, count, tickets }) {
  const moves = events.map(({ operation, expired, evidence }) =>
    operation === 'interrupt' ? { operation } : { operation, expired, evidence },
  );
  const steps = events.map(({ phase, remaining }) => ({ phase, remaining }));
  return [
    { cap, moves },
    { steps, count, tickets },
  ];
}

// These protocols have live lock/expiry barriers. Keep the instrumented
// scenario drivers in control and compare their ordered inputs as well as
// the independent database snapshots. Never feed predicted outcomes to SQL.
function split(stage, row) {
  if (stage === 'fingerprint') return fingerprint(row);
  if (stage === 'recovery') return lookup(row);
  if (stage === 'budget') return budget(row);
  if (stage === 'limits') {
    const { cap, moves, ...state } = row;
    return [{ cap, moves }, state];
  }
  const { ops, ...state } = row;
  return [{ ops }, state];
}

export function project(stage, rows, rounds) {
  const inputs = [];
  const actual = [];
  for (const [i, row] of rows.entries()) {
    const key = stage + '-' + (i + 1);
    const [input, observed] = split(stage, row);
    inputs.push({ key, ...input });
    actual.push({ key, ...observed });
  }
  if (stage === 'recovery') {
    assert.equal(rounds.length, 100);
    inputs.push({ key: 'contention', rounds: rounds.length });
    actual.push({ key: 'contention', steps: rounds });
  }
  return { inputs, actual };
}

export function checkHistory(stage, rows, rounds) {
  const { inputs, actual } = project(stage, rows, rounds);
  check(stage, inputs, actual);
}
