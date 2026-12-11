import { afterEach, describe, expect, it, vi } from "vitest";
import { createSession, listMessages, listSessions, parseChatEvent, streamMessage } from "./chat";

afterEach(() => vi.unstubAllGlobals());
const session = { id: "session", title: "A question", createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z" };
const meta = { sessionId: "session", requestId: "request", userMessageId: "user", assistantMessageId: "assistant" };
const done = { assistantMessageId: "assistant", status: "completed", finishReason: "stop", usage: null, model: "MiniMax-M3.1-Flash" };
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const streamResponse = (value: string) => new Response(value, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });

describe("chat APIs", () => {
  it("creates a session and validates the result", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(session, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await expect(createSession()).resolves.toEqual(session);
    expect(fetch.mock.calls[0][1].method).toBe("POST");
    fetch.mockResolvedValue(Response.json({ id: 42 }));
    await expect(createSession()).rejects.toThrow("unexpected chat response");
  });
  it("treats cursors as opaque and does not cache history", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ items: [], nextCursor: null })));
    vi.stubGlobal("fetch", fetch);
    await listMessages("a/b", "a+b/=");
    expect(fetch.mock.calls[0][0]).toBe("http://localhost:3001/chat/sessions/a%2Fb/messages?limit=50&cursor=a%2Bb%2F%3D");
    expect(fetch.mock.calls[0][1].cache).toBe("no-store");
    await listSessions();
    expect(fetch.mock.calls[1][0]).toContain("/chat/sessions?limit=30");
  });
  it("uses general request errors for chat HTTP failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(null, { status: 413 })));
    await expect(createSession()).rejects.toThrow("Request failed (HTTP 413)");
  });
});

describe("streaming chat", () => {
  it("posts one request and delivers events incrementally until persisted done", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; }, cancel() { cancelled = true; } });
    const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetch);
    const received: string[] = [];
    const running = streamMessage("session", "request", "Question", (frame) => received.push(frame.event), new AbortController().signal);
    stream!.enqueue(new TextEncoder().encode(event("meta", meta) + event("delta", { text: "partial" })));
    await vi.waitFor(() => expect(received).toEqual(["meta", "delta"]));
    stream!.enqueue(new TextEncoder().encode(event("done", done)));
    await running;
    expect(cancelled).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ clientMessageId: "request", content: "Question" });
  });
  it.each([
    [event("meta", meta) + event("delta", { text: "partial" }), "interrupted"],
    ['event: meta\ndata: not JSON\n\n', "unexpected chat response"],
    [event("meta", { ...meta, sessionId: "another" }), "unexpected chat response"],
    [event("meta", { ...meta, requestId: "another" }), "unexpected chat response"],
    [event("delta", { text: "before meta" }), "unexpected chat response"],
    [event("meta", meta) + event("delta", { text: 4 }), "unexpected chat response"],
    [event("meta", meta) + event("done", { ...done, assistantMessageId: "another" }), "unexpected chat response"],
    [event("meta", meta) + event("error", { code: "provider_error", message: "Provider unavailable" }), "Provider unavailable"],
  ])("rejects incomplete/malformed/error streams without retrying", async (input, message) => {
    const fetch = vi.fn().mockResolvedValue(streamResponse(input));
    vi.stubGlobal("fetch", fetch);
    await expect(streamMessage("session", "request", "question", () => undefined, new AbortController().signal)).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("preserves AbortError instead of replacing it with network failure", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Stopped", "AbortError")));
    await expect(streamMessage("session", "client", "question", () => undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
  it("rejects invalid sources and token usage", () => {
    expect(() => parseChatEvent("sources", { sources: [{ id: "S1", page: -1 }] })).toThrow();
    expect(() => parseChatEvent("done", { ...done, usage: { promptTokens: -1, completionTokens: 0, totalTokens: 0 } })).toThrow();
  });
});
