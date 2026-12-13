import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { client, newTenant } from './helpers';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function ledgerRows(tenant: string): Promise<number> {
  const r = await db.execute(sql`select count(*)::int as n from stock_ledger where tenant_id = ${tenant}`);
  return (r.rows[0] as { n: number }).n;
}

describe('tenant isolation', () => {
  it('never shows or issues another tenant\'s stock', async () => {
    const a = client(app, newTenant());
    const b = client(app, newTenant());
    await a.receive('PARA', 'L1', '2099-01-01', 10);

    // B cannot see A's item, nor issue from it.
    expect((await b.stock('PARA')).statusCode).toBe(404);
    expect((await b.issue('PARA', 1)).statusCode).toBe(404);

    // B can use the same item id with its own, separate stock.
    await b.receive('PARA', 'L1', '2099-01-01', 3);
    expect((await b.issue('PARA', 5)).statusCode).toBe(409);
    expect((await a.stock('PARA')).json().total_qty).toBe(10);
    expect((await b.stock('PARA')).json().total_qty).toBe(3);
  });

  it('rejects requests without a valid X-Tenant-Id', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/items/PARA/stock' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_tenant');
  });
});

describe('idempotency', () => {
  it('replays a retried issue and deducts stock only once', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'L1', '2099-01-01', 10);

    const first = await t.issue('PARA', 4, 'key-1');
    const retry = await t.issue('PARA', 4, 'key-1');

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect((await t.stock('PARA')).json().total_qty).toBe(6);
  });

  it('replays a retried receipt without adding stock twice', async () => {
    const t = client(app, newTenant());
    const first = await t.receive('PARA', 'L1', '2099-01-01', 10, 'rcpt-1');
    const retry = await t.receive('PARA', 'L1', '2099-01-01', 10, 'rcpt-1');
    expect(retry.json()).toEqual(first.json());
    expect((await t.stock('PARA')).json().total_qty).toBe(10);
  });

  it('returns 422 when a key is reused with a different request', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'L1', '2099-01-01', 10);
    await t.issue('PARA', 2, 'key-x');
    const res = await t.issue('PARA', 3, 'key-x');
    expect(res.statusCode).toBe(422);
    expect((await t.stock('PARA')).json().total_qty).toBe(8);
  });

  it('does not double-deduct when the same key arrives concurrently', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'L1', '2099-01-01', 10);
    const results = await Promise.all(Array.from({ length: 5 }, () => t.issue('PARA', 4, 'same-key')));
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(results.map((r) => r.json().issue_id)).size).toBe(1);
    expect((await t.stock('PARA')).json().total_qty).toBe(6);
  });

  it('is scoped per tenant: the same key in two tenants is two requests', async () => {
    const a = client(app, newTenant());
    const b = client(app, newTenant());
    await a.receive('PARA', 'L1', '2099-01-01', 10);
    await b.receive('PARA', 'L1', '2099-01-01', 10);
    await a.issue('PARA', 4, 'shared-key');
    await b.issue('PARA', 4, 'shared-key');
    expect((await a.stock('PARA')).json().total_qty).toBe(6);
    expect((await b.stock('PARA')).json().total_qty).toBe(6);
  });
});

describe('FEFO', () => {
  it('issues the earliest-expiring lot first and spans lots when needed', async () => {
    const t = client(app, newTenant());
    // Received out of expiry order on purpose.
    await t.receive('PARA', 'LATE', '2099-12-31', 10);
    await t.receive('PARA', 'EARLY', '2099-01-01', 5);
    await t.receive('PARA', 'MID', '2099-06-01', 10);

    const res = await t.issue('PARA', 12);
    expect(res.statusCode).toBe(201);
    expect(res.json().allocations).toEqual([
      { lot_no: 'EARLY', expiry_date: '2099-01-01', qty: 5 },
      { lot_no: 'MID', expiry_date: '2099-06-01', qty: 7 },
    ]);

    const stock = (await t.stock('PARA')).json();
    expect(stock.lots.map((l: { lot_no: string; qty: number }) => [l.lot_no, l.qty])).toEqual([
      ['MID', 3],
      ['LATE', 10],
    ]);
  });

  it('never issues expired lots', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'OLD', '2000-01-01', 100);
    await t.receive('PARA', 'NEW', '2099-01-01', 5);
    expect((await t.issue('PARA', 6)).statusCode).toBe(409);
    const res = await t.issue('PARA', 5);
    expect(res.json().allocations).toEqual([{ lot_no: 'NEW', expiry_date: '2099-01-01', qty: 5 }]);
  });
});

