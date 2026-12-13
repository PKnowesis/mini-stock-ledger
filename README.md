# Mini Stock Ledger

A small multi-tenant pharmacy stock API: receive stock, issue stock by FEFO, and read the
balance per lot. Stack: TypeScript, Fastify, PostgreSQL 16, Drizzle ORM, Vitest.

## How to run

Requirements: Node.js 22+, pnpm 9+, Docker.

```bash
pnpm install
cp .env.example .env
pnpm db:up        # Postgres 16 on port 54329
pnpm test         # applies migrations automatically, then runs all tests
pnpm db:migrate   # only needed before pnpm dev
pnpm dev          # API on http://localhost:3000
```

Try it:

```bash
curl -X POST localhost:3000/api/v1/receipts -H 'X-Tenant-Id: shop-a' -H 'Content-Type: application/json' \
  -d '{"item_id":"PARA-500","lot_no":"L1","expiry_date":"2027-06-30","qty":100}'

curl -X POST localhost:3000/api/v1/issues -H 'X-Tenant-Id: shop-a' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-1001' -d '{"item_id":"PARA-500","qty":30}'

curl localhost:3000/api/v1/items/PARA-500/stock -H 'X-Tenant-Id: shop-a'
```

## API

All routes need `X-Tenant-Id` (1-64 chars: letters, digits, `_`, `-`). POSTs accept an optional `Idempotency-Key`.

| Endpoint | Body | Success | Errors |
| --- | --- | --- | --- |
| `POST /api/v1/receipts` | `item_id, lot_no, expiry_date (YYYY-MM-DD), qty (int > 0)` | `201 {receipt_id, ...}` | 400 invalid input, 409 same lot with a different expiry |
| `POST /api/v1/issues` | `item_id, qty (int > 0)` | `201 {issue_id, qty, allocations:[{lot_no, expiry_date, qty}]}` | 404 unknown item, 409 `insufficient_stock` (with `requested`, `available`) |
| `GET /api/v1/items/:id/stock` | | `200 {item_id, total_qty, available_qty, lots:[{lot_no, expiry_date, qty, expired}]}` | 404 unknown item |

Common: 400 missing/invalid tenant header, 422 `Idempotency-Key` reused with a different request.
A replayed response carries the header `Idempotent-Replayed: true`.

## Key design decisions

**1. Immutable ledger, balance = SUM.** `stock_ledger` holds one row per lot per movement:
receipts are `qty > 0`, issues are `qty < 0` (a CHECK constraint enforces the sign). Nothing
stores a "current quantity", so there is nothing to UPDATE. A database trigger rejects
UPDATE, DELETE and TRUNCATE on the table, so the rule holds even if application code is wrong.
One issue that spans three lots writes three rows sharing a `ref_id`.

**2. Concurrency: lock the item row.** Every receipt and issue first runs
`SELECT ... FROM items WHERE tenant_id = ? AND id = ? FOR UPDATE`. Requests for the same item
therefore run one after another; requests for different items run in parallel. The lot balances
are read *after* the lock is held, so two concurrent issues can never both see the same stock.
I chose this over SERIALIZABLE isolation (needs retry loops) and over a stored per-lot balance
with a CHECK (>= 0) (a second source of truth that can drift from the ledger). The test
"concurrent issues" fails if the `FOR UPDATE` is removed.

**3. Idempotency in the same transaction as the work.** A transaction-scoped advisory lock on
`(tenant, key)` makes requests with the same key take turns. The first one does the work and
stores its response in `idempotency_keys`, in the same transaction as the ledger rows. The
retry finds the stored response and returns it unchanged. "Stock deducted" and "key recorded"
cannot get out of sync. The key is scoped per tenant, and it stores a hash of the request: the same key with a
different body returns 422 instead of silently returning the wrong answer.

**4. Failed requests are not stored.** A 409 rolls everything back, including the key, so a client
can retry the same key after restocking. A successful request is always replayed, which is the case
that protects against double deduction. (Alternative: also store 409s; I chose the more forgiving
behaviour.)

**5. Tenant isolation.** The tenant comes from the header in one `onRequest` hook and is put on
the request; handlers never read the header themselves. Every table has `tenant_id`, every query
filters on it, and primary/foreign keys include it, so a row cannot reference another tenant's item.
Another tenant's item looks like it does not exist (404), so nothing leaks.

**6. Validation at the edge.** Fastify JSON schemas reject bad input with 400 before any
database work: integer qty between 1 and 1,000,000, real calendar dates, no extra fields.

## Interpretations of the brief

- **Items** are created by their first receipt; `item_id` is a client-chosen string, unique per
  tenant. There is no separate "create item" endpoint.
- **Expired lots are never issued** (it is a pharmacy). They still show in the stock view with
  `expired: true`, and `available_qty` excludes them. Expiry date is compared with the database's
  `current_date`; a lot is usable through its expiry date.
- A lot (`item_id` + `lot_no`) has one expiry date; receiving it again with a different one is a 409.
- Quantities are whole numbers (`integer`).
- `Idempotency-Key` is optional; without it, a retry is a new request.
- Lots with the same expiry date are issued in `lot_no` order, so results are deterministic.

## Tests

`pnpm test` covers the five required cases plus a few more (16 tests in total):
tenant isolation, idempotency (retry, different payload, concurrent same key, per-tenant scope),
FEFO order and spanning lots, expired lots, insufficient stock (nothing written), concurrent
issues (never negative), ledger immutability, and input validation.
Each test uses a random tenant id, so tests do not interfere and need no cleanup.

## What I would do next

- Reservations: hold stock for an order before issuing it, with a timeout.
- Reversals: a compensating ledger entry that points at the original one (never delete).
- Expire old idempotency keys (for example after 24h) with a scheduled job.
- A `stock_balances` read model (updated in the same transaction) or a materialised view if
  the ledger grows large; today the balance query scans one item's rows, which the
  `(tenant_id, item_id, lot_no)` index keeps cheap.
- Pagination and a movement-history endpoint (`GET /items/:id/movements`).
- Real tenant authentication (API keys or JWT) instead of a trusted header, and Postgres row-level
  security as a second line of defence.
- Structured logging with a request id, metrics, and an OpenAPI document.
- The optional React page.
