import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { db, type Tx } from './db/client';
import { items, stockLedger } from './db/schema';
import { HttpError } from './errors';
import type { Outcome } from './idempotency';

export interface ReceiptInput {
  itemId: string;
  lotNo: string;
  expiryDate: string; // YYYY-MM-DD
  qty: number;
}

export interface IssueInput {
  itemId: string;
  qty: number;
}

// Locks the item row until the transaction ends. Every receipt and issue for the same
// (tenant, item) passes through here, so they run one after another. That is what stops two
// concurrent issues from both reading "10 left" and both deducting 8 (rule 6).
// Different items do not block each other.
async function lockItem(tx: Tx, tenantId: string, itemId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.tenantId, tenantId), eq(items.id, itemId)))
    .for('update');
  return rows.length > 0;
}

export async function receive(tx: Tx, tenantId: string, input: ReceiptInput): Promise<Outcome> {
  // First receipt creates the item; later ones are a no-op here.
  await tx.insert(items).values({ tenantId, id: input.itemId }).onConflictDoNothing();
  await lockItem(tx, tenantId, input.itemId);

  // A lot has one expiry date. Receiving the same lot again with another date is a data-entry error.
  const [existing] = await tx
    .select({ expiryDate: stockLedger.expiryDate })
    .from(stockLedger)
    .where(
      and(
        eq(stockLedger.tenantId, tenantId),
        eq(stockLedger.itemId, input.itemId),
        eq(stockLedger.lotNo, input.lotNo),
      ),
    )
    .limit(1);
  if (existing && existing.expiryDate !== input.expiryDate) {
    throw new HttpError(
      409,
      'lot_expiry_mismatch',
      `Lot ${input.lotNo} already exists with expiry ${existing.expiryDate}.`,
      { existing_expiry_date: existing.expiryDate },
    );
  }

  const refId = randomUUID();
  await tx.insert(stockLedger).values({
    tenantId,
    itemId: input.itemId,
    lotNo: input.lotNo,
    expiryDate: input.expiryDate,
    qty: input.qty,
    movementType: 'receipt',
    refId,
  });

  return {
    status: 201,
    body: {
      receipt_id: refId,
      item_id: input.itemId,
      lot_no: input.lotNo,
      expiry_date: input.expiryDate,
      qty: input.qty,
    },
  };
}

export async function issue(tx: Tx, tenantId: string, input: IssueInput): Promise<Outcome> {
  if (!(await lockItem(tx, tenantId, input.itemId))) {
    throw new HttpError(404, 'item_not_found', `Item ${input.itemId} not found.`);
  }

  // Lots with stock left, earliest expiry first (FEFO). Expired lots are never issued.
  // Read AFTER taking the lock, so the balances cannot change underneath us.
  const lots = await tx
    .select({
      lotNo: stockLedger.lotNo,
      expiryDate: stockLedger.expiryDate,
      balance: sql<number>`sum(${stockLedger.qty})::int`,
    })
    .from(stockLedger)
    .where(
      and(
        eq(stockLedger.tenantId, tenantId),
        eq(stockLedger.itemId, input.itemId),
        gte(stockLedger.expiryDate, sql`current_date`),
      ),
    )
    .groupBy(stockLedger.lotNo, stockLedger.expiryDate)
    .having(sql`sum(${stockLedger.qty}) > 0`)
    .orderBy(asc(stockLedger.expiryDate), asc(stockLedger.lotNo));

  const available = lots.reduce((sum, l) => sum + l.balance, 0);
  if (available < input.qty) {
    // Nothing has been written yet; throwing also rolls the transaction back (rule 3).
    throw new HttpError(409, 'insufficient_stock', 'Not enough unexpired stock.', {
      requested: input.qty,
      available,
    });
  }

  let remaining = input.qty;
  const allocations: { lotNo: string; expiryDate: string; qty: number }[] = [];
  for (const lot of lots) {
    if (remaining === 0) break;
    const take = Math.min(lot.balance, remaining);
    allocations.push({ lotNo: lot.lotNo, expiryDate: lot.expiryDate, qty: take });
    remaining -= take;
  }

  const refId = randomUUID();
  await tx.insert(stockLedger).values(
    allocations.map((a) => ({
      tenantId,
      itemId: input.itemId,
      lotNo: a.lotNo,
      expiryDate: a.expiryDate,
      qty: -a.qty,
      movementType: 'issue',
      refId,
    })),
  );

  return {
    status: 201,
    body: {
      issue_id: refId,
      item_id: input.itemId,
      qty: input.qty,
      allocations: allocations.map((a) => ({
        lot_no: a.lotNo,
        expiry_date: a.expiryDate,
        qty: a.qty,
      })),
    },
  };
}

export async function getStock(tenantId: string, itemId: string) {
  const [item] = await db
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.tenantId, tenantId), eq(items.id, itemId)));
  if (!item) throw new HttpError(404, 'item_not_found', `Item ${itemId} not found.`);

  const lots = await db
    .select({
      lotNo: stockLedger.lotNo,
      expiryDate: stockLedger.expiryDate,
      qty: sql<number>`sum(${stockLedger.qty})::int`,
      expired: sql<boolean>`${stockLedger.expiryDate} < current_date`,
    })
    .from(stockLedger)
    .where(and(eq(stockLedger.tenantId, tenantId), eq(stockLedger.itemId, itemId)))
    .groupBy(stockLedger.lotNo, stockLedger.expiryDate)
    .having(sql`sum(${stockLedger.qty}) > 0`)
    .orderBy(asc(stockLedger.expiryDate), asc(stockLedger.lotNo));

  return {
    item_id: itemId,
    total_qty: lots.reduce((s, l) => s + l.qty, 0),
    available_qty: lots.filter((l) => !l.expired).reduce((s, l) => s + l.qty, 0),
    lots: lots.map((l) => ({
      lot_no: l.lotNo,
      expiry_date: l.expiryDate,
      qty: l.qty,
      expired: l.expired,
    })),
  };
}
