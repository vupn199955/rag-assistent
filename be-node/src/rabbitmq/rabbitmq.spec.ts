import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { NEVER, of, throwError } from 'rxjs';
import { RabbitmqController } from './rabbitmq.controller.js';
import { RabbitmqService } from './rabbitmq.service.js';

function setup() {
  const client = {
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    emit: vi.fn(
      (
        _pattern: string,
        _data: { id: string; message: string; createdAt: string },
      ) => of(undefined),
    ),
  };
  const service = new RabbitmqService(
    client as unknown as ClientProxy,
    new ConfigService({ RABBITMQ_QUEUE: 'test_queue' }),
  );
  return { client, service, controller: new RabbitmqController(service) };
}

describe('RabbitMQ publishing', () => {
  afterEach(() => vi.useRealTimers());

  it('connects on startup and closes on shutdown', async () => {
    const { service, client } = setup();
    await service.onModuleInit();
    expect(client.connect).toHaveBeenCalledOnce();
    await service.onApplicationShutdown();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('cleans up failed startup connections', async () => {
    const { service, client } = setup();
    client.connect.mockRejectedValue(new Error('unavailable'));
    await expect(service.onModuleInit()).rejects.toThrow(
      'RabbitMQ connection failed',
    );
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('bounds the startup wait', async () => {
    vi.useFakeTimers();
    const { service, client } = setup();
    client.connect.mockReturnValue(new Promise(() => {}));
    const result = expect(service.onModuleInit()).rejects.toThrow(
      'RabbitMQ connection failed',
    );
    await vi.advanceTimersByTimeAsync(10000);
    await result;
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('publishes the cross-language event and returns its ID', async () => {
    const { service, client } = setup();
    const result = await service.publish('Hello from NestJS');
    expect(client.emit).toHaveBeenCalledWith('test.message', {
      id: result.id,
      message: 'Hello from NestJS',
      createdAt: expect.any(String),
    });
    expect(result).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      queue: 'test_queue',
      status: 'queued',
    });
    expect(
      Number.isNaN(Date.parse(client.emit.mock.calls[0]![1].createdAt)),
    ).toBe(false);
  });

  it('waits for the broker confirmation', async () => {
    const { service, client } = setup();
    let confirm: (() => void) | undefined;
    const { Observable } = await import('rxjs');
    client.emit.mockReturnValue(
      new Observable((subscriber) => {
        confirm = () => {
          subscriber.next(undefined);
          subscriber.complete();
        };
      }),
    );
    let settled = false;
    const result = service.publish('hello').then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    confirm!();
    await result;
    expect(settled).toBe(true);
  });

  it('returns service unavailable on a broker failure', async () => {
    const { service, client } = setup();
    client.emit.mockReturnValue(throwError(() => new Error('disconnected')));
    await expect(service.publish('hello')).rejects.toMatchObject({
      status: 503,
    });
  });

  it('returns service unavailable after five seconds', async () => {
    vi.useFakeTimers();
    const { service, client } = setup();
    client.emit.mockReturnValue(NEVER);
    const result = expect(service.publish('hello')).rejects.toMatchObject({
      status: 503,
    });
    await vi.advanceTimersByTimeAsync(5000);
    await result;
  });

  it.each([
    null,
    {},
    [],
    { message: '' },
    { message: '   ' },
    { message: 3 },
    { message: 'x'.repeat(4097) },
  ])('rejects invalid request %j', (body) => {
    const { controller, client } = setup();
    expect(() => controller.publish(body)).toThrow('message must be');
    expect(client.emit).not.toHaveBeenCalled();
  });

  it('accepts the maximum length', async () => {
    const { controller } = setup();
    await expect(
      controller.publish({ message: 'x'.repeat(4096) }),
    ).resolves.toMatchObject({ status: 'queued' });
  });
});
