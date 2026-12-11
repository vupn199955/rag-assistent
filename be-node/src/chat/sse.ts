import { ChatStreamError } from './chat.types.js';

export interface SseEvent {
  event: string;
  data: unknown;
}

export function encodeEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

/** A frame may span TCP chunks, including inside UTF-8 characters and CRLF. */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let event = 'message';
  let data: string[] = [];
  function line(value: string): SseEvent | undefined {
    if (value === '') {
      const payload = data.join('\n');
      const name = event;
      data = [];
      event = 'message';
      if (!payload) return;
      try {
        return { event: name, data: JSON.parse(payload) as unknown };
      } catch {
        throw new ChatStreamError(
          'INVALID_STREAM',
          'The assistant returned an invalid stream.',
        );
      }
    }
    if (value.startsWith(':')) return;
    const split = value.indexOf(':');
    const field = split === -1 ? value : value.slice(0, split);
    let valueText = split === -1 ? '' : value.slice(split + 1);
    if (valueText.startsWith(' ')) valueText = valueText.slice(1);
    if (field === 'event') event = valueText;
    if (field === 'data') data.push(valueText);
  }
  try {
    while (true) {
      const result = await reader.read();
      buffer += result.done
        ? decoder.decode()
        : decoder.decode(result.value, { stream: true });
      if (buffer.length + data.join('').length > 1_000_000) {
        throw new ChatStreamError(
          'INVALID_STREAM',
          'The assistant stream exceeded its frame limit.',
        );
      }
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const value = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        const parsed = line(value);
        if (parsed) yield parsed;
      }
      if (result.done) {
        if (buffer.length || data.length) {
          throw new ChatStreamError(
            'INVALID_STREAM',
            'The assistant stream ended inside an event.',
          );
        }
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
