import { describe, expect, it } from "vitest";
import { readServerEvents } from "./sse";

function bytes(chunks: Uint8Array[], onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
    cancel: onCancel,
  });
}
const encode = (value: string) => new TextEncoder().encode(value);

describe("SSE parser", () => {
  it("preserves split UTF-8, CRLF, multiline data and ignores heartbeats", async () => {
    const input = encode(': heartbeat\r\nevent: delta\r\ndata: {"text":\r\ndata: "Chào 🌏"}\r\n\r\n');
    const chunks = [...input].map((byte) => new Uint8Array([byte]));
    const frames = [];
    for await (const frame of readServerEvents(bytes(chunks))) frames.push(frame);
    expect(frames).toEqual([{ event: "delta", data: '{"text":\n"Chào 🌏"}' }]);
  });
  it("supports LF and CR delimiters, multiple events per chunk, empty and unknown fields", async () => {
    const frames = [];
    for await (const frame of readServerEvents(bytes([encode("id: 4\nevent: meta\ndata: {}\n\nretry: 1000\revent: delta\rdata: hi\r\r")]))) frames.push(frame);
    expect(frames).toEqual([{ event: "meta", data: "{}" }, { event: "delta", data: "hi" }]);
  });
  it("discards an incomplete last frame", async () => {
    const frames = [];
    for await (const frame of readServerEvents(bytes([encode('event: done\ndata: {"status":"completed"}\n')]))) frames.push(frame);
    expect(frames).toEqual([]);
  });
  it("rejects malformed UTF-8", async () => {
    await expect(readServerEvents(bytes([new Uint8Array([0xff])])).next()).rejects.toThrow();
  });
  it("rejects oversized events", async () => {
    await expect(readServerEvents(bytes([encode(`data: ${"x".repeat(1_000_001)}`)])).next()).rejects.toThrow("oversized");
  });
  it("aborts a pending read and cancels the response body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const controller = new AbortController();
    const next = readServerEvents(body, controller.signal).next();
    controller.abort();
    await expect(next).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
  });
});
