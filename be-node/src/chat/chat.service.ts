import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { metrics } from '../monitoring/metrics.js';
import { ChatRepository } from './chat.repository.js';
import {
  ChatStreamError,
  StaleGenerationError,
  type Answer,
  type Source,
  type Turn,
  type Usage,
} from './chat.types.js';
import { encodeEvent, readEvents } from './sse.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ERRORS: Record<string, string> = {
  OUTPUT_LIMIT:
    'The answer reached its output limit. Please ask a narrower question.',
  RETRIEVAL_FAILED: 'Unable to search the documents. Please try again later.',
  EMBEDDING_FAILED: 'Unable to search the documents. Please try again later.',
  PROVIDER_ERROR: 'The model provider could not finish this answer.',
  PROVIDER_TIMEOUT: 'The model provider timed out.',
  RATE_LIMITED: 'The model provider is busy. Please try again later.',
  INVALID_STREAM: 'The assistant returned an invalid stream.',
  INCOMPLETE_RESPONSE: 'The assistant could not finish this answer.',
  RETRIEVAL_UNAVAILABLE:
    'Unable to search the documents. Please try again later.',
  EMBEDDING_UNAVAILABLE:
    'Unable to search the documents. Please try again later.',
  MODEL_UNAVAILABLE: 'The model provider could not finish this answer.',
  CHAT_TIMEOUT: 'The assistant timed out.',
  CHAT_UNAVAILABLE: 'The assistant could not finish this answer.',
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateSources(value: unknown): Source[] {
  if (!Array.isArray(value) || value.length > 20)
    throw new ChatStreamError('INVALID_STREAM', SAFE_ERRORS.INVALID_STREAM);
  const seen = new Set<string>();
  for (const source of value) {
    if (
      !record(source) ||
      typeof source.id !== 'string' ||
      source.id.length > 100 ||
      seen.has(source.id) ||
      typeof source.documentId !== 'string' ||
      !UUID.test(source.documentId) ||
      typeof source.filename !== 'string' ||
      source.filename.length > 1000 ||
      !Number.isInteger(source.page) ||
      (source.page as number) < 1 ||
      !Number.isInteger(source.chunkIndex) ||
      (source.chunkIndex as number) < 0 ||
      typeof source.excerpt !== 'string' ||
      source.excerpt.length > 20_000
    )
      throw new ChatStreamError('INVALID_STREAM', SAFE_ERRORS.INVALID_STREAM);
    seen.add(source.id);
  }
  return value as Source[];
}

function usage(value: unknown): Usage | null {
  if (value == null) return null;
  if (
    !record(value) ||
    !['promptTokens', 'completionTokens', 'totalTokens'].every(
      (key) =>
        typeof value[key] === 'number' &&
        Number.isSafeInteger(value[key]) &&
        (value[key] as number) >= 0,
    )
  )
    throw new ChatStreamError('INVALID_STREAM', SAFE_ERRORS.INVALID_STREAM);
  return value as unknown as Usage;
}

export function uuid(value: unknown, name = 'sessionId'): string {
  if (typeof value !== 'string' || !UUID.test(value))
    throw new BadRequestException(`${name} must be a UUID`);
  return value;
}

export function pageLimit(value: string | undefined): number {
  if (value === undefined) return 30;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100)
    throw new BadRequestException('limit must be between 1 and 100');
  return Number(value);
}

