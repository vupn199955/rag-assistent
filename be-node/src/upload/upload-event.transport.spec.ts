import { ConfigService } from '@nestjs/config';
import type { OutboxMessage } from '@nestjs/outbox';
import {
  connect,
  type AmqpConnectionManager,
  type Channel,
  type CreateChannelOpts,
  type Options,
} from 'amqp-connection-manager';
import { EventEmitter } from 'node:events';
import { UploadEventTransport } from './upload-event.transport.js';

vi.mock('amqp-connection-manager', () => ({ connect: vi.fn() }));

const message: OutboxMessage = {
  id: 'event-id',
  topic: 'document.uploaded',
  headers: {},
  key: null,
  payload: { documentId: 'document-id' },
  createdAt: 100,
  availableAt: 100,
  attempts: 0,
  lastError: null,
};

async function setup() {
  const brokerChannel = Object.assign(new EventEmitter(), {
    assertQueue: vi.fn().mockResolvedValue(undefined),
  });
  const sendToQueue = vi.fn(
    async (_queue: string, _content: Buffer, _options: Options.Publish) => true,
  );
  const wrapper = { on: vi.fn(), sendToQueue };
  const connection = {
    createChannel: vi.fn((_options: CreateChannelOpts) => wrapper),
    close: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(connect).mockReturnValue(
    connection as unknown as AmqpConnectionManager,
  );
  const transport = new UploadEventTransport(
    new ConfigService({ RABBITMQ_URL: 'amqp://localhost' }),
  );
  const { setup } = connection.createChannel.mock.calls[0]![0];
  await (setup as (channel: Channel) => Promise<void>)(
    brokerChannel as unknown as Channel,
  );
  const options = { signal: new AbortController().signal };
  return { brokerChannel, transport, options, sendToQueue, connection };
}

describe('UploadEventTransport', () => {
  it('waits for broker confirmation and preserves the outbox envelope', async () => {
    const { transport, options, sendToQueue, connection } = await setup();
    const confirmation = Promise.withResolvers<boolean>();
    sendToQueue.mockReturnValueOnce(confirmation.promise);
    const confirmed = vi.fn();
    const publishing = transport.publish(message, options).then(confirmed);
    expect(confirmed).not.toHaveBeenCalled();

    const [queue, content, properties] = sendToQueue.mock.calls[0]!;
    expect(queue).toBe('document_uploads');
    expect(JSON.parse(content.toString())).toEqual({
      pattern: message.topic,
      data: {
        id: message.id,
        topic: message.topic,
        key: null,
        headers: {},
        createdAt: message.createdAt,
        payload: message.payload,
      },
    });
    expect(properties).toMatchObject({
      mandatory: true,
      persistent: true,
      messageId: message.id,
    });

    confirmation.resolve(true);
    await publishing;
    expect(confirmed).toHaveBeenCalledOnce();
    await transport.onApplicationShutdown();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it('rejects a returned publish even after it is confirmed and restores the queue', async () => {
    const { transport, brokerChannel, options, sendToQueue } = await setup();
    sendToQueue.mockImplementationOnce(async (_queue, _content, properties) => {
      brokerChannel.emit('return', { properties });
      return true;
    });

    await expect(transport.publish(message, options)).rejects.toThrow(
      'RabbitMQ did not route the event to document_uploads',
    );
    expect(brokerChannel.assertQueue).toHaveBeenCalledTimes(2);
    await expect(transport.publish(message, options)).resolves.toBeUndefined();
    const [first, retry] = sendToQueue.mock.calls;
    expect(first![2].messageId).toEqual(retry![2].messageId);
    expect(first![2].correlationId).not.toEqual(retry![2].correlationId);
  });

  it('propagates a negative broker acknowledgement', async () => {
    const { transport, sendToQueue, options } = await setup();
    sendToQueue.mockRejectedValueOnce(new Error('Broker rejected the publish'));
    await expect(transport.publish(message, options)).rejects.toThrow(
      'Broker rejected the publish',
    );
  });
});
