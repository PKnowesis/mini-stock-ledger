import type { FastifyPluginAsync } from 'fastify';
import { HttpError } from './errors';
import { runIdempotent } from './idempotency';
import { getStock, issue, receive } from './stock.service';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
  }
}

const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_QTY = 1_000_000;

const idParam = { type: 'string', minLength: 1, maxLength: 64 } as const;

const receiptSchema = {
  body: {
    type: 'object',
    required: ['item_id', 'lot_no', 'expiry_date', 'qty'],
    additionalProperties: false,
    properties: {
      item_id: idParam,
      lot_no: { type: 'string', minLength: 1, maxLength: 64 },
      expiry_date: { type: 'string', format: 'date' },
      qty: { type: 'integer', minimum: 1, maximum: MAX_QTY },
    },
  },
} as const;

const issueSchema = {
  body: {
    type: 'object',
    required: ['item_id', 'qty'],
    additionalProperties: false,
    properties: {
      item_id: idParam,
      qty: { type: 'integer', minimum: 1, maximum: MAX_QTY },
    },
  },
} as const;

function idempotencyKey(header: unknown): string | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || header.length < 1 || header.length > 255) {
    throw new HttpError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-255 characters.');
  }
  return header;
}

export const apiRoutes: FastifyPluginAsync = async (api) => {
  // Rule 5: every request must name its tenant; handlers only ever see req.tenantId.
  api.decorateRequest('tenantId', '');
  api.addHook('onRequest', async (req) => {
    const tenant = req.headers['x-tenant-id'];
    if (typeof tenant !== 'string' || !TENANT_RE.test(tenant)) {
      throw new HttpError(
        400,
        'invalid_tenant',
        'X-Tenant-Id header is required (1-64 chars: letters, digits, _ or -).',
      );
    }
    req.tenantId = tenant;
  });

  api.post<{ Body: { item_id: string; lot_no: string; expiry_date: string; qty: number } }>(
    '/receipts',
    { schema: receiptSchema },
    async (req, reply) => {
      const b = req.body;
      const input = { itemId: b.item_id, lotNo: b.lot_no, expiryDate: b.expiry_date, qty: b.qty };
      const result = await runIdempotent(
        req.tenantId,
        idempotencyKey(req.headers['idempotency-key']),
        'POST /receipts',
        [input.itemId, input.lotNo, input.expiryDate, input.qty],
        (tx) => receive(tx, req.tenantId, input),
      );
      if (result.replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.status(result.status).send(result.body);
    },
  );

  api.post<{ Body: { item_id: string; qty: number } }>(
    '/issues',
    { schema: issueSchema },
    async (req, reply) => {
      const input = { itemId: req.body.item_id, qty: req.body.qty };
      const result = await runIdempotent(
        req.tenantId,
        idempotencyKey(req.headers['idempotency-key']),
        'POST /issues',
        [input.itemId, input.qty],
        (tx) => issue(tx, req.tenantId, input),
      );
      if (result.replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.status(result.status).send(result.body);
    },
  );

  api.get<{ Params: { id: string } }>('/items/:id/stock', async (req) =>
    getStock(req.tenantId, req.params.id),
  );
};
