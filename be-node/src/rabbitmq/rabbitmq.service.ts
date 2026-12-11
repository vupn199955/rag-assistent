import { metrics } from '../monitoring/metrics.js';
import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';

export const RABBITMQ_CLIENT = Symbol('RABBITMQ_CLIENT');
export const PUBLISH_TIMEOUT_MS = 5000;

@Injectable()
export class RabbitmqService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RabbitmqService.name);
  private readonly queue: string;

  constructor(
    @Inject(RABBITMQ_CLIENT) private readonly client: ClientProxy,
    config: ConfigService,
  ) {
    this.queue = config.get<string>('RABBITMQ_QUEUE', 'test_queue');
  }

  async onModuleInit(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.client.connect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('RabbitMQ startup timed out')),
            10000,
          );
        }),
      ]);
      this.logger.log(`RabbitMQ queue ready: ${this.queue}`);
    } catch {
      await this.client.close();
      throw new Error(
        'RabbitMQ connection failed; check RABBITMQ_URL and start RabbitMQ',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async publish(message: string) {
    const data = {
      id: randomUUID(),
      message,
      createdAt: new Date().toISOString(),
    };
    try {
      await firstValueFrom(
        this.client
          .emit('test.message', data)
          .pipe(timeout(PUBLISH_TIMEOUT_MS)),
      );
      metrics.publishes.inc({ queue: this.queue, outcome: 'success' });
    } catch {
      metrics.publishes.inc({ queue: this.queue, outcome: 'error' });
      // A timeout may happen after acceptance; callers must not assume retries are unique.
      throw new ServiceUnavailableException(
        'RabbitMQ publish failed or timed out',
      );
    }
    return { id: data.id, queue: this.queue, status: 'queued' as const };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client.close();
  }
}
