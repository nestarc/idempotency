import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Module,
  Post,
  Req,
  UnprocessableEntityException,
  UseInterceptors,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import {
  IdempotencyInterceptor,
  IdempotencyModule,
  Idempotent,
  requireIdempotencyLease,
  type IdempotencyLease,
} from '@nestarc/idempotency';
import { PostgresStorage, type PostgresLeaseTransaction } from '@nestarc/idempotency/postgres';
import type { Pool } from 'pg';

// @ts-expect-error The handler's lease does not reveal the processing token.
export type RawToken = IdempotencyLease['token'];

export async function verifyLease(pool: Pool) {
  for (const adapter of ['express', 'fastify'] as const) await verifyAdapter(pool, adapter);
}

async function verifyAdapter(pool: Pool, adapter: 'express' | 'fastify') {
  const tableName = 'lease_' + randomUUID().replaceAll('-', '');
  const storage = new PostgresStorage({ pool, tableName, autoCreateSchema: true });
  let calls = 0;

  @Controller('seats')
  @UseInterceptors(IdempotencyInterceptor)
  class Seats {
    @Post()
    @Idempotent({ required: true })
    async reserve(
      @Req() request: object,
      @Body('command') command: string,
      @Body('seat') seat: string,
    ) {
      const lease = requireIdempotencyLease(request);
      // The seat identifier is the complete business payload for this command.
      const reserve = async (tx: PostgresLeaseTransaction) => {
        const inserted = await tx.query<{ receipt: string }>(
          `INSERT INTO ${tableName}_receipts VALUES ($1, $2, $3)
           ON CONFLICT (command) DO NOTHING RETURNING receipt`,
          [command, seat, randomUUID()],
        );
        if (inserted.rows.length) {
          await tx.query(`INSERT INTO ${tableName}_seats VALUES ($1, $2)`, [command, seat]);
          return inserted.rows[0];
        }
        const prior = await tx.query<{ receipt: string }>(
          `SELECT receipt FROM ${tableName}_receipts WHERE command=$1 AND seat=$2`,
          [command, seat],
        );
        if (!prior.rows.length) throw new UnprocessableEntityException('Seat conflict');
        return prior.rows[0];
      };
      if (++calls > 1) return storage.withLease(lease, reserve);

      // Inject a host failure after the first protected callback returns.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const pending = await storage.withLeaseInTransaction(lease, client, reserve);
        const visible = await client.query(
          `SELECT receipt FROM ${tableName}_seats JOIN ${tableName}_receipts USING (command)`,
        );
        assert.deepEqual(visible.rows, [pending]);
        throw new BadRequestException('host cancelled');
      } finally {
        await client.query('ROLLBACK').finally(() => client.release(true));
      }
    }
  }

  @Module({ imports: [IdempotencyModule.forRoot({ storage })], controllers: [Seats] })
  class App {}
  const options = { logger: false as const, abortOnError: false };
  const app =
    adapter === 'fastify'
      ? await NestFactory.create(App, new FastifyAdapter(), options)
      : await NestFactory.create(App, options);
  try {
    // No uniqueness constraint on the actual effect. A duplicate would be visible.
    await pool.query(`
      CREATE TABLE ${tableName}_receipts (command uuid PRIMARY KEY, seat text NOT NULL, receipt uuid NOT NULL);
      CREATE TABLE ${tableName}_seats (command uuid NOT NULL, seat text NOT NULL);
    `);
    await app.listen(0, '127.0.0.1');
    assert.equal(app.getHttpAdapter().getType(), adapter);
    const url = (await app.getUrl()) + '/seats';
    const command = randomUUID();
    const post = async (key: string, seat = 'A1') => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ command, seat }),
        signal: AbortSignal.timeout(5000),
      });
      return {
        status: response.status,
        cache: response.headers.get('idempotency-status'),
        body: (await response.json()) as Record<string, unknown>,
      };
    };
    const cancelled = await post('cancelled');
    assert.equal(cancelled.status, 400);
    assert.equal(cancelled.body.message, 'host cancelled');
    assert.equal((await post('cancelled')).status, 409);
    assert.deepEqual((await pool.query(`SELECT * FROM ${tableName}_seats`)).rows, []);
    assert.deepEqual((await pool.query(`SELECT * FROM ${tableName}_receipts`)).rows, []);
    const [first, second] = await Promise.all([post('a'), post('b')]);
    const { receipt } = first.body;
    assert.equal(typeof receipt, 'string');
    assert.deepEqual(first, { status: 201, cache: 'created', body: { receipt } });
    assert.deepEqual(second, first);
    assert.deepEqual(await post('a'), { ...first, cache: 'replayed' });
    assert.equal(calls, 3);
    const expired = await pool.query(
      `UPDATE ${tableName} SET expires_at=clock_timestamp() WHERE status='COMPLETED'`,
    );
    assert.equal(expired.rowCount, 2);
    assert.deepEqual(await post('a'), first);
    assert.equal(calls, 4);
    const changed = await post('changed', 'B2');
    assert.equal(changed.status, 422);
    assert.equal(changed.body.message, 'Seat conflict');
    assert.equal(calls, 5);
    assert.deepEqual((await pool.query(`SELECT * FROM ${tableName}_seats`)).rows, [
      { command, seat: 'A1' },
    ]);
    assert.deepEqual((await pool.query(`SELECT * FROM ${tableName}_receipts`)).rows, [
      { command, seat: 'A1', receipt },
    ]);
    console.log(
      `PASS ${adapter} processing lease, host rollback, replay, expiry and seat conflict`,
    );
  } finally {
    try {
      await app.close();
    } finally {
      await pool.query(
        `DROP TABLE IF EXISTS ${tableName}, ${tableName}_seats, ${tableName}_receipts`,
      );
    }
  }
}
