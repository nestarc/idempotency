import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  Idempotent,
  IdempotencyModule,
  IdempotencyInterceptor,
  MemoryStorage,
} from '@nestarc/idempotency';
import type { Pool } from 'pg';

interface Grant {
  tenant: string;
  principal: string;
  agent: string;
  canRead: boolean;
  canSubmit: boolean;
}

interface Request {
  headers: { authorization?: string };
  method: string;
  grant: Grant;
}

/** One approved seat reservation, even when HTTP retry keys and tool call IDs change. */
export async function verifyDelegatedAction(pool: Pool) {
  const schema = 'consumer_seats_' + randomUUID().replaceAll('-', '');
  const commandId = randomUUID();
  const grant: Grant = {
    tenant: 'a',
    principal: 'alice',
    agent: 'assistant',
    canRead: true,
    canSubmit: true,
  };
  // Synthetic sessions only. The application verifies the current grant on every request.
  const sessions = new Map<string, Grant>([
    ['Bearer original', grant],
    ['Bearer different-user', { ...grant, principal: 'bob' }],
    ['Bearer different-agent', { ...grant, agent: 'other' }],
    ['Bearer different-tenant', { ...grant, tenant: 'b' }],
  ]);

  @Injectable()
  class GrantGuard implements CanActivate {
    canActivate(context: ExecutionContext) {
      const req = context.switchToHttp().getRequest<Request>();
      const verified = sessions.get(req.headers.authorization ?? '');
      if (!verified) throw new UnauthorizedException();
      if (!verified.canRead || (req.method === 'POST' && !verified.canSubmit)) {
        throw new ForbiddenException();
      }
      req.grant = verified;
      return true;
    }
  }

  @Controller('seats')
  @UseGuards(GrantGuard)
  class Seats {
    @Post(':command')
    @HttpCode(202)
    @UseInterceptors(IdempotencyInterceptor)
    @Idempotent()
    async reserve(
      @Req() req: Request,
      @Param('command') command: string,
      @Body() input: { seats: number },
    ) {
      if (!input || input.seats !== 1 || Object.keys(input).length !== 1)
        throw new BadRequestException();
      const { tenant, principal, agent } = req.grant;
      const values = [tenant, command, principal, agent];
      // Only the winning insert changes the seat count. Both writes commit in one statement.
      await pool.query(
        `WITH accepted AS (
          INSERT INTO ${schema}.commands (tenant, command, principal, agent, receipt)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (tenant, command) DO NOTHING RETURNING tenant
        )
        INSERT INTO ${schema}.seats AS s (tenant, used)
        SELECT tenant, 1 FROM accepted
        ON CONFLICT (tenant) DO UPDATE SET used = s.used + 1`,
        [...values, randomUUID()],
      );
      const { rows } = await pool.query<{ receipt: string }>(
        `SELECT receipt FROM ${schema}.commands
         WHERE tenant=$1 AND command=$2 AND principal=$3 AND agent=$4`,
        values,
      );
      if (!rows[0]) throw new ConflictException();
      // Cache only a receipt. Detailed results always go through a fresh authorization check.
      return { receipt: rows[0].receipt };
    }

    @Get(':receipt')
    async lookup(@Req() req: Request, @Param('receipt') receipt: string) {
      const { tenant, principal, agent } = req.grant;
      const { rows } = await pool.query(
        `SELECT command FROM ${schema}.commands
         WHERE tenant=$1 AND receipt=$2 AND principal=$3 AND agent=$4`,
        [tenant, receipt, principal, agent],
      );
      if (!rows[0]) throw new NotFoundException();
      return rows[0];
    }
  }

  async function start() {
    @Module({
      imports: [
        IdempotencyModule.forRoot({
          storage: new MemoryStorage(),
          scope: (ctx) => {
            const { tenant, principal, agent } = ctx.switchToHttp().getRequest<Request>().grant;
            return [tenant, principal, agent];
          },
        }),
      ],
      controllers: [Seats],
    })
    class App {}
    const app = await NestFactory.create(App, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    return app;
  }

  await pool.query(`CREATE SCHEMA ${schema}`);
  try {
    await pool.query(`
      CREATE TABLE ${schema}.commands (
        tenant text NOT NULL, command text NOT NULL, principal text NOT NULL,
        agent text NOT NULL, receipt uuid UNIQUE NOT NULL, PRIMARY KEY (tenant, command)
      );
      CREATE TABLE ${schema}.seats (tenant text PRIMARY KEY, used int NOT NULL);
    `);
    let receipt = '';
    for (const afterRestart of [false, true]) {
      const app = await start();
      try {
        const base = (await app.getUrl()) + '/seats/';
        const request = async (session = 'original', key = 'first', lookup = false) => {
          const response = await fetch(base + (lookup ? receipt : commandId), {
            method: lookup ? 'GET' : 'POST',
            headers: {
              authorization: 'Bearer ' + session,
              'x-tool-call-id': randomUUID(),
              'idempotency-key': key,
              'content-type': 'application/json',
            },
            body: lookup ? undefined : JSON.stringify({ seats: 1 }),
            signal: AbortSignal.timeout(5000),
          });
          return {
            status: response.status,
            replay: response.headers.get('idempotency-status'),
            body: (await response.json()) as Record<string, unknown>,
          };
        };

        const [initial, concurrent] = await Promise.all([
          request(),
          request('original', 'parallel'),
        ]);
        assert.deepEqual(concurrent, initial);
        if (!afterRestart) {
          assert.equal(typeof initial.body.receipt, 'string');
          receipt = String(initial.body.receipt);
        }
        assert.deepEqual(initial, { status: 202, replay: 'created', body: { receipt } });
        if (afterRestart) continue;
        assert.deepEqual(await request(), { ...initial, replay: 'replayed' });
        assert.deepEqual(await request('original', 'new-key'), initial);
        assert.deepEqual((await request('original', 'first', true)).body, { command: commandId });
        for (const session of ['different-user', 'different-agent']) {
          const denied = await request(session);
          assert.equal(denied.status, 409);
          assert.equal(denied.body.receipt, undefined);
          assert.equal((await request(session, 'first', true)).status, 404);
        }
        const independent = await request('different-tenant');
        assert.equal(independent.status, 202);
        assert.notEqual(independent.body.receipt, receipt);
        async function assertDenied(lookup = false) {
          const denied = await request('original', 'first', lookup);
          assert.equal(denied.status, 403);
          assert.equal(denied.body.receipt, undefined);
          assert.equal(denied.body.command, undefined);
          assert.equal(denied.replay, null);
        }
        grant.canSubmit = false;
        await assertDenied();
        grant.canSubmit = true;
        grant.canRead = false;
        await assertDenied();
        await assertDenied(true);
        grant.canRead = true;
      } finally {
        await app.close(); // Discard the HTTP replay cache, keeping the committed ledger.
      }
    }
    const { rows } = await pool.query(`SELECT tenant, used FROM ${schema}.seats ORDER BY tenant`);
    assert.deepEqual(rows, [
      { tenant: 'a', used: 1 },
      { tenant: 'b', used: 1 },
    ]);
    console.log(
      'PASS delegated receipt replay, access revocation and durable business deduplication',
    );
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  }
}
