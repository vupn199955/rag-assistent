import {
  collectDefaultMetrics,
  Counter,
  Gauge,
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
  const chatSessions = new Counter({
    name: 'chat_sessions_created_total',
    help: 'Persisted chat sessions',
    registers: [registry],
  });
  const chatGenerations = new Counter({
    name: 'chat_generations_total',
    help: 'Chat generation outcomes independent of HTTP status',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });
  const chatDuration = new Histogram({
    name: 'chat_generation_duration_seconds',
    help: 'End-to-end generation duration including retrieval and persistence',
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 15, 30, 60, 120, 180, 240],
    registers: [registry],
  });
  const chatFirstToken = new Histogram({
    name: 'chat_time_to_first_token_seconds',
    help: 'Time to first answer token, excluding metadata and heartbeats',
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 15, 30, 60, 120, 180],
    registers: [registry],
  });
  const chatActive = new Gauge({
    name: 'chat_streams_active',
    help: 'Active chat generations in this process',
    registers: [registry],
  });
  const chatPersistenceFailures = new Counter({
    name: 'chat_persistence_failures_total',
    help: 'Chat persistence operation failures',
    registers: [registry],
  });
  const chatRecovered = new Counter({
    name: 'chat_recovered_interruptions_total',
    help: 'Expired chat generation leases recovered',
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
  return {
    registry,
    requests,
    duration,
    publishes,
    middleware,
    chatSessions,
    chatGenerations,
    chatDuration,
    chatFirstToken,
    chatActive,
    chatPersistenceFailures,
    chatRecovered,
  };
}

export const metrics = createMetrics();
