import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db, type Tx } from './db/client';
import { idempotencyKeys } from './db/schema';
import { HttpError } from './errors';

export interface Outcome {
  status: number;
  body: unknown;
}

/**
 * Runs `work` in one transaction. If `key` is given and was already used successfully by
 * this tenant, the stored response is replayed and `work` is not run again.
 *
 * Why this is safe under concurrency: a transaction-scoped advisory lock on (tenant, key)
 * makes two requests with the same key take turns. The second one waits, then finds the
 * first one's stored response. The response is saved in the SAME transaction as the ledger
 * rows, so "stock deducted" and "key recorded" either both happen or neither does.
 *
 * Only successful results are stored. A failure (e.g. 409 insufficient stock) rolls
 * everything back, so the client may retry with the same key once stock has arrived.
 */
export async function runIdempotent(
  tenantId: string,
  key: string | undefined,
  endpoint: string,
  fingerprint: unknown,
  work: (tx: Tx) => Promise<Outcome>,
): Promise<Outcome & { replayed: boolean }> {
  const requestHash = createHash('sha256')
    .update(endpoint + JSON.stringify(fingerprint))
    .digest('hex');

  return db.transaction(async (tx) => {
    if (key) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${tenantId + ':' + key}, 0))`,
      );
      const [saved] = await tx
        .select()
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.tenantId, tenantId), eq(idempotencyKeys.key, key)));
      if (saved) {
        if (saved.requestHash !== requestHash) {
          throw new HttpError(
            422,
            'idempotency_key_reused',
            'This Idempotency-Key was already used with a different request.',
          );
        }
        return { status: saved.statusCode, body: saved.response, replayed: true };
      }
    }

    const outcome = await work(tx);

    if (key) {
      await tx.insert(idempotencyKeys).values({
        tenantId,
        key,
        requestHash,
        statusCode: outcome.status,
        response: outcome.body,
      });
    }
    return { ...outcome, replayed: false };
  });
}
