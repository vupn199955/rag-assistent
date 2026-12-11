import {
  collectDefaultMetrics,
  Counter,
  Histogram,
  Registry,
} from '@prometheus-io/client';
import type { Request, Response, NextFunction } from 'express';

export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const requests = new Counter({
    name: 'http_requests_total',
    help: 'Completed HTTP requests',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP response duration',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const publishes = new Counter({
    name: 'rabbitmq_publish_attempts_total',
    help: 'Publish attempts by outcome; failures may still have reached the broker',
    labelNames: ['queue', 'outcome'] as const,
    registers: [registry],
  });
  function middleware(req: Request, res: Response, next: NextFunction) {
    if (req.path === '/metrics') return next();
    const start = process.hrtime.bigint();
    res.once('finish', () => {
      const method = [
        'GET',
        'HEAD',
        'POST',
        'PUT',
        'PATCH',
        'DELETE',
        'OPTIONS',
      ].includes(req.method)
        ? req.method
        : 'OTHER';
      const route =
        typeof req.route?.path === 'string' ? req.route.path : 'unmatched';
      const labels = { method, route, status: String(res.statusCode) };
      requests.inc(labels);
      duration.observe(labels, Number(process.hrtime.bigint() - start) / 1e9);
    });
    next();
  }
  return { registry, requests, duration, publishes, middleware };
}

export const metrics = createMetrics();
