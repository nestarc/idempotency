import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { Pool, type PoolClient } from 'pg';
import { defer, firstValueFrom } from 'rxjs';
import {
  IdempotencyInterceptor,
  IdempotencyLeaseLostError,
  Idempotent,
  requireIdempotencyLease,
  type IdempotencyLease,
  type IdempotencyRecord,
} from '../../src';
import { PostgresStorage } from '../../src/postgres';
import { buildExecutionContext } from '../support/execution-context.factory';
import { globalRequestKey } from '../support/request-key';

const database = process.env.TEST_DATABASE_URL;
const describeReal = database ? describe : describe.skip;
const suffix = randomUUID().replaceAll('-', '');
const records = `leases_${suffix}`;
const effects = `effects_${suffix}`;
const key = globalRequestKey('submit');
const insert = `INSERT INTO ${effects} VALUES ('business')`;
const waitForExpiry = `SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at - clock_timestamp())) + 0.01)
  FROM ${records} WHERE key = $1`;

class Controller {
  @Idempotent()
  submit() {}
}

describeReal('PostgreSQL processing lease', () => {
  let pool: Pool;
  let storage: PostgresStorage;

  beforeAll(async () => {
    pool = new Pool({
      connectionString: database,
      connectionTimeoutMillis: 3000,
      query_timeout: 5000,
    });
    storage = new PostgresStorage({ pool, tableName: records });
    await PostgresStorage.createSchema(pool, records);
    // No uniqueness constraint here. A second insert must be observable.
    await pool.query(`CREATE TABLE ${effects} (label text NOT NULL)`);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE ${records}, ${effects}`);
  });

  afterAll(async () => {
    try {
      await pool.query(`DROP TABLE IF EXISTS ${records}, ${effects}`);
    } finally {
      await pool.end();
    }
  });

  function request(handler: (lease: IdempotencyLease) => Promise<unknown>, processingTtl = 60) {
    const interceptor = new IdempotencyInterceptor(new Reflector(), storage, {
      storage,
      scope: 'global',
      processingTtl,
    });
    const req = { method: 'POST', headers: { 'idempotency-key': 'submit' }, body: { amount: 1 } };
    const { context } = buildExecutionContext({
      req,
      handler: Controller.prototype.submit,
      controller: Controller,
    });
    return firstValueFrom(
      interceptor.intercept(context, {
        handle: () => defer(() => handler(requireIdempotencyLease(req))),
      }),
    );
  }

  async function committed() {
    return (await pool.query(`SELECT label FROM ${effects} ORDER BY label`)).rows;
  }

  async function host<T>(work: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const value = await work(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  it('holds the processing row while writing and replays the committed response', async () => {
    const handle = jest.fn((lease: IdempotencyLease) =>
      storage.withLease(lease, async (tx) => {
        await tx.query(insert);
        expect(await committed()).toEqual([]);
        await expect(
          pool.query(`SELECT key FROM ${records} FOR UPDATE NOWAIT`),
        ).rejects.toMatchObject({ code: '55P03' });
        return { receipt: 'one' };
      }),
    );
    await expect(request(handle)).resolves.toEqual({ receipt: 'one' });
    await expect(request(handle)).resolves.toEqual({ receipt: 'one' });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(await committed()).toEqual([{ label: 'business' }]);
  });

  it('preserves the record when the server fails after the business commit', async () => {
    const failure = new Error('response lost');
    await expect(
      request(async (lease) => {
        await storage.withLease(lease, async (tx) => {
          await tx.query(insert);
        });
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect((await storage.get(key))?.status).toBe('PROCESSING');
    const work = jest.fn(async () => 'unexpected');
    await expect(request(work)).rejects.toMatchObject({ status: 409 });
    expect(work).not.toHaveBeenCalled();
    expect(await committed()).toEqual([{ label: 'business' }]);
  });

  it('rolls back tentative writes on a callback error', async () => {
    const failure = new Error('business rejected');
    await expect(
      request((lease) =>
        storage.withLease(lease, async (tx) => {
          await tx.query(insert);
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    expect(await committed()).toEqual([]);
    expect((await storage.get(key))?.status).toBe('PROCESSING');
  });

  it.each(['takeover', 'missing row', 'changed fingerprint', 'completed row'])(
    'refuses work after %s and leaves the current record intact',
    async (change) => {
      const work = jest.fn(async () => 'unexpected');
      let expected: IdempotencyRecord | null = null;
      const result = request(async (lease) => {
        const original = (await storage.get(key))!;
        if (change === 'takeover') {
          await pool.query(`UPDATE ${records} SET expires_at = clock_timestamp()`);
          const replacement = await storage.create(key, original.fingerprint, 60);
          expect(replacement.acquired).toBe(true);
          expect(replacement.token).not.toBe(original.token);
        } else if (change === 'missing row') {
          await pool.query(`DELETE FROM ${records}`);
        } else if (change === 'changed fingerprint') {
          await pool.query(`UPDATE ${records} SET fingerprint = 'other'`);
        } else {
          expect(await storage.complete(key, original.token, { statusCode: 201 }, 60)).toBe('ok');
        }
        expected = await storage.get(key);
        return storage.withLease(lease, work);
      });
      await expect(result).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
      expect(work).not.toHaveBeenCalled();
      expect(await storage.get(key)).toEqual(expected);
    },
  );

  it('checks the wall clock after waiting for a row lock, before running work', async () => {
    const work = jest.fn(async () => 'unexpected');
    const result = request(async (lease) => {
      let pending!: Promise<unknown>;
      await host(async (blocker) => {
        await blocker.query(`SELECT key FROM ${records} WHERE key = $1 FOR UPDATE`, [key]);
        const {
          rows: [holder],
        } = await blocker.query('SELECT pg_backend_pid() AS pid');
        pending = storage.withLease(lease, work);
        pending.catch(() => {}); // Observe early failures until the blocker releases the row.
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const { rows } = await pool.query(
            `SELECT a.query_start < r.expires_at AS started_live
               FROM pg_stat_activity a CROSS JOIN ${records} r
              WHERE $1 = ANY(pg_blocking_pids(a.pid)) AND r.key = $2`,
            [holder.pid, key],
          );
          if (rows.length) {
            expect(rows).toEqual([{ started_live: true }]);
            await blocker.query(waitForExpiry, [key]);
            return;
          }
          await delay(10);
        }
        throw new Error('Lease worker did not wait for the processing row');
      });
      return pending;
    }, 1);
    await expect(result).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
    expect(work).not.toHaveBeenCalled();
  }, 10_000);

  it('rolls back when the lease expires after a tentative write', async () => {
    const work = jest.fn();
    await expect(
      request(
        (lease) =>
          storage.withLease(lease, async (tx) => {
            await tx.query(insert);
            work();
            await tx.query(waitForExpiry, [key]);
          }),
        1,
      ),
    ).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
    expect(work).toHaveBeenCalledTimes(1);
    expect(await committed()).toEqual([]);
  });

  it('uses a savepoint so a host catching lease loss cannot commit tentative writes', async () => {
    const written = jest.fn();
    const result = request(async (lease) => {
      const loss = await host(async (client) => {
        await client.query(`INSERT INTO ${effects} VALUES ('earlier')`);
        return storage
          .withLeaseInTransaction(lease, client, async (tx) => {
            await tx.query(insert);
            written();
            await tx.query(waitForExpiry, [key]);
          })
          .catch((error: unknown) => error);
      });
      throw loss;
    }, 1);
    await expect(result).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
    expect(written).toHaveBeenCalledTimes(1);
    expect(await committed()).toEqual([{ label: 'earlier' }]);
  });

  it('refuses an autocommit client before business work', async () => {
    const work = jest.fn(async () => 'unexpected');
    const client = await pool.connect();
    try {
      await expect(
        request((lease) => storage.withLeaseInTransaction(lease, client, work)),
      ).rejects.toThrow();
      expect(work).not.toHaveBeenCalled();
    } finally {
      client.release();
    }
  });

  it.each(['commit', 'rollback'])('leaves the outer %s to the host', async (decision) => {
    const failure = new Error('host rejected');
    const result = request((lease) =>
      host(async (client) => {
        const receipt = await storage.withLeaseInTransaction(lease, client, async (tx) => {
          await tx.query(insert);
          return { receipt: 'host' };
        });
        expect(await committed()).toEqual([]);
        expect((await client.query(`SELECT * FROM ${effects}`)).rows).toEqual([
          { label: 'business' },
        ]);
        if (decision === 'rollback') throw failure;
        return receipt;
      }),
    );
    if (decision === 'rollback') {
      await expect(result).rejects.toBe(failure);
      expect(await committed()).toEqual([]);
    } else {
      await expect(result).resolves.toEqual({ receipt: 'host' });
      expect(await committed()).toEqual([{ label: 'business' }]);
    }
  });
});
