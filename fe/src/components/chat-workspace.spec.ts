// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "../lib/chat";
import ChatWorkspace from "./chat-workspace";

const api = vi.hoisted(() => ({ createSession: vi.fn(), listSessions: vi.fn(), listMessages: vi.fn(), streamMessage: vi.fn() }));
vi.mock("@/lib/chat", async (original) => ({ ...await original<typeof import("../lib/chat")>(), ...api }));
const session = { id: "session-1", title: "Saved question", createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z" };
const source = { id: "S1", documentId: "document", filename: "Policy.pdf", page: 2, chunkIndex: 0, excerpt: "Evidence from the PDF." };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  vi.resetAllMocks();
  api.listSessions.mockResolvedValue({ items: [session], nextCursor: null });
  api.listMessages.mockResolvedValue({ items: [], nextCursor: null });
  api.createSession.mockResolvedValue({ ...session, id: "new-session", title: "New conversation" });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});
async function render() { await act(async () => root.render(createElement(ChatWorkspace))); }
function findButton(text: string): HTMLButtonElement {
  const result = [...container.querySelectorAll("button")].find((element) => element.textContent?.includes(text));
  if (!result) throw new Error(`Button not found: ${text}`);
  return result;
}
async function click(text: string) { await act(async () => findButton(text).click()); }
async function question(text: string) {
  await act(async () => {
    const textarea = container.querySelector("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("chat workspace", () => {
  it("keeps PDF upload controls out of chat", async () => {
    await render();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(container.textContent).not.toContain("Upload a PDF");
  });

  it("restores selected history and displays partial status without sources or citations", async () => {
    localStorage.setItem("rag-assistant.selected-session", session.id);
    api.listMessages.mockResolvedValue({ items: [{ id: "answer", sessionId: session.id, role: "assistant", content: "Result [S1] and unknown [S99] <img src=x>", status: "interrupted", sources: [source], createdAt: session.createdAt, position: 1, requestId: "request" }], nextCursor: null });
    await render();
    expect(api.listMessages).toHaveBeenCalledWith(session.id, null, expect.any(AbortSignal));
    expect(container.textContent).toContain("Interrupted · Partial answer");
    expect(container.querySelectorAll('a[href^="#source-"]')).toHaveLength(0);
    expect(container.textContent).not.toContain("Policy.pdf");
    expect(container.textContent).not.toContain("[S1]");
    expect(container.textContent).not.toContain("[S99]");
    expect(container.textContent).not.toContain("Sources");
    expect(container.querySelector("img")).toBeNull();
  });
  it("keeps user Markdown and citations as literal text", async () => {
    localStorage.setItem("rag-assistant.selected-session", session.id);
    api.listMessages.mockResolvedValue({ items: [{ id: "question", sessionId: session.id, role: "user", content: "**Question** [S1] <img src=x>", status: "completed", sources: [], createdAt: session.createdAt, position: 0, requestId: "request" }], nextCursor: null });
    await render();
    expect(container.textContent).toContain("**Question** [S1] <img src=x>");
    expect(container.querySelector("strong, img")).toBeNull();
  });
  it("creates and remembers a new session", async () => {
    await render();
    await click("New session");
    expect(api.createSession).toHaveBeenCalledOnce();
    expect(localStorage.getItem("rag-assistant.selected-session")).toBe("new-session");
    expect(container.querySelector("h2")?.textContent).toBe("New conversation");
  });
  it("polls a detached stream to its saved terminal status while retaining older messages", async () => {
    vi.useFakeTimers();
    localStorage.setItem("rag-assistant.selected-session", session.id);
    const pending = { id: "answer", sessionId: session.id, role: "assistant", content: "Partial", status: "streaming", sources: [], createdAt: session.createdAt, position: 4, requestId: "request" };
    const earlier = { ...pending, id: "earlier", content: "An earlier answer", status: "completed", position: 2 };
    api.listMessages
      .mockResolvedValueOnce({ items: [pending], nextCursor: "older" })
      .mockResolvedValueOnce({ items: [earlier], nextCursor: null })
      .mockResolvedValueOnce({ items: [{ ...pending, content: "Recovered partial", status: "interrupted" }], nextCursor: null });
    await render();
    await click("Load earlier messages");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(container.textContent).toContain("An earlier answer");
    expect(container.textContent).toContain("Recovered partial");
    expect(container.textContent).toContain("Interrupted · Partial answer");
    expect(container.textContent).not.toContain("Answer in progress…");
    const calls = api.listMessages.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(api.listMessages).toHaveBeenCalledTimes(calls);
  });
  it("aborts detached polling and ignores a late snapshot after switching sessions", async () => {
    vi.useFakeTimers();
    localStorage.setItem("rag-assistant.selected-session", session.id);
    const other = { ...session, id: "other", title: "Another conversation" };
    const pending = { id: "answer", sessionId: session.id, role: "assistant", content: "Pending", status: "streaming", sources: [], createdAt: session.createdAt, position: 1, requestId: "request" };
    api.listSessions.mockResolvedValue({ items: [session, other], nextCursor: null });
    let resolveSnapshot: (page: unknown) => void = () => undefined;
    api.listMessages
      .mockResolvedValueOnce({ items: [pending], nextCursor: null })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSnapshot = resolve; }))
      .mockResolvedValueOnce({ items: [], nextCursor: null });
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const pollingSignal = api.listMessages.mock.calls[1][2] as AbortSignal;
    await click("Another conversation");
    await act(async () => resolveSnapshot({ items: [{ ...pending, content: "Stale snapshot", status: "completed" }], nextCursor: null }));
    expect(pollingSignal.aborted).toBe(true);
    expect(container.querySelector("h2")?.textContent).toBe("Another conversation");
    expect(container.textContent).not.toContain("Stale snapshot");
  });
  it("renders partial text before completion and Stop aborts without sending again", async () => {
    let emit: (event: ChatEvent) => void = () => undefined;
    let signal: AbortSignal | undefined;
    api.streamMessage.mockImplementation((_id: string, _clientId: string, _content: string, callback: (event: ChatEvent) => void, streamSignal: AbortSignal) => {
      emit = callback;
      signal = streamSignal;
      return new Promise<void>((_resolve, reject) => streamSignal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true }));
    });
    await render();
    await click("Saved question");
    await question("What is the policy?");
    expect(findButton("Send").disabled).toBe(false);
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => {
      emit({ event: "meta", data: { sessionId: session.id, requestId: "request", userMessageId: "question", assistantMessageId: "answer" } });
      emit({ event: "delta", data: { text: "Partial answer" } });
    });
    expect(container.textContent).toContain("Partial answer");
    expect(container.querySelector("textarea")!.disabled).toBe(true);
    await click("Stop");
    expect(signal?.aborted).toBe(true);
    expect(container.textContent).toContain("Interrupted · Partial answer");
    expect(container.textContent).toContain("Partial answer");
    expect(api.streamMessage).toHaveBeenCalledOnce();
  });
  it("switching sessions aborts streaming and discards late events", async () => {
    let emit: (event: ChatEvent) => void = () => undefined;
    let signal: AbortSignal | undefined;
    api.streamMessage.mockImplementation((_id: string, _clientId: string, _content: string, callback: (event: ChatEvent) => void, streamSignal: AbortSignal) => {
      emit = callback;
      signal = streamSignal;
      return new Promise<void>(() => undefined);
    });
    await render();
    await question("First question");
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await click("Saved question");
    await act(async () => emit({ event: "delta", data: { text: "Stale output" } }));
    expect(signal?.aborted).toBe(true);
    expect(container.textContent).not.toContain("Stale output");
    expect(container.querySelector("h2")!.textContent).toBe("Saved question");
  });
});
