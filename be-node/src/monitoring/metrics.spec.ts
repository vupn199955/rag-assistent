import express from 'express';
import request from 'supertest';
import { createMetrics } from './metrics.js';

it('records completed successful and failed responses using route templates', async () => {
  const m = createMetrics();
  const app = express();
  app.use(m.middleware);
  app.get('/items/:id', (_req, res) => res.sendStatus(200));
  app.get('/failure', (_req, res) => res.sendStatus(503));
  app.get('/metrics', async (_req, res) =>
    res.type(m.registry.contentType).send(await m.registry.metrics()),
  );
  await request(app).get('/items/private-id?secret=hidden').expect(200);
  await request(app).get('/failure').expect(503);
  await request(app).get('/unknown-private-path').expect(404);
  await request(app).get('/metrics').expect(200);
  const output = await m.registry.metrics();
  expect(output).toContain(
    'http_requests_total{method="GET",route="/items/:id",status="200"} 1',
  );
  expect(output).toContain('route="/failure",status="503"');
  expect(output).toContain('route="unmatched",status="404"');
  expect(output).not.toContain('private-id');
  expect(output).not.toContain('unknown-private-path');
  expect(output).not.toContain('route="/metrics"');
});

it('can create isolated registries repeatedly without duplicate metrics', async () => {
  const first = createMetrics();
  const second = createMetrics();
  first.publishes.inc({ queue: 'document_uploads', outcome: 'error' });
  expect(await first.registry.metrics()).toContain('outcome="error"} 1');
  expect(await second.registry.metrics()).not.toContain('outcome="error"} 1');
});
