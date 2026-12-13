// Shapes returned by the API (see the README of the backend).
export interface Lot {
  lot_no: string;
  expiry_date: string;
  qty: number;
  expired: boolean;
}
export interface Stock {
  item_id: string;
  total_qty: number;
  available_qty: number;
  lots: Lot[];
}
export interface Allocation {
  lot_no: string;
  expiry_date: string;
  qty: number;
}
export interface IssueResult {
  issue_id: string;
  item_id: string;
  qty: number;
  allocations: Allocation[];
}
export interface ApiError {
  error: string;
  message: string;
  [extra: string]: unknown;
}

// A call either got an HTTP answer (ok or not) or threw because the network failed.
export type ApiResult<T> =
  | { ok: true; status: number; data: T; replayed: boolean }
  | { ok: false; status: number; error: ApiError };

async function request<T>(
  tenant: string,
  method: 'GET' | 'POST',
  path: string,
  body?: object,
  idempotencyKey?: string,
): Promise<ApiResult<T>> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: {
      'X-Tenant-Id': tenant,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = await res.json().catch(() => ({}));
  if (res.ok) {
    return {
      ok: true,
      status: res.status,
      data: json as T,
      replayed: res.headers.get('Idempotent-Replayed') === 'true',
    };
  }
  return { ok: false, status: res.status, error: json as ApiError };
}

export const getStock = (tenant: string, itemId: string) =>
  request<Stock>(tenant, 'GET', `/items/${encodeURIComponent(itemId)}/stock`);

export const issueStock = (tenant: string, itemId: string, qty: number, key: string) =>
  request<IssueResult>(tenant, 'POST', '/issues', { item_id: itemId, qty }, key);

export const receiveStock = (
  tenant: string,
  itemId: string,
  lotNo: string,
  expiryDate: string,
  qty: number,
  key: string,
) =>
  request<unknown>(
    tenant,
    'POST',
    '/receipts',
    { item_id: itemId, lot_no: lotNo, expiry_date: expiryDate, qty },
    key,
  );
