import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { HttpError } from './errors';
import { apiRoutes } from './routes';

export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  // Checks that the API can reach the database.
  app.get('/health', async () => {
    await db.execute(sql`select 1`);
    return { status: 'ok' };
  });

  app.register(apiRoutes, { prefix: '/api/v1' });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof HttpError) {
      return reply
        .status(err.status)
        .send({ error: err.code, message: err.message, ...err.details });
    }
    // Fastify's own 4xx errors (schema validation, malformed JSON, ...).
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: 'bad_request', message: err.message });
    }
    req.log.error(err);
    return reply.status(500).send({ error: 'internal_error', message: 'Unexpected error.' });
  });

  return app;
}
