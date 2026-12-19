import { ConflictException } from '@nestjs/common';

import type { IdempotencyStorage } from './interfaces/idempotency-storage.interface';

declare const leaseBrand: unique symbol;

/** Single-use handle for the current intercepted request. Contains no serializable credentials. */
export interface IdempotencyLease {
  readonly [leaseBrand]: true;
}

/** The locked processing record no longer belongs to the active request. */
export class IdempotencyLeaseLostError extends ConflictException {
  constructor() {
    super('The idempotency processing lease is no longer current');
  }
}

interface LeaseState {
  readonly storage: IdempotencyStorage;
  readonly key: string;
  readonly token: string;
  readonly fingerprint: string | undefined;
  claimed: boolean;
  succeeded: boolean;
}

const requests = new WeakMap<object, Set<IdempotencyLease>>();
const leases = new WeakMap<IdempotencyLease, LeaseState>();

/** Pass the original Nest @Req() object inside an acquired @Idempotent() handler. */
export function requireIdempotencyLease(request: object): IdempotencyLease {
  const current = requests.get(request);
  if (!current) throw new Error('No active idempotency lease for this request');
  if (current.size !== 1) throw new Error('Ambiguous idempotency lease for this request');
  return current.values().next().value!;
}

/** @internal Bind for exactly the downstream subscription, including synchronous handlers. */
export function openLeaseScope(
  request: object,
  storage: IdempotencyStorage,
  key: string,
  token: string,
  fingerprint: string | undefined,
) {
  const current = requests.get(request) ?? new Set<IdempotencyLease>();
  const lease = Object.freeze({}) as IdempotencyLease;
  const state: LeaseState = { storage, key, token, fingerprint, claimed: false, succeeded: false };
  current.add(lease);
  requests.set(request, current);
  leases.set(lease, state);
  return {
    close() {
      leases.delete(lease);
      if (current.delete(lease) && !current.size) requests.delete(request);
    },
    get claimed() {
      return state.claimed;
    },
    assertSettled() {
      if (state.claimed && !state.succeeded) {
        throw new Error('Handler returned without a successful idempotency transaction');
      }
    },
  };
}

/** @internal Claim synchronously before checkout so competing consumers cannot both enter. */
export function claimLease(lease: IdempotencyLease, storage: IdempotencyStorage) {
  const state = leases.get(lease);
  if (!state || state.storage !== storage || state.claimed) {
    throw new Error('Invalid, inactive or already used idempotency lease for this storage');
  }
  state.claimed = true;
  return {
    key: state.key,
    token: state.token,
    fingerprint: state.fingerprint,
    assertActive() {
      if (!leases.has(lease)) throw new IdempotencyLeaseLostError();
    },
    succeed() {
      state.succeeded = true;
    },
  };
}
