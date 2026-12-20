import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import type { Pool } from 'pg';
import { defer, firstValueFrom, NEVER, of, type Observable } from 'rxjs';
import {
  IdempotencyInterceptor,
  IdempotencyLeaseLostError,
  Idempotent,
  requireIdempotencyLease,
  type IdempotencyLease,
} from '../src';
import { PostgresStorage, type PostgresLeaseTransaction } from '../src/postgres';
import { buildExecutionContext } from './support/execution-context.factory';
import { FakeStorage } from './support/fake-storage';

class Controller {
  @Idempotent({ required: false })
  submit() {}
}

function fixture(key = 'retry') {
  const fake = new FakeStorage();
  const client = {
    query: jest.fn(async (sql: string) => ({ command: sql, rows: [{}] })),
    release: jest.fn(),
  };
  const pool = { connect: jest.fn(async () => client) };
  const storage = new PostgresStorage({ pool: pool as unknown as Pool });
  jest.spyOn(storage, 'get').mockImplementation(fake.get);
  jest.spyOn(storage, 'create').mockImplementation(fake.create);
  jest.spyOn(storage, 'complete').mockImplementation(fake.complete);
  jest.spyOn(storage, 'delete').mockImplementation(fake.delete);
  const interceptor = new IdempotencyInterceptor(new Reflector(), storage, {
    storage,
    scope: 'global',
  });
  const req = Object.freeze({
    method: 'POST',
    headers: { 'idempotency-key': key || undefined },
    body: {},
  });
  const { context } = buildExecutionContext({ req, handler: Controller.prototype.submit });
  const intercept = (handle: () => Observable<unknown>) =>
    interceptor.intercept(context, { handle });
  const run = (handler: (lease: IdempotencyLease) => Promise<unknown>) =>
    firstValueFrom(intercept(() => defer(() => handler(requireIdempotencyLease(req)))));
  return { req, storage, client, fake, pool, context, interceptor, intercept, run };
}

