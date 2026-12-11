export interface ServerEvent { event: string; data: string }

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("The request was stopped.", "AbortError");
}

/** Parse event frames, independently of transport chunk and UTF-8 boundaries. */
export async function* readServerEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<ServerEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  let dataLength = 0;
  const limit = 1_000_000;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) throw abortError(signal);
    while (true) {
      const chunk = await reader.read();
      if (signal?.aborted) throw abortError(signal);
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      if (buffer.length > limit) throw new Error("The server sent an oversized stream event.");
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r\n|\r|\n/.exec(buffer))) {
        if (!chunk.done && boundary[0] === "\r" && boundary.index === buffer.length - 1) break;
        const line = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (line === "") {
          if (data.length) yield { event, data: data.join("\n") };
          event = "message";
          data = [];
          dataLength = 0;
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          let value = colon === -1 ? "" : line.slice(colon + 1);
          if (value.startsWith(" ")) value = value.slice(1);
          if (field === "event") event = value;
          if (field === "data") {
            data.push(value);
            dataLength += value.length;
            if (dataLength > limit) throw new Error("The server sent an oversized stream event.");
          }
        }
      }
      // An event without its terminating blank line is incomplete and discarded.
      if (chunk.done) break;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
