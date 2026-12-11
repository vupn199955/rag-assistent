import { readEvents } from './sse.js';

async function parse(text: string, bytewise = false) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytewise)
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      else controller.enqueue(bytes);
      controller.close();
    },
  });
  return Array.fromAsync(readEvents(stream));
}

it('parses split UTF-8, CRLF, heartbeat comments and multiline data', async () => {
  expect(
    await parse(
      ': heartbeat\r\n\r\nevent: delta\r\ndata: {"text":\r\ndata: "Xin chào 🌏"}\r\n\r\n',
      true,
    ),
  ).toEqual([{ event: 'delta', data: { text: 'Xin chào 🌏' } }]);
});

it('rejects incomplete and malformed frames', async () => {
  await expect(
    parse('event: delta\ndata: {"text":"unfinished"}'),
  ).rejects.toThrow('ended inside');
  await expect(parse('event: delta\ndata: broken\n\n')).rejects.toThrow(
    'invalid stream',
  );
  await expect(parse('event: delta\ndata: broken\n\n')).rejects.toMatchObject({
    code: 'INVALID_STREAM',
  });
});

it('cancels the upstream reader when the consumer stops at a terminal event', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n'));
    },
    cancel,
  });
  for await (const _event of readEvents(stream)) break;
  expect(cancel).toHaveBeenCalledOnce();
});
