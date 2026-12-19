// Optional adapter check. Load the checked-out source with the project's
// dev dependencies so that an old dist/ cannot silently change the result.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { policies, processingTtl, responseTtl, schedules, simulate } from './model.mjs';

const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const { MemoryStorage } = require('../../src/storage/memory.storage.ts');

test('I01-1 / MemoryStorage replies and live records match all generated histories', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const key = 'tenant-1/command-1';
  const fingerprint = 'same-request';
  let observations = 0;
  for (const policy of Object.keys(policies)) {
    for (const { commands } of schedules()) {
      const store = new MemoryStorage();
      const tokens = new Map();
      try {
        for (const { now, command, request, reply, after } of simulate(commands, policy).trace) {
          if (!request) continue; // Business actions are modeled, not executed by this adapter.
          t.mock.timers.setTime(now * 1000);
          const context = [policy, ...commands, 'at', command].join(' ');
          const { token, method, receipt } = request;
          let actual;
          if (method === 'create') {
            // Do not call get() before takeover. The expired entry may still exist.
            const result = await store.create(key, fingerprint, processingTtl);
            if (result.acquired) {
              assert.ok(result.token && ![...tokens.values()].includes(result.token), context);
              tokens.set(token, result.token);
            }
            actual = result.acquired ? 'acquired' : 'busy';
          } else if (method === 'complete') {
            actual = await store.complete(
              key,
              tokens.get(token),
              { statusCode: 201, body: receipt },
              responseTtl,
            );
          } else {
            actual = await store.delete(key, tokens.get(token));
          }
          assert.equal(actual, reply, context);
          const row = await store.get(key);
          assert.ok(row && after, context);
          assert.equal(row.key, key, context);
          assert.equal(row.token, tokens.get(after.token), context);
          assert.equal(row.fingerprint, fingerprint, context);
          assert.equal(row.status, after.status, context);
          assert.equal(row.createdAt.getTime(), after.createdAt * 1000, context);
          assert.equal(row.expiresAt.getTime(), after.expiresAt * 1000, context);
          assert.equal(row.statusCode, after.status === 'COMPLETED' ? 201 : undefined, context);
          assert.equal(row.responseBody, after.receipt, context);
          assert.equal(row.responseHeaders, undefined, context);
          observations++;
        }
      } finally {
        await store.onModuleDestroy();
      }
    }
  }
  assert.equal(observations, 192);
  t.diagnostic(
    observations + ' storage operations checked, including takeover without a prior read',
  );
});
