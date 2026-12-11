import {
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatRepository } from './chat.repository.js';
import { ChatService } from './chat.service.js';
import type { Answer, Turn } from './chat.types.js';
import { metrics } from '../monitoring/metrics.js';

const sessionId = '18f49510-e1b2-4eb1-a08b-34ff8c46bcb1';
const requestId = '18f49510-e1b2-4eb1-a08b-34ff8c46bcb2';
const assistantMessageId = '18f49510-e1b2-4eb1-a08b-34ff8c46bcb3';
const userMessageId = '18f49510-e1b2-4eb1-a08b-34ff8c46bcb4';
const turn: Turn = {
  sessionId,
  requestId,
  assistantMessageId,
  userMessageId,
  content: 'Question',
  history: [
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
  ],
};
const source = {
  id: 'S1',
  documentId: sessionId,
  filename: 'reference.pdf',
  page: 2,
  chunkIndex: 1,
  excerpt: 'Evidence',
};
const done = {
  assistantMessageId,
  status: 'completed',
  finishReason: 'stop',
  model: 'MiniMax-M3.1-Flash',
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
};
const event = (name: string, data: unknown) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const body = { clientMessageId: requestId, content: 'Question' };

describe('Chat streaming', () => {
  let service: ChatService;
  let repository: {
    claim: ReturnType<typeof vi.fn>;
    finish: ReturnType<typeof vi.fn>;
    checkpoint: ReturnType<typeof vi.fn>;
    recover: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    sessions: ReturnType<typeof vi.fn>;
    messages: ReturnType<typeof vi.fn>;
  };
  let fetchMock: ReturnType<typeof vi.fn>;
  let saved: Answer[];

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    saved = [];
    repository = {
      claim: vi.fn().mockResolvedValue(turn),
      finish: vi.fn().mockImplementation(async (_turn, answer) => {
        saved.push(structuredClone(answer));
      }),
      checkpoint: vi.fn().mockResolvedValue(undefined),
      recover: vi.fn().mockResolvedValue(0),
      create: vi.fn(),
      sessions: vi.fn(),
      messages: vi.fn(),
    };
    service = new ChatService(
      repository as unknown as ChatRepository,
      new ConfigService({}),
    );
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function response(text: string) {
    fetchMock.mockResolvedValueOnce(
      new Response(text, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
  }

  it('streams sources and deltas, supplies server history and commits before done', async () => {
    response(
      event('sources', { sources: [source] }) +
        event('delta', { text: 'Evidence [S1]' }) +
        event('done', done),
    );
    const output = await service.message(sessionId, body);
    expect(output.status).toBe(200);
    expect(output.headers.get('x-accel-buffering')).toBe('no');
    expect(output.headers.get('cache-control')).toContain('no-transform');
    const text = await output.text();
    expect(text).toContain('event: meta');
    expect(text).toContain('Evidence [S1]');
    expect(text).toContain('event: done');
    expect(saved).toEqual([
      {
        content: 'Evidence [S1]',
        sources: [source],
        status: 'completed',
        model: done.model,
        usage: done.usage,
        finishReason: 'stop',
        errorCode: undefined,
      },
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      requestId,
      userMessageId,
      assistantMessageId,
      content: turn.content,
      history: turn.history,
    });
    expect(repository.finish).toHaveBeenCalledOnce();
  });

  it('never emits done when final persistence fails', async () => {
    repository.finish.mockRejectedValueOnce(
      new Error('private database information'),
    );
    response(event('delta', { text: 'Partial' }) + event('done', done));
    const output = await (await service.message(sessionId, body)).text();
    expect(output).toContain('PERSISTENCE_FAILED');
    expect(output).not.toContain('event: done');
    expect(output).not.toContain('private database');
  });

  it('stops generation when a progress checkpoint cannot be persisted', async () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(2000);
    repository.checkpoint.mockRejectedValueOnce(
      new Error('private database failure'),
    );
    response(event('delta', { text: 'Partial' }) + event('done', done));
    const output = await (await service.message(sessionId, body)).text();
    expect(repository.checkpoint).toHaveBeenCalledOnce();
    expect(output).toContain('PERSISTENCE_FAILED');
    expect(output).not.toContain('event: done');
    expect(output).not.toContain('private database');
    expect(saved[0]).toMatchObject({
      content: 'Partial',
      status: 'failed',
      errorCode: 'PERSISTENCE_FAILED',
    });
  });

  it('saves partial text and marks a truncated stream failed', async () => {
    response(event('delta', { text: 'Partial' }));
    const output = await (await service.message(sessionId, body)).text();
    expect(output).toContain('event: error');
    expect(saved[0]).toMatchObject({
      content: 'Partial',
      status: 'failed',
      errorCode: 'INVALID_STREAM',
    });
  });

  it('sanitizes unknown provider error messages and retains known output-limit status', async () => {
    response(
      event('delta', { text: 'Partial' }) +
        event('error', {
          code: 'OUTPUT_LIMIT',
          message: 'API secret database stuff',
        }),
    );
    const output = await (await service.message(sessionId, body)).text();
    expect(output).toContain('OUTPUT_LIMIT');
    expect(output).not.toContain('API secret');
    expect(saved[0]).toMatchObject({
      content: 'Partial',
      status: 'failed',
      errorCode: 'OUTPUT_LIMIT',
    });
  });

  it('rejects malformed source payloads', async () => {
    response(event('sources', { sources: [{ ...source, page: -1 }] }));
    const output = await (await service.message(sessionId, body)).text();
    expect(output).toContain('INVALID_STREAM');
    expect(saved[0].status).toBe('failed');
  });

  it('reports early Python failure as HTTP error and finalizes the placeholder', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('private traceback', { status: 503 }),
    );
    await expect(service.message(sessionId, body)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(saved[0]).toMatchObject({
      status: 'failed',
      errorCode: 'UPSTREAM_UNAVAILABLE',
    });
  });

  it('rejects duplicate claims without invoking Python', async () => {
    repository.claim.mockRejectedValueOnce(new ConflictException('duplicate'));
    await expect(service.message(sessionId, body)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { ...body, content: '' },
    { ...body, content: 'a'.repeat(10_001) },
    { ...body, clientMessageId: 'bad' },
  ])('rejects invalid input before writing %o', async (input) => {
    await expect(service.message(sessionId, input)).rejects.toThrow();
    expect(repository.claim).not.toHaveBeenCalled();
  });

  it('abort before upstream headers persists interrupted and cancels upstream', async () => {
    const external = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, options) => {
      external.abort();
      expect(options.signal.aborted).toBe(true);
      throw new Error('aborted');
    });
    await expect(
      service.message(sessionId, body, external.signal),
    ).rejects.toThrow();
    expect(saved[0]).toMatchObject({
      status: 'interrupted',
      errorCode: 'CANCELLED',
    });
  });

  it('cancels upstream on Stop and preserves the text already received', async () => {
    let upstreamSignal!: AbortSignal;
    fetchMock.mockImplementationOnce(async (_url, options) => {
      upstreamSignal = options.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(event('delta', { text: 'Partial' })),
            );
            upstreamSignal.addEventListener(
              'abort',
              () => controller.error(new Error('cancelled')),
              { once: true },
            );
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    });
    const result = await service.message(sessionId, body);
    const reader = result.body!.getReader();
    await reader.read(); // meta
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('Partial');
    await reader.cancel();
    expect(upstreamSignal.aborted).toBe(true);
    expect(saved[0]).toMatchObject({
      content: 'Partial',
      status: 'interrupted',
      errorCode: 'CANCELLED',
    });
  });

  it('times out while the provider is silent, independently of heartbeat output', async () => {
    vi.useFakeTimers();
    service = new ChatService(
      repository as unknown as ChatRepository,
      new ConfigService({
        CHAT_REQUEST_TIMEOUT_SECONDS: '1',
        CHAT_GENERATION_LEASE_SECONDS: '11',
      }),
    );
    fetchMock.mockImplementationOnce(
      async (_url, options) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              options.signal.addEventListener(
                'abort',
                () => controller.error(new Error('aborted')),
                { once: true },
              );
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );
    const pending = (await service.message(sessionId, body)).text();
    await vi.advanceTimersByTimeAsync(1100);
    expect(await pending).toContain('TIMEOUT');
    expect(saved[0]).toMatchObject({ status: 'failed', errorCode: 'TIMEOUT' });
    expect(await metrics.registry.metrics()).toContain('outcome="timeout"');
  });

  it('does not claim a session if the request has already disconnected', async () => {
    await expect(
      service.message(sessionId, body, AbortSignal.abort()),
    ).rejects.toThrow('cancelled');
    expect(repository.claim).not.toHaveBeenCalled();
  });

  it('initializes Python before storing a new session', async () => {
    fetchMock.mockImplementationOnce(async (_url, options) => {
      expect(repository.create).not.toHaveBeenCalled();
      return Response.json(
        { id: JSON.parse(options.body).sessionId, model: done.model },
        { status: 201 },
      );
    });
    repository.create.mockImplementationOnce(async (id) => ({
      id,
      title: 'New chat',
    }));
    expect(await service.createSession()).toMatchObject({ title: 'New chat' });
  });

  it('does not create a Node session when Python configuration is missing', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(service.createSession()).rejects.toThrow(
      'unavailable or not configured',
    );
    expect(repository.create).not.toHaveBeenCalled();
  });
});
