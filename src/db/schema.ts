import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Every table carries tenant_id, and every query filters on it (see src/stock.service.ts).

// An item is created the first time it is received. The id is chosen by the client
// (e.g. "PARA-500") and is unique per tenant, not globally.
export const items = pgTable(
  'items',
  {
    tenantId: text('tenant_id').notNull(),
    id: text('id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id] })],
);

// Append-only ledger. Receipts have qty > 0, issues have qty < 0.
// Balance = SUM(qty). A trigger (see drizzle/*_ledger_immutable.sql) rejects UPDATE/DELETE.
export const stockLedger = pgTable(
  'stock_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: text('tenant_id').notNull(),
    itemId: text('item_id').notNull(),
    lotNo: text('lot_no').notNull(),
    expiryDate: date('expiry_date', { mode: 'string' }).notNull(),
    qty: integer('qty').notNull(),
    movementType: text('movement_type').notNull(), // 'receipt' | 'issue'
    // Groups the rows that belong to one business operation (one issue can hit several lots).
    refId: uuid('ref_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.itemId],
      foreignColumns: [items.tenantId, items.id],
    }),
    check(
      'stock_ledger_qty_sign',
      sql`(${t.movementType} = 'receipt' and ${t.qty} > 0) or (${t.movementType} = 'issue' and ${t.qty} < 0)`,
    ),
    index('stock_ledger_item_idx').on(t.tenantId, t.itemId, t.lotNo),
  ],
);

// Stores the response of a successful POST so a retry with the same key replays it.
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    tenantId: text('tenant_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    response: jsonb('response').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);