describe('insufficient stock', () => {
  it('returns 409 and writes no ledger entries at all', async () => {
    const tenant = newTenant();
    const t = client(app, tenant);
    await t.receive('PARA', 'L1', '2099-01-01', 5);
    await t.receive('PARA', 'L2', '2099-02-01', 5);
    const before = await ledgerRows(tenant);

    const res = await t.issue('PARA', 11, 'too-much');
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'insufficient_stock', requested: 11, available: 10 });

    expect(await ledgerRows(tenant)).toBe(before);
    expect((await t.stock('PARA')).json().total_qty).toBe(10);
  });

  it('lets a failed request be retried with the same key after restocking', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'L1', '2099-01-01', 2);
    expect((await t.issue('PARA', 5, 'retry-me')).statusCode).toBe(409);
    await t.receive('PARA', 'L2', '2099-02-01', 10);
    expect((await t.issue('PARA', 5, 'retry-me')).statusCode).toBe(201);
  });
});

describe('concurrent issues', () => {
  it('never drives a balance negative', async () => {
    const tenant = newTenant();
    const t = client(app, tenant);
    await t.receive('PARA', 'L1', '2099-01-01', 10);
    await t.receive('PARA', 'L2', '2099-02-01', 10); // 20 in total

    // 12 requests x 3 units = 36 wanted, only 20 available -> exactly 6 can succeed.
    const results = await Promise.all(Array.from({ length: 12 }, () => t.issue('PARA', 3)));
    const ok = results.filter((r) => r.statusCode === 201).length;
    const rejected = results.filter((r) => r.statusCode === 409).length;
    expect(ok).toBe(6);
    expect(rejected).toBe(6);

    expect((await t.stock('PARA')).json().total_qty).toBe(2);
    const negatives = await db.execute(sql`
      select lot_no from stock_ledger where tenant_id = ${tenant} and item_id = 'PARA'
      group by lot_no having sum(qty) < 0`);
    expect(negatives.rows).toHaveLength(0);
  });
});

describe('ledger and validation', () => {
  it('is append-only: the database rejects UPDATE and DELETE', async () => {
    const tenant = newTenant();
    await client(app, tenant).receive('PARA', 'L1', '2099-01-01', 10);
    await expect(db.execute(sql`update stock_ledger set qty = 999 where tenant_id = ${tenant}`)).rejects.toThrow();
    await expect(db.execute(sql`delete from stock_ledger where tenant_id = ${tenant}`)).rejects.toThrow();
  });

  it('rejects bad input with 400', async () => {
    const t = client(app, newTenant());
    expect((await t.receive('PARA', 'L1', '2099-02-30', 5)).statusCode).toBe(400); // not a real date
    expect((await t.receive('PARA', 'L1', '2099-01-01', 0)).statusCode).toBe(400);
    expect((await t.receive('PARA', 'L1', '2099-01-01', 1.5)).statusCode).toBe(400);
    expect((await t.issue('PARA', -1)).statusCode).toBe(400);
  });

  it('rejects the same lot with a different expiry date', async () => {
    const t = client(app, newTenant());
    await t.receive('PARA', 'L1', '2099-01-01', 5);
    const res = await t.receive('PARA', 'L1', '2099-05-05', 5);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('lot_expiry_mismatch');
  });
});