describe('request-bound processing lease', () => {
  it('keeps credentials off frozen requests and serializable handles and revokes before capture', async () => {
    const { req, storage, run, fake } = fixture();
    let saved!: IdempotencyLease;
    const original = fake.complete;
    jest.spyOn(storage, 'complete').mockImplementation((...args) => {
      expect(() => requireIdempotencyLease(req)).toThrow();
      return original(...args);
    });
    await run(async (lease) => {
      saved = lease;
      expect(requireIdempotencyLease(req)).toBe(lease);
      expect(Object.isFrozen(lease)).toBe(true);
      expect(Reflect.ownKeys(lease)).toEqual([]);
      expect(JSON.stringify(lease)).toBe('{}');
      expect(() => requireIdempotencyLease({ ...req })).toThrow();
      return storage.withLease(lease, async () => 1);
    });
    expect(fake.complete).toHaveBeenCalledTimes(1);
    await expect(storage.withLease(saved, async () => 2)).rejects.toThrow(/inactive/);
  });

  it('does not issue a handle on bypass', async () => {
    const { run, fake } = fixture('');
    await expect(run(async () => 1)).rejects.toThrow(/No active/);
    expect(fake.ledger).toEqual([]);
  });

  it('revokes on synchronous failure before ordinary cleanup', async () => {
    const { req, intercept, fake } = fixture();
    const failure = new Error('sync');
    await expect(
      firstValueFrom(
        intercept(() => {
          requireIdempotencyLease(req);
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    expect(() => requireIdempotencyLease(req)).toThrow();
    expect(fake.delete).toHaveBeenCalledTimes(1);
  });

  it('rejects invented handles, a different adapter and concurrent reuse before checkout', async () => {
    const { run, storage, pool } = fixture();
    const other = fixture().storage;
    const work = jest.fn(async () => 1);
    await run(async (lease) => {
      await expect(storage.withLease({ ...lease }, work)).rejects.toThrow();
      await expect(other.withLease(lease, work)).rejects.toThrow();
      const first = storage.withLease(lease, work);
      await expect(storage.withLease(lease, work)).rejects.toThrow();
      return first;
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it('rejects ambiguous nested acquisitions and restores the outer handle', async () => {
    const { req, context, run } = fixture();
    const inner = fixture();
    await run(async (lease) => {
      await firstValueFrom(
        inner.interceptor.intercept(context, {
          handle: () => {
            expect(() => requireIdempotencyLease(req)).toThrow(/Ambiguous/);
            return of(1);
          },
        }),
      );
      expect(requireIdempotencyLease(req)).toBe(lease);
    });
    expect(() => requireIdempotencyLease(req)).toThrow();
  });

  it('requires host rollback if recovery of the savepoint also fails', async () => {
    const { storage, run, fake } = fixture();
    const failure = new Error('rejected');
    const disconnected = new Error('disconnected');
    const tx = {
      query: jest.fn().mockResolvedValue({ rows: [{}] }),
    };
    await expect(
      run((lease) =>
        storage.withLeaseInTransaction(lease, tx, async () => {
          tx.query.mockRejectedValueOnce(disconnected);
          throw failure;
        }),
      ),
    ).rejects.toMatchObject({ errors: [failure, disconnected] });
    expect(tx.query).toHaveBeenLastCalledWith(expect.stringMatching(/^ROLLBACK TO SAVEPOINT/));
    expect(fake.complete).not.toHaveBeenCalled();
    expect(fake.delete).not.toHaveBeenCalled();
  });

  it('rejects a pool before sending transaction statements', async () => {
    const { run, storage } = fixture();
    const pool = { totalCount: 1, connect: jest.fn(), query: jest.fn() };
    await expect(
      run((lease) => storage.withLeaseInTransaction(lease, pool, async () => 1)),
    ).rejects.toThrow(/checked-out/);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('does not let a retained query facade reach a released connection', async () => {
    const { run, storage, client } = fixture();
    let saved!: PostgresLeaseTransaction;
    await run((lease) =>
      storage.withLease(lease, async (tx) => {
        saved = tx;
      }),
    );
    await expect(saved.query('SELECT 1')).rejects.toThrow(/closed/);
    expect(client.query).toHaveBeenLastCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it.each(['COMMIT', 'ROLLBACK', 'SELECT 1; COMMIT'])(
    'prevents accidental transaction control via %s',
    async (sql) => {
      const { run, storage, client } = fixture();
      await expect(run((lease) => storage.withLease(lease, (tx) => tx.query(sql)))).rejects.toThrow(
        /transaction control/,
      );
      expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
      expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    },
  );

  it.each(['COMMIT', 'ROLLBACK'])(
    'discards connections after a failed %s and preserves the record',
    async (phase) => {
      const { run, storage, client, fake } = fixture();
      const failure = new Error('business failed');
      const disconnected = new Error('no acknowledgement');
      client.query.mockImplementation(async (sql) => {
        if (sql === phase) throw disconnected;
        return { command: sql, rows: [{}] };
      });
      await expect(
        run((lease) =>
          storage.withLease(lease, async () => {
            if (phase === 'ROLLBACK') throw failure;
            return 1;
          }),
        ),
      ).rejects.toBe(phase === 'ROLLBACK' ? failure : disconnected);
      expect(client.query).toHaveBeenLastCalledWith(phase);
      expect(client.release).toHaveBeenCalledWith(true);
      expect(fake.delete).not.toHaveBeenCalled();
      expect(fake.complete).not.toHaveBeenCalled();
    },
  );

  it('refuses a COMMIT response that actually rolled back', async () => {
    const { run, storage, client, fake } = fixture();
    client.query.mockResolvedValue({ command: 'ROLLBACK', rows: [{}] });
    await expect(run((lease) => storage.withLease(lease, async () => 1))).rejects.toThrow(
      /did not commit/,
    );
    expect(fake.complete).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('does not cache a response if a handler swallows a failed transaction', async () => {
    const { run, storage, fake } = fixture();
    await expect(
      run((lease) =>
        storage
          .withLease(lease, async () => {
            throw new Error('unexpected');
          })
          .catch(() => 'fallback'),
      ),
    ).rejects.toThrow(/without a successful/);
    expect(fake.complete).not.toHaveBeenCalled();
    expect(fake.delete).not.toHaveBeenCalled();
  });

  it('refuses a premature success and rolls back work still waiting for checkout', async () => {
    const { req, storage, intercept, fake, client } = fixture();
    const work = jest.fn(async () => 1);
    let pending!: Promise<unknown>;
    await expect(
      firstValueFrom(
        intercept(() => {
          pending = storage.withLease(requireIdempotencyLease(req), work);
          return of('early');
        }),
      ),
    ).rejects.toThrow(/without a successful/);
    await expect(pending).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(work).not.toHaveBeenCalled();
    expect(fake.complete).not.toHaveBeenCalled();
  });

  it('revokes on unsubscribe and rolls back when the callback resumes', async () => {
    const { req, storage, intercept, client, fake } = fixture();
    let resume!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let pending!: Promise<void>;
    const subscription = intercept(() => {
      pending = storage.withLease(requireIdempotencyLease(req), async () => {
        entered();
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      });
      return NEVER;
    }).subscribe();
    await started;
    subscription.unsubscribe();
    expect(() => requireIdempotencyLease(req)).toThrow();
    resume();
    await expect(pending).rejects.toBeInstanceOf(IdempotencyLeaseLostError);
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(fake.complete).not.toHaveBeenCalled();
  });
});
