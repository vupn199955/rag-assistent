import { apiFetch, httpRequest, responseError } from "./http-client";
import { readServerEvents } from "./sse";

export const MAX_QUESTION_LENGTH = 10_000;
export interface ChatSession { id: string; title: string; createdAt: string; updatedAt: string }
export interface Source { id: string; documentId: string; filename: string; page: number; chunkIndex: number; excerpt: string }
export interface TokenUsage { promptTokens: number; completionTokens: number; totalTokens: number }
export type MessageStatus = "streaming" | "completed" | "failed" | "interrupted";
export interface ChatMessage {
  id: string; sessionId: string; role: "user" | "assistant"; content: string; status: MessageStatus;
  sources: Source[]; createdAt: string; position: number; requestId: string;
  model?: string | null; finishReason?: string | null; usage?: TokenUsage | null; errorCode?: string | null;
}
export interface Page<T> { items: T[]; nextCursor: string | null }
export class InterruptedAnswerError extends Error {
  constructor() {
    super("The answer was interrupted before completion. Your saved history may contain a partial answer.");
    this.name = "InterruptedAnswerError";
  }
}
export type ChatEvent =
  | { event: "meta"; data: { sessionId: string; requestId: string; userMessageId: string; assistantMessageId: string } }
  | { event: "sources"; data: { sources: Source[] } }
  | { event: "delta"; data: { text: string } }
  | { event: "done"; data: { assistantMessageId: string; status: "completed"; finishReason: string; usage: TokenUsage | null; model: string } }
  | { event: "error"; data: { code: string; message: string } };

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: Record<string, unknown>, keys: string[]) => keys.every((key) => typeof value[key] === "string");
const invalid = () => new Error("The server returned an unexpected chat response.");
export function isSource(value: unknown): value is Source {
  return record(value) && strings(value, ["id", "documentId", "filename", "excerpt"]) &&
    Number.isInteger(value.page) && (value.page as number) > 0 && Number.isInteger(value.chunkIndex) && (value.chunkIndex as number) >= 0;
}
function isUsage(value: unknown): value is TokenUsage | null {
  return value === null || (record(value) && ["promptTokens", "completionTokens", "totalTokens"].every((key) => typeof value[key] === "number" && Number.isFinite(value[key]) && (value[key] as number) >= 0));
}
function isSession(value: unknown): value is ChatSession {
  return record(value) && strings(value, ["id", "title", "createdAt", "updatedAt"]);
}
function isMessage(value: unknown): value is ChatMessage {
  return record(value) && strings(value, ["id", "sessionId", "content", "createdAt", "requestId"]) &&
    ["user", "assistant"].includes(value.role as string) && ["streaming", "completed", "failed", "interrupted"].includes(value.status as string) &&
    Number.isInteger(value.position) && Array.isArray(value.sources) && value.sources.every(isSource);
}
function parsePage<T>(value: unknown, check: (item: unknown) => item is T): Page<T> {
  if (!record(value) || !Array.isArray(value.items) || !value.items.every(check) || !(value.nextCursor === null || typeof value.nextCursor === "string")) throw invalid();
  return { items: value.items, nextCursor: value.nextCursor };
}
export async function createSession(signal?: AbortSignal): Promise<ChatSession> {
  const value = await httpRequest("/chat/sessions", { method: "POST", signal });
  if (!isSession(value)) throw invalid();
  return value;
}
export async function listSessions(cursor?: string | null, signal?: AbortSignal): Promise<Page<ChatSession>> {
  const query = new URLSearchParams({ limit: "30" });
  if (cursor) query.set("cursor", cursor);
  return parsePage(await httpRequest(`/chat/sessions?${query}`, { signal, cache: "no-store" }), isSession);
}
export async function listMessages(sessionId: string, cursor?: string | null, signal?: AbortSignal): Promise<Page<ChatMessage>> {
  const query = new URLSearchParams({ limit: "50" });
  if (cursor) query.set("cursor", cursor);
  return parsePage(await httpRequest(`/chat/sessions/${encodeURIComponent(sessionId)}/messages?${query}`, { signal, cache: "no-store" }), isMessage);
}

export function parseChatEvent(event: string, value: unknown): ChatEvent {
  if (!record(value)) throw invalid();
  if (event === "meta" && strings(value, ["sessionId", "requestId", "userMessageId", "assistantMessageId"])) return { event, data: { sessionId: value.sessionId as string, requestId: value.requestId as string, userMessageId: value.userMessageId as string, assistantMessageId: value.assistantMessageId as string } };
  if (event === "sources" && Array.isArray(value.sources) && value.sources.every(isSource)) return { event, data: { sources: value.sources } };
  if (event === "delta" && typeof value.text === "string") return { event, data: { text: value.text } };
  if (event === "done" && strings(value, ["assistantMessageId", "finishReason", "model"]) && value.status === "completed" && isUsage(value.usage)) return { event, data: { assistantMessageId: value.assistantMessageId as string, status: "completed", finishReason: value.finishReason as string, usage: value.usage, model: value.model as string } };
  if (event === "error" && strings(value, ["code", "message"])) return { event, data: { code: value.code as string, message: value.message as string } };
  throw invalid();
}

export async function streamMessage(sessionId: string, clientMessageId: string, content: string, onEvent: (event: ChatEvent) => void, signal: AbortSignal): Promise<void> {
  const response = await apiFetch(`/chat/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST", signal, headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ clientMessageId, content }),
  });
  if (!response.ok) throw await responseError(response);
  if (!response.body || !response.headers.get("Content-Type")?.toLowerCase().startsWith("text/event-stream")) {
    await response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  let started = false;
  let assistantMessageId: string | null = null;
  try {
    for await (const frame of readServerEvents(response.body, signal)) {
      let value: unknown;
      try { value = JSON.parse(frame.data); } catch { throw invalid(); }
      const event = parseChatEvent(frame.event, value);
      if (event.event === "meta") {
        if (started || event.data.sessionId !== sessionId || event.data.requestId !== clientMessageId) throw invalid();
        started = true;
        assistantMessageId = event.data.assistantMessageId;
      } else if (!started && event.event !== "error") throw invalid();
      if (event.event === "done" && event.data.assistantMessageId !== assistantMessageId) throw invalid();
      onEvent(event);
      if (event.event === "error") throw new Error(event.data.message);
      if (event.event === "done") return;
    }
  } catch (cause) {
    if (!signal.aborted && started && cause instanceof TypeError) throw new InterruptedAnswerError();
    throw cause;
  }
  throw new InterruptedAnswerError();
}
