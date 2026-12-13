import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// Each test uses its own random tenant, so tests never see each other's data.
// (The ledger is append-only, so we cannot clean up rows between tests anyway.)
export const newTenant = () => `t-${randomUUID().slice(0, 8)}`;

export function client(app: FastifyInstance, tenant: string) {
  const call = (method: 'GET' | 'POST', url: string, body?: object, idemKey?: string) =>
    app.inject({
      method,
      url,
      headers: {
        'x-tenant-id': tenant,
        ...(idemKey ? { 'idempotency-key': idemKey } : {}),
      },
      ...(body ? { payload: body } : {}),
    });

  return {
    receive: (item_id: string, lot_no: string, expiry_date: string, qty: number, key?: string) =>
      call('POST', '/api/v1/receipts', { item_id, lot_no, expiry_date, qty }, key),
    issue: (item_id: string, qty: number, key?: string) =>
      call('POST', '/api/v1/issues', { item_id, qty }, key),
    stock: (item_id: string) => call('GET', `/api/v1/items/${item_id}/stock`),
  };
}
