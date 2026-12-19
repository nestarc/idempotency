import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Pool, PoolConfig } from 'pg';

import type {
  CompleteResponse,
  CreateResult,
  IdempotencyStorage,
  MutateResult,
} from '../interfaces/idempotency-storage.interface';
import type { IdempotencyRecord } from '../interfaces/idempotency-record.interface';
import { claimLease, type IdempotencyLease } from '../idempotency-lease';
import { runJoined, runManaged, type PostgresLeaseTransaction } from './postgres-lease';
import { isMissingPeer } from '../utils/optional-peer';
import { assertTtlSeconds } from '../utils/ttl';

/**
 * Constructor options for {@link PostgresStorage}.
 *
 * Provide either a pre-built `pool` (recommended — lets the consumer manage
 * connection lifecycle) OR a `connection` config that the storage uses to
 * lazily build its own pool.
 */
export interface PostgresStorageOptions {
  /** A pre-built pg Pool. Wins over `connection` if both are supplied. */
  pool?: Pool;
  /** pg PoolConfig used to lazily construct an internal pool. */
  connection?: PoolConfig;
  /** Test-only seam: custom factory used in place of `new Pool(connection)`. */
  poolFactory?: (connection: PoolConfig) => Pool;
  /**
   * Table name used for idempotency records.
   * @default 'idempotency_records'
   */
  tableName?: string;
  /**
   * If true, run `CREATE TABLE IF NOT EXISTS` and matching index on
   * module init. Defaults to false. Recommended only for development.
   */
  autoCreateSchema?: boolean;
}

const DEFAULT_TABLE_NAME = 'idempotency_records';

/**
 * Postgres SQLSTATE for `invalid_text_representation` — raised when a value
 * cannot be cast to its target type (e.g. a non-UUID literal supplied for
 * a UUID column).
 */
const PG_INVALID_TEXT_REPRESENTATION = '22P02';

/**
 * True when `err` is a `DatabaseError` with SQLSTATE 22P02. Used to map
 * malformed token literals to the CAS-fail path so callers see `'stale'`
 * (or fall through to an existence check in `delete()`) instead of an
 * unrelated runtime exception. See spec §4.3 / §4.4.
 */
function isInvalidTextRepresentation(err: unknown): boolean {
  if (
    typeof err !== 'object' ||
    err === null ||
    !('code' in err) ||
    err.code !== PG_INVALID_TEXT_REPRESENTATION
  ) {
    return false;
  }
  try {
    // Keep the DatabaseError identity check without loading pg on import or
    // for injected pools whose queries succeed (or throw unrelated errors).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseError } = require('pg') as typeof import('pg');
    return err instanceof DatabaseError;
  } catch (loadError) {
    // An injected pool can be used without pg. Preserve its original error
    // if the driver is unavailable instead of turning it into a stale result.
    if (isMissingPeer(loadError, 'pg')) return false;
    throw loadError;
  }
}

function createPool(connection: PoolConfig): Pool {
  let pg: typeof import('pg');
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    pg = require('pg') as typeof import('pg');
  } catch (error) {
    if (isMissingPeer(error, 'pg')) {
      throw new Error(
        'PostgresStorage: optional peer `pg` is required when using `connection`. ' +
          'Install it with `npm install pg` (TypeScript: `npm install -D @types/pg`).',
        { cause: error },
      );
    }
    throw error;
  }
  return new pg.Pool(connection);
}

/**
 * Postgres-backed implementation of {@link IdempotencyStorage}.
 *
 * Stores each record as a row in `idempotency_records` (override via
 * `tableName`). Atomic NX is enforced by the primary-key constraint on
 * `key` combined with `INSERT ... ON CONFLICT DO UPDATE WHERE
 * expires_at <= now()`. Token-based compare-and-set is enforced by
 * `WHERE token = $` clauses on `complete()` and `delete()`. Lazy
 * expiration is enforced by `WHERE expires_at > now()` in `get()`.
 *
 * For active cleanup of expired rows see {@link PostgresSweepService}.
 */
