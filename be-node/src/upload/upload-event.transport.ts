import { metrics } from '../monitoring/metrics.js';
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OutboxTransport,
  type OutboxEnvelope,
  type OutboxMessage,
} from '@nestjs/outbox';
import {
  connect,
  type AmqpConnectionManager,
  type Channel,
  type ChannelWrapper,
} from 'amqp-connection-manager';
import { randomUUID } from 'node:crypto';

const UPLOAD_QUEUE = 'document_uploads';
const QUEUE_OPTIONS = {
  durable: true,
  arguments: {
    'x-queue-type': 'quorum',
    'x-delivery-limit': 5,
    'x-dead-letter-exchange': '',
    'x-dead-letter-routing-key': `${UPLOAD_QUEUE}.dead`,
  },
};

@Injectable()
export class UploadEventTransport
  extends OutboxTransport
  implements OnApplicationShutdown
{
  private readonly logger = new Logger(UploadEventTransport.name);
  private readonly connection: AmqpConnectionManager;
  private readonly channel: ChannelWrapper;
  private readonly pending = new Map<string, { returned: boolean }>();

  constructor(config: ConfigService) {
    super();
    this.connection = connect([config.getOrThrow<string>('RABBITMQ_URL')], {
      connectionOptions: { timeout: 5000 },
    });
    this.channel = this.connection.createChannel({
      confirm: true,
      // Expire queued publishes before the outbox starts another attempt.
      publishTimeout: 4000,
      setup: async (channel: Channel) => {
        channel.on('return', (returned) => {
          const attempt = this.pending.get(returned.properties.correlationId);
          if (!attempt) return;

          attempt.returned = true;
          // The queue can disappear without closing this publishing channel.
          void channel.assertQueue(UPLOAD_QUEUE, QUEUE_OPTIONS).catch(() => {
            this.logger.warn(
              `Could not restore RabbitMQ queue ${UPLOAD_QUEUE}`,
            );
          });
        });
        await channel.assertQueue(UPLOAD_QUEUE, QUEUE_OPTIONS);
      },
    });
    this.channel.on('error', () => {
      this.logger.warn(`Could not configure RabbitMQ queue ${UPLOAD_QUEUE}`);
    });
  }

  async publish(
    message: OutboxMessage,
    { signal }: { signal: AbortSignal },
  ): Promise<void> {
    signal.throwIfAborted();
    const { id, topic, key, headers, createdAt, payload } = message;
    const data: OutboxEnvelope = {
      id,
      topic,
      key,
      headers,
      createdAt,
      payload,
    };
    const content = Buffer.from(JSON.stringify({ pattern: topic, data }));
    const correlationId = randomUUID();
    const attempt = { returned: false };
    this.pending.set(correlationId, attempt);

    try {
      await this.channel.sendToQueue(UPLOAD_QUEUE, content, {
        mandatory: true,
        persistent: true,
        contentType: 'application/json',
        messageId: id,
        correlationId,
      });
      // RabbitMQ returns an unroutable mandatory publish before confirming it.
      if (attempt.returned) {
        throw new Error(`RabbitMQ did not route the event to ${UPLOAD_QUEUE}`);
      }
      metrics.publishes.inc({ queue: UPLOAD_QUEUE, outcome: 'success' });
    } catch (error) {
      metrics.publishes.inc({ queue: UPLOAD_QUEUE, outcome: 'error' });
      throw error;
    } finally {
      this.pending.delete(correlationId);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.connection.close();
  }
}
