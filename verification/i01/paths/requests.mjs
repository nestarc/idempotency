import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fingerprint, transaction } from '../postgres/fixture.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const { Logger } = require('@nestjs/common');
const { Reflector } = require('@nestjs/core');
const { ExecutionContextHost } = require('@nestjs/core/helpers/execution-context-host');
const { firstValueFrom, from } = require('rxjs');
const { IdempotencyInterceptor } = require('../../../src/idempotency.interceptor.ts');
const { IDEMPOTENT_METADATA_KEY } = require('../../../src/idempotency.constants.ts');
const { createRequestKey } = require('../../../src/utils/request-key.ts');
const { decodeReplayBody } = require('../../../src/utils/replay-body.ts');

export const processing = 2;
export const retention = 3;
export const scopedKey = (raw) => createRequestKey(['global'], raw).key;
export function receiptOf(body) {
  const decoded = decodeReplayBody(body);
  assert.ok(decoded.replayable);
  return decoded.value;
}

class Controller {
  charge() {}
}
const handler = Controller.prototype.charge;
Reflect.defineMetadata(IDEMPOTENT_METADATA_KEY, { enabled: true }, handler);

// Many expected stale completions. Keep unexpected storage errors visible.
export function silenceWarnings(t) {
  t.mock.method(Logger.prototype, 'warn', () => {});
}

function request(storage, rawKey, handle) {
  return intercept(
    storage,
    rawKey,
    { amount: 100 },
    {
      fingerprint: () => fingerprint,
      processingTtl: processing,
      ttl: retention,
    },
    handle,
  );
}

// Shared Nest request boundary. Only I01-4 supplies a constant fingerprint.
export function intercept(storage, rawKey, body, options, handle) {
  const interceptor = new IdempotencyInterceptor(new Reflector(), storage, {
    storage,
    scope: 'global',
    replayHeaders: false,
    ...options,
  });
  const req = {
    method: 'POST',
    originalUrl: '/charge',
    headers: { 'idempotency-key': rawKey },
    body,
  };
  const headers = {};
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
  };
  const context = new ExecutionContextHost([req, res], Controller, handler);
  const response = firstValueFrom(
    interceptor.intercept(context, {
      handle: () => {
        res.statusCode = 201;
        return handle();
      },
    }),
  );
  return { response, res, headers };
}

// Exercise the real interceptor while the previous record is still live.
// A direct create also checks the model's busy reply at the adapter boundary.
export async function probe(store, state) {
  const { response, res, headers } = request(store, state.rawKey, () =>
    assert.fail('Probe entered the handler'),
  );
  if (state.raw.status === 'PROCESSING') {
    await assert.rejects(response, (error) => error.getStatus() === 409);
    assert.equal(headers['idempotency-status'], 'conflict');
  } else {
    assert.equal(await response, receiptOf(state.raw.response_body));
    assert.equal(res.statusCode, 201);
    assert.equal(headers['idempotency-status'], 'replayed');
    assert.equal(headers['idempotency-replayed'], 'true');
  }
  const result = await store.create(state.key, fingerprint, processing);
  assert.equal(result.acquired, false);
  assert.equal(result.token, undefined);
}

// now() has the same value for the measurement and the adapter statement.
// Commit before resuming the suspended handler.
async function timed(db, work) {
  return transaction(db, async () => {
    const { rows } = await db.query('SELECT (extract(epoch FROM now()) * 1000000)::bigint AS us');
    return { start: Number(rows[0].us), result: await work() };
  });
}

// Observe real storage calls. A suspended handler owns no open transaction.
// The schedule advances its application transaction and response separately.
export async function claim({ db, store }, state) {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let acquisition, completion, cleanup;
  const storage = {
    get: (key) => store.get(key),
    async create(...args) {
      assert.deepEqual(args, [state.key, fingerprint, processing]);
      acquisition = await timed(db, () => store.create(...args));
      return acquisition.result;
    },
    async complete(...args) {
      const { start, result } = await timed(db, () => store.complete(...args));
      completion = { args, start, result };
      return result;
    },
    async delete(...args) {
      cleanup = { args, result: await store.delete(...args) };
      return cleanup.result;
    },
  };
  const { response, headers } = request(storage, state.rawKey, () => {
    entered.resolve(true);
    return from(gate.promise);
  });
  const started = await Promise.race([entered.promise, response.then(() => false)]);
  assert.ok(started, 'Unexpected replay on claim');
  assert.ok(acquisition.result.acquired);
  const { token } = acquisition.result;
  state.created = acquisition.start;
  state.completed = undefined;

  async function finish(receipt) {
    if (!receipt) {
      const failure = new Error('Handler failed');
      gate.reject(failure);
      await assert.rejects(response, (error) => error === failure);
      assert.equal(completion, undefined);
      assert.deepEqual(cleanup.args, [state.key, token]);
      return cleanup.result;
    }
    gate.resolve(receipt);
    assert.equal(await response, receipt);
    assert.equal(cleanup, undefined);
    const {
      args: [key, owner, payload, ttl],
      start,
      result,
    } = completion;
    assert.deepEqual(
      [key, owner, receiptOf(payload.body), ttl],
      [state.key, token, receipt, retention],
    );
    assert.equal(headers['idempotency-status'], result === 'ok' ? 'created' : 'stale');
    if (result === 'ok') state.completed = start;
    return result;
  }
  return { token, finish };
}