@Injectable()
export class PostgresStorage implements IdempotencyStorage, OnModuleDestroy {
  /** @internal */ readonly pool: Pool;
  private readonly ownsPool: boolean;
  /** @internal */ readonly tableName: string;
  private readonly autoCreateSchema: boolean;

  constructor(options: PostgresStorageOptions) {
    this.tableName = options.tableName ?? DEFAULT_TABLE_NAME;
    this.autoCreateSchema = options.autoCreateSchema ?? false;

    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else if (options.connection) {
      const factory = options.poolFactory ?? createPool;
      this.pool = factory(options.connection);
      this.ownsPool = true;
    } else {
      throw new Error('PostgresStorage: must supply either `pool` or `connection` options');
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.autoCreateSchema) {
      await PostgresStorage.createSchema(this.pool, this.tableName);
    }
  }

  async get(key: string): Promise<IdempotencyRecord | null> {
    const result = await this.pool.query<{
      key: string;
      token: string;
      fingerprint: string | null;
      status: 'PROCESSING' | 'COMPLETED';
      response_code: number | null;
      response_body: string | null;
      response_headers: Record<string, string> | null;
      created_at: Date;
      expires_at: Date;
    }>(
      `SELECT key, token, fingerprint, status, response_code, response_body,
              response_headers, created_at, expires_at
         FROM ${quoteIdent(this.tableName)}
         WHERE key = $1 AND expires_at > now()`,
      [key],
    );
    if (result.rowCount === 0) return null;
    const row = result.rows[0];
    return {
      key: row.key,
      token: row.token,
      fingerprint: row.fingerprint ?? undefined,
      status: row.status,
      statusCode: row.response_code ?? undefined,
      responseBody: row.response_body ?? undefined,
      responseHeaders: row.response_headers ?? undefined,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  async create(
    key: string,
    fingerprint: string | undefined,
    ttlSeconds: number,
  ): Promise<CreateResult> {
    assertTtlSeconds(ttlSeconds, 'PostgresStorage.create: ttlSeconds');
    const token = randomUUID();
    const result = await this.pool.query<{ token: string }>(
      `INSERT INTO ${quoteIdent(this.tableName)}
         (key, token, fingerprint, status, expires_at)
       VALUES ($1, $2, $3, 'PROCESSING', now() + ($4 || ' seconds')::interval)
       ON CONFLICT (key) DO UPDATE
         SET token = EXCLUDED.token,
             fingerprint = EXCLUDED.fingerprint,
             status = 'PROCESSING',
             response_code = NULL,
             response_body = NULL,
             response_headers = NULL,
             created_at = now(),
             expires_at = EXCLUDED.expires_at
         WHERE ${quoteIdent(this.tableName)}.expires_at <= now()
       RETURNING token`,
      [key, token, fingerprint ?? null, String(ttlSeconds)],
    );
    if (result.rowCount === 1) {
      return { acquired: true, token };
    }
    return { acquired: false };
  }

  async complete(
    key: string,
    token: string,
    response: CompleteResponse,
    ttlSeconds: number,
  ): Promise<MutateResult> {
    assertTtlSeconds(ttlSeconds, 'PostgresStorage.complete: ttlSeconds');
    try {
      const result = await this.pool.query(
        // NOTE: created_at is intentionally NOT in the SET clause — leaving it
        // untouched preserves the IdempotencyRecord.createdAt invariant
        // (shared-storage-contract test "complete() preserves createdAt").
        `UPDATE ${quoteIdent(this.tableName)}
           SET status        = 'COMPLETED',
               response_code = $3,
               response_body = $4,
               response_headers = $5,
               expires_at    = now() + ($6 || ' seconds')::interval
           WHERE key = $1 AND token = $2 AND status = 'PROCESSING'
             AND expires_at > now()`,
        [
          key,
          token,
          response.statusCode,
          response.body ?? null,
          response.headers ?? null,
          String(ttlSeconds),
        ],
      );
      return result.rowCount === 1 ? 'ok' : 'stale';
    } catch (err) {
      // A non-UUID token literal cannot match any row, so this is the
      // CAS-fail path → 'stale'. Valid-but-non-matching UUIDs are handled
      // via rowCount=0 above (no exception is thrown for them).
      if (isInvalidTextRepresentation(err)) return 'stale';
      throw err;
    }
  }

  async delete(key: string, token: string): Promise<MutateResult> {
    let deletedCount: number;
    try {
      const del = await this.pool.query(
        `DELETE FROM ${quoteIdent(this.tableName)}
          WHERE key = $1 AND token = $2 AND expires_at > now()`,
        [key, token],
      );
      deletedCount = del.rowCount ?? 0;
    } catch (err) {
      if (!isInvalidTextRepresentation(err)) throw err;
      // Non-UUID token cannot own any row — same outcome as a CAS miss.
      // Fall through to the existence check below.
      deletedCount = 0;
    }
    if (deletedCount === 1) return 'ok';
    // 0 rows affected: the key is absent/expired (idempotent cleanup → 'ok')
    // or a different (real UUID) token owns the row (caller is stale → 'stale').
    const exists = await this.pool.query(
      `SELECT 1 FROM ${quoteIdent(this.tableName)} WHERE key = $1 AND expires_at > now()`,
      [key],
    );
    return exists.rowCount === 0 ? 'ok' : 'stale';
  }

  /**
   * Consume the current handler's lease once on a dedicated connection.
   * Return only after COMMIT. Use tx for all business writes and durable deduplication.
   */
  async withLease<T>(
    lease: IdempotencyLease,
    work: (tx: PostgresLeaseTransaction) => Promise<T>,
  ): Promise<T> {
    return runManaged(this.pool, quoteIdent(this.tableName), claimLease(lease, this), work);
  }

  /**
   * Join a host's active transaction on the same database and search path.
   * The host must commit before returning success and roll back on errors.
   * Pass a pinned client or Actions transaction. Never pass a connection pool.
   */
  async withLeaseInTransaction<T>(
    lease: IdempotencyLease,
    tx: PostgresLeaseTransaction,
    work: (tx: PostgresLeaseTransaction) => Promise<T>,
  ): Promise<T> {
    return runJoined(tx, quoteIdent(this.tableName), claimLease(lease, this), work);
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  /**
   * Idempotently creates the records table and supporting index.
   * Safe to call multiple times. Used by `autoCreateSchema=true` and
   * available as a public helper for code-driven migrations.
   */
  static async createSchema(pool: Pool, tableName: string = DEFAULT_TABLE_NAME): Promise<void> {
    const ident = quoteIdent(tableName);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${ident} (
        key            TEXT        PRIMARY KEY,
        token          UUID        NOT NULL,
        fingerprint    TEXT,
        status         TEXT        NOT NULL CHECK (status IN ('PROCESSING', 'COMPLETED')),
        response_code  INT,
        response_body  TEXT,
        response_headers JSONB,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at     TIMESTAMPTZ NOT NULL
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS ${quoteIdent('idx_' + tableName + '_expires_at')}
        ON ${ident} (expires_at);
    `);
  }
}

/**
 * Quotes a Postgres identifier safely. We allow `tableName` to be a
 * user-provided string, so we must defend against injection. Postgres
 * doubles internal double-quotes inside `"..."`.
 *
 * NOTE: Intentionally rejects schema-qualified names like
 * `myschema.idempotency_records` — the regex permits a single unquoted
 * identifier only. Quoting `schema.table` as `"schema.table"` would refer
 * to a single (escaped) identifier, NOT a qualified name. If
 * schema-qualified support is ever added, this validator MUST be replaced
 * with one that splits on `.` and validates each segment separately.
 * Do not loosen the regex without re-deriving the safety argument.
 */
export function quoteIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(
      `PostgresStorage: invalid identifier ${JSON.stringify(name)}; ` +
        `must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    );
  }
  return `"${name}"`;
}