@Injectable()
export class ChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatService.name);
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly leaseSeconds: number;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recovering = false;
  private readonly active = new Map<
    string,
    { abort: AbortController; settled: Promise<void> }
  >();

  constructor(
    private readonly repository: ChatRepository,
    config: ConfigService,
  ) {
    this.baseUrl = config
      .get<string>('PYTHON_API_BASE_URL', 'http://localhost:8000')
      .replace(/\/+$/, '');
    const timeout = Number(
      config.get<string>('CHAT_REQUEST_TIMEOUT_SECONDS', '180'),
    );
    const lease = Number(
      config.get<string>('CHAT_GENERATION_LEASE_SECONDS', String(timeout + 30)),
    );
    if (
      !Number.isFinite(timeout) ||
      timeout < 1 ||
      timeout > 1800 ||
      !Number.isFinite(lease) ||
      lease < timeout + 10 ||
      lease > 3600
    )
      throw new Error(
        'Chat timeout/lease configuration is invalid; lease must exceed timeout by at least 10 seconds',
      );
    this.timeoutMs = timeout * 1000;
    this.leaseSeconds = lease;
  }

  onModuleInit() {
    this.recoveryTimer = setInterval(() => {
      void this.recover();
    }, 30_000);
    this.recoveryTimer.unref();
    void this.recover();
  }

  async onModuleDestroy() {
    clearInterval(this.recoveryTimer);
    for (const entry of this.active.values()) entry.abort.abort();
    await Promise.allSettled(
      [...this.active.values()].map((entry) => entry.settled),
    );
  }

  private async recover() {
    if (this.recovering) return;
    this.recovering = true;
    try {
      const recovered = await this.repository.recover();
      if (recovered)
        this.log({
          stage: 'recovery',
          outcome: 'interrupted',
          count: recovered,
        });
    } catch {
      this.persistenceFailure('recovery');
    } finally {
      this.recovering = false;
    }
  }

  private log(fields: Record<string, unknown>) {
    this.logger.log(JSON.stringify({ event: 'chat', ...fields }));
  }

  private persistenceFailure(stage: string, turn?: Turn) {
    metrics.chatPersistenceFailures.inc();
    this.logger.error(
      JSON.stringify({
        event: 'chat',
        stage,
        outcome: 'persistence_failure',
        ...(turn
          ? {
              sessionId: turn.sessionId,
              requestId: turn.requestId,
              assistantMessageId: turn.assistantMessageId,
            }
          : {}),
      }),
    );
  }

  async createSession() {
    const id = randomUUID();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      const result: unknown = await response.json();
      if (
        !record(result) ||
        result.id !== id ||
        typeof result.model !== 'string'
      )
        throw new Error();
    } catch {
      this.log({
        stage: 'session_initialization',
        sessionId: id,
        outcome: 'upstream_error',
      });
      throw new ServiceUnavailableException(
        'The assistant is unavailable or not configured.',
      );
    }
    try {
      const session = await this.repository.create(id);
      metrics.chatSessions.inc();
      this.log({
        stage: 'session_created',
        sessionId: id,
        outcome: 'completed',
      });
      return session;
    } catch {
      this.persistenceFailure('session_create');
      throw new ServiceUnavailableException('Unable to save the chat session.');
    }
  }

  async sessions(cursor: string | undefined, limit: string | undefined) {
    if (cursor && cursor.length > 1000)
      throw new BadRequestException('Invalid session cursor');
    const size = pageLimit(limit);
    try {
      return await this.repository.sessions(cursor, size);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.persistenceFailure('session_list');
      throw new ServiceUnavailableException('Unable to load chat sessions.');
    }
  }

  async messages(
    sessionId: string,
    cursor: string | undefined,
    limit: string | undefined,
  ) {
    if (cursor) uuid(cursor, 'cursor');
    uuid(sessionId);
    const size = pageLimit(limit);
    try {
      return await this.repository.messages(sessionId, cursor, size);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.persistenceFailure('history');
      throw new ServiceUnavailableException('Unable to load chat history.');
    }
  }

  async message(
    sessionId: string,
    body: unknown,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    uuid(sessionId);
    if (!record(body))
      throw new BadRequestException('A message body is required');
    const requestId = uuid(body.clientMessageId, 'clientMessageId');
    if (
      typeof body.content !== 'string' ||
      !body.content.trim() ||
      body.content.length > 10_000
    )
      throw new BadRequestException(
        'content must contain between 1 and 10000 characters',
      );
    if (externalSignal?.aborted)
      throw new BadRequestException('The request was cancelled');
    const started = performance.now();
    let turn: Turn;
    try {
      turn = await this.repository.claim(
        sessionId,
        requestId,
        body.content.trim(),
        this.leaseSeconds,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.persistenceFailure('claim');
      throw new ServiceUnavailableException('Unable to save your message.');
    }
    const abort = new AbortController();
    let timedOut = false;
    let settled = false;
    let resolveSettled!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    this.active.set(turn.assistantMessageId, { abort, settled: settlement });
    const onExternalAbort = () => abort.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (externalSignal?.aborted) abort.abort();
    const deadline = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.timeoutMs);
    deadline.unref();
    metrics.chatActive.inc();
    this.log({
      stage: 'generation_started',
      sessionId,
      requestId,
      assistantMessageId: turn.assistantMessageId,
    });
    const answer: Answer = {
      content: '',
      sources: [],
      status: 'interrupted',
      usage: null,
    };
    const finalize = async (
      status: Answer['status'],
      code?: string,
    ): Promise<boolean> => {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      answer.status = status;
      answer.errorCode = code;
      let saved = false;
      try {
        await this.repository.finish(turn, answer);
        saved = true;
      } catch (error) {
        if (!(error instanceof StaleGenerationError))
          this.persistenceFailure('finalize', turn);
      } finally {
        const outcome =
          saved && status === 'completed'
            ? 'completed'
            : timedOut
              ? 'timeout'
              : status === 'interrupted'
                ? 'interrupted'
                : 'failed';
        metrics.chatGenerations.inc({ outcome });
        metrics.chatDuration.observe((performance.now() - started) / 1000);
        metrics.chatActive.dec();
        this.active.delete(turn.assistantMessageId);
        this.log({
          stage: 'generation_finished',
          sessionId,
          requestId,
          assistantMessageId: turn.assistantMessageId,
          outcome,
          durationMs: Math.round(performance.now() - started),
          code: saved ? code : 'PERSISTENCE_FAILED',
        });
        resolveSettled();
      }
      return saved;
    };
    let upstream: Response;
    try {
      upstream = await fetch(
        `${this.baseUrl}/chat/sessions/${sessionId}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            requestId,
            userMessageId: turn.userMessageId,
            assistantMessageId: turn.assistantMessageId,
            content: turn.content,
            history: turn.history,
          }),
          signal: abort.signal,
        },
      );
      if (
        !upstream.ok ||
        !upstream.body ||
        !upstream.headers.get('content-type')?.includes('text/event-stream')
      ) {
        await upstream.body?.cancel();
        throw new ChatStreamError(
          'UPSTREAM_UNAVAILABLE',
          'The assistant is unavailable.',
        );
      }
    } catch {
      await finalize(
        abort.signal.aborted && !timedOut ? 'interrupted' : 'failed',
        timedOut
          ? 'TIMEOUT'
          : abort.signal.aborted
            ? 'CANCELLED'
            : 'UPSTREAM_UNAVAILABLE',
      );
      abort.abort();
      if (timedOut)
        throw new GatewayTimeoutException('The assistant timed out.');
      throw new ServiceUnavailableException(
        'The assistant could not start this answer.',
      );
    }

    const events = readEvents(upstream.body!);
    let firstToken = false;
    let checkpointAt = performance.now();
    let cancelled = false;
    let wakePull: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const emit = async (event: string, value: unknown) => {
          while (
            !cancelled &&
            !abort.signal.aborted &&
            controller.desiredSize !== null &&
            controller.desiredSize <= 0
          ) {
            await new Promise<void>((resolve) => {
              wakePull = resolve;
            });
          }
          if (cancelled)
            throw new ChatStreamError('CANCELLED', 'The answer was cancelled.');
          controller.enqueue(encodeEvent(event, value));
        };
        const wakeAbort = () => {
          wakePull?.();
          wakePull = undefined;
        };
        abort.signal.addEventListener('abort', wakeAbort, { once: true });
        heartbeat = setInterval(() => {
          if (
            !cancelled &&
            !abort.signal.aborted &&
            controller.desiredSize !== null &&
            controller.desiredSize > 0
          )
            controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        }, 15_000);
        heartbeat.unref();
        void (async () => {
          try {
            await emit('meta', {
              sessionId,
              requestId,
              userMessageId: turn.userMessageId,
              assistantMessageId: turn.assistantMessageId,
            });
            let terminal = false;
            for await (const event of events) {
              if (abort.signal.aborted)
                throw new ChatStreamError(
                  timedOut ? 'TIMEOUT' : 'CANCELLED',
                  'The answer was cancelled.',
                );
              if (!record(event.data))
                throw new ChatStreamError(
                  'INVALID_STREAM',
                  SAFE_ERRORS.INVALID_STREAM,
                );
              if (event.event === 'meta') continue;
              if (event.event === 'sources') {
                answer.sources = validateSources(event.data.sources);
                await emit('sources', { sources: answer.sources });
              } else if (event.event === 'delta') {
                if (typeof event.data.text !== 'string')
                  throw new ChatStreamError(
                    'INVALID_STREAM',
                    SAFE_ERRORS.INVALID_STREAM,
                  );
                if (answer.content.length + event.data.text.length > 1_000_000)
                  throw new ChatStreamError(
                    'OUTPUT_LIMIT',
                    SAFE_ERRORS.OUTPUT_LIMIT,
                  );
                if (event.data.text && !firstToken) {
                  firstToken = true;
                  metrics.chatFirstToken.observe(
                    (performance.now() - started) / 1000,
                  );
                }
                answer.content += event.data.text;
                if (performance.now() - checkpointAt >= 1000) {
                  try {
                    await this.repository.checkpoint(turn, answer);
                  } catch (error) {
                    if (!(error instanceof StaleGenerationError))
                      this.persistenceFailure('checkpoint', turn);
                    throw new ChatStreamError(
                      'PERSISTENCE_FAILED',
                      'Unable to save this answer.',
                    );
                  }
                  checkpointAt = performance.now();
                }
                await emit('delta', { text: event.data.text });
              } else if (event.event === 'error') {
                const code =
                  typeof event.data.code === 'string' &&
                  Object.hasOwn(SAFE_ERRORS, event.data.code)
                    ? event.data.code
                    : 'PROVIDER_ERROR';
                throw new ChatStreamError(code, SAFE_ERRORS[code]);
              } else if (event.event === 'done') {
                if (
                  event.data.assistantMessageId !== turn.assistantMessageId ||
                  event.data.status !== 'completed' ||
                  typeof event.data.model !== 'string' ||
                  event.data.model.length > 200 ||
                  typeof event.data.finishReason !== 'string' ||
                  event.data.finishReason.length > 100
                )
                  throw new ChatStreamError(
                    'INVALID_STREAM',
                    SAFE_ERRORS.INVALID_STREAM,
                  );
                answer.model = event.data.model;
                answer.finishReason = event.data.finishReason;
                answer.usage = usage(event.data.usage);
                if (!(await finalize('completed')))
                  throw new ChatStreamError(
                    'PERSISTENCE_FAILED',
                    'Unable to save this answer. Reload the history before continuing.',
                  );
                await emit('done', {
                  assistantMessageId: turn.assistantMessageId,
                  status: 'completed',
                  finishReason: answer.finishReason,
                  usage: answer.usage,
                  model: answer.model,
                });
                terminal = true;
                break;
              } else
                throw new ChatStreamError(
                  'INVALID_STREAM',
                  SAFE_ERRORS.INVALID_STREAM,
                );
            }
            if (!terminal)
              throw new ChatStreamError(
                'INVALID_STREAM',
                'The answer ended unexpectedly.',
              );
          } catch (error) {
            const code = timedOut
              ? 'TIMEOUT'
              : abort.signal.aborted
                ? 'CANCELLED'
                : error instanceof ChatStreamError
                  ? error.code
                  : 'PROVIDER_ERROR';
            await finalize(
              code === 'CANCELLED' ? 'interrupted' : 'failed',
              code,
            );
            if (!cancelled) {
              const message = timedOut
                ? 'The assistant timed out.'
                : error instanceof ChatStreamError
                  ? error.message
                  : 'The assistant could not finish this answer.';
              try {
                controller.enqueue(encodeEvent('error', { code, message }));
              } catch {
                /* A disconnected reader cannot receive a terminal event. */
              }
            }
          } finally {
            clearInterval(heartbeat);
            abort.signal.removeEventListener('abort', wakeAbort);
            abort.abort();
            try {
              await events.return(undefined);
            } catch {
              /* The upstream may already be closed. */
            }
            if (!cancelled) {
              try {
                controller.close();
              } catch {
                /* Already closed. */
              }
            }
          }
        })();
      },
      pull() {
        wakePull?.();
        wakePull = undefined;
      },
      cancel() {
        cancelled = true;
        clearInterval(heartbeat);
        abort.abort();
        wakePull?.();
        return settlement;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  }
}
