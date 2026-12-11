"use client";

import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError } from "@/lib/http-client";
import { createSession, InterruptedAnswerError, listMessages, listSessions, MAX_QUESTION_LENGTH, streamMessage, type ChatMessage, type ChatSession } from "@/lib/chat";
import UploadForm from "./upload-form";

const selectedKey = "rag-assistant.selected-session";
const button = "rounded-xl px-4 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50";
function remember(id: string | null) {
  try { if (id) localStorage.setItem(selectedKey, id); else localStorage.removeItem(selectedKey); } catch { /* Storage can be disabled. */ }
}
function savedSelection(): string | null {
  try { return localStorage.getItem(selectedKey); } catch { return null; }
}
function errorText(cause: unknown) { return cause instanceof Error ? cause.message : "Something went wrong. Please try again."; }
function mergeSessions(current: ChatSession[], next: ChatSession[]) {
  return [...new Map([...current, ...next].map((session) => [session.id, session])).values()];
}
function mergeMessages(current: ChatMessage[], next: ChatMessage[]) {
  return [...new Map([...current, ...next].map((message) => [message.id, message])).values()].sort((a, b) => a.position - b.position);
}

function MessageText({ message }: { message: ChatMessage }) {
  const parts = message.content.split(/(\[[A-Za-z0-9_-]+\])/g);
  return <>{parts.map((part, index) => {
    const source = message.sources.find((item) => part === `[${item.id}]`);
    return source ? <a key={index} href={`#source-${message.id}-${source.id}`} className="font-medium text-blue-700 underline decoration-blue-300 underline-offset-4 dark:text-blue-300" aria-label={`Source ${source.id}: ${source.filename}, page ${source.page}`}>{part}</a> : <Fragment key={index}>{part}</Fragment>;
  })}</>;
}

export default function ChatWorkspace() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [sessionsCursor, setSessionsCursor] = useState<string | null>(null);
  const [session, setSession] = useState<ChatSession | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesCursor, setMessagesCursor] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
  const version = useRef(0);
  const locked = useRef(false);
  const mounted = useRef(false);
  const bottom = useRef<HTMLDivElement>(null);
  const scrollToBottom = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    const initialVersion = version.current;
    async function initialize() {
      try {
        const page = await listSessions(null, controller.signal);
        if (controller.signal.aborted) return;
        setSessions(page.items);
        setSessionsCursor(page.nextCursor);
        const id = savedSelection();
        if (id && version.current === initialVersion) {
          const history = await listMessages(id, null, controller.signal);
          if (controller.signal.aborted || version.current !== initialVersion) return;
          setSession(page.items.find((item) => item.id === id) ?? { id, title: "Saved conversation", createdAt: "", updatedAt: "" });
          setMessages(history.items);
          setMessagesCursor(history.nextCursor);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 404) remember(null);
        else setError(errorText(cause));
      } finally {
        if (!controller.signal.aborted) setLoadingSessions(false);
      }
    }
    void initialize();
    return () => { mounted.current = false; controller.abort(); current.current?.abort(); };
  }, []);

  useEffect(() => {
    if (scrollToBottom.current) bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages]);

  const selectedId = session?.id;
  const detachedStreaming = !busy && !loadingMessages && messages.some((message) => message.status === "streaming");
  useEffect(() => {
    if (!selectedId || !detachedStreaming) return;
    const controller = new AbortController();
    const token = version.current;
    let timer: ReturnType<typeof setTimeout>;
    const active = () => mounted.current && !controller.signal.aborted && version.current === token && !locked.current;
    async function pollHistory() {
      try {
        const page = await listMessages(selectedId!, null, controller.signal);
        if (!active()) return;
        // Merge the newest snapshot while retaining already loaded older pages.
        setMessages((previous) => mergeMessages(previous, page.items));
        if (!page.items.some((message) => message.status === "streaming")) return;
      } catch (cause) {
        if (!active()) return;
        setError(errorText(cause));
      }
      if (active()) timer = setTimeout(() => void pollHistory(), 1000);
    }
    timer = setTimeout(() => void pollHistory(), 1000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [selectedId, detachedStreaming]);

  function beginOperation() {
    if (locked.current) setMessages((previous) => previous.map((message) => message.role === "assistant" && message.status === "streaming" ? { ...message, status: "interrupted" } : message));
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const token = ++version.current;
    locked.current = false;
    setBusy(false);
    setLoadingEarlier(false);
    setError("");
    setNotice("");
    return { controller, token, active: () => mounted.current && version.current === token };
  }

  async function selectSession(selected: ChatSession) {
    const operation = beginOperation();
    setSession(selected);
    remember(selected.id);
    setContent("");
    setMessages([]);
    setMessagesCursor(null);
    setLoadingMessages(true);
    scrollToBottom.current = true;
    try {
      const page = await listMessages(selected.id, null, operation.controller.signal);
      if (operation.active()) { setMessages(page.items); setMessagesCursor(page.nextCursor); }
    } catch (cause) {
      if (operation.active() && !operation.controller.signal.aborted) setError(errorText(cause));
    } finally {
      if (operation.active()) setLoadingMessages(false);
    }
  }

  async function newSession() {
    const operation = beginOperation();
    setLoadingMessages(false);
    setBusy(true);
    locked.current = true;
    try {
      const created = await createSession(operation.controller.signal);
      if (!operation.active()) return;
      setSessions((previous) => [created, ...previous.filter((item) => item.id !== created.id)]);
      setSession(created);
      remember(created.id);
      setMessages([]);
      setMessagesCursor(null);
      setContent("");
    } catch (cause) {
      if (operation.active() && !operation.controller.signal.aborted) setError(errorText(cause));
    } finally {
      if (operation.active()) { locked.current = false; setBusy(false); }
    }
  }

  async function loadEarlier() {
    if (!session || !messagesCursor || busy || loadingEarlier) return;
    const selectedId = session.id;
    const token = version.current;
    setLoadingEarlier(true);
    setError("");
    scrollToBottom.current = false;
    try {
      const page = await listMessages(selectedId, messagesCursor);
      if (mounted.current && version.current === token) {
        setMessages((previous) => mergeMessages(page.items, previous));
        setMessagesCursor(page.nextCursor);
      }
    } catch (cause) { if (mounted.current && version.current === token) setError(errorText(cause)); }
    finally { if (mounted.current && version.current === token) setLoadingEarlier(false); }
  }

  async function loadMoreSessions() {
    if (!sessionsCursor || loadingSessions) return;
    setLoadingSessions(true);
    try {
      const page = await listSessions(sessionsCursor);
      if (!mounted.current) return;
      setSessions((previous) => mergeSessions(previous, page.items));
      setSessionsCursor(page.nextCursor);
    } catch (cause) { if (mounted.current) setError(errorText(cause)); }
    finally { if (mounted.current) setLoadingSessions(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = content.trim();
    if (!question || question.length > MAX_QUESTION_LENGTH || locked.current || loadingMessages || loadingSessions) return;
    const operation = beginOperation();
    locked.current = true;
    setBusy(true);
    scrollToBottom.current = true;
    let selected = session;
    const clientMessageId = crypto.randomUUID();
    const userId = `pending-user-${clientMessageId}`;
    const assistantId = `pending-assistant-${clientMessageId}`;
    let settled = false;
    try {
      if (!selected) {
        selected = await createSession(operation.controller.signal);
        if (!operation.active()) return;
        setSession(selected);
        remember(selected.id);
        const created = selected;
        setSessions((previous) => [created, ...previous.filter((item) => item.id !== created.id)]);
      }
      const sessionId = selected.id;
      const position = messages.length ? Math.max(...messages.map((message) => message.position)) + 1 : 0;
      const common = { sessionId, createdAt: new Date().toISOString(), requestId: clientMessageId, sources: [] };
      setMessages((previous) => [...previous,
        { ...common, id: userId, role: "user", content: question, status: "completed", position },
        { ...common, id: assistantId, role: "assistant", content: "", status: "streaming", position: position + 1 },
      ]);
      setContent("");
      await streamMessage(sessionId, clientMessageId, question, (frame) => {
        if (!operation.active()) return;
        const isAssistant = (message: ChatMessage) => message.requestId === clientMessageId && message.role === "assistant";
        if (frame.event === "meta") {
          const data = frame.data;
          setMessages((previous) => previous.map((message) => message.requestId !== clientMessageId ? message : { ...message, id: message.role === "user" ? data.userMessageId : data.assistantMessageId }));
        } else if (frame.event === "sources") {
          setMessages((previous) => previous.map((message) => isAssistant(message) ? { ...message, sources: frame.data.sources } : message));
        } else if (frame.event === "delta") {
          setMessages((previous) => previous.map((message) => isAssistant(message) ? { ...message, content: message.content + frame.data.text } : message));
        } else if (frame.event === "done") {
          settled = true;
          setMessages((previous) => previous.map((message) => isAssistant(message) ? { ...message, status: "completed", model: frame.data.model, finishReason: frame.data.finishReason, usage: frame.data.usage } : message));
        } else if (frame.event === "error") {
          setMessages((previous) => previous.map((message) => isAssistant(message) ? { ...message, status: "failed", errorCode: frame.data.code } : message));
        }
      }, operation.controller.signal);
    } catch (cause) {
      if (!operation.active()) return;
      const stopped = operation.controller.signal.aborted;
      const interrupted = stopped || cause instanceof InterruptedAnswerError;
      setMessages((previous) => previous.map((message) => message.requestId === clientMessageId && message.role === "assistant" ? { ...message, status: interrupted ? "interrupted" : "failed" } : message));
      if (stopped) setNotice("Answer stopped. Any partial answer is retained in history.");
      else setError(errorText(cause));
      if (cause instanceof ApiError && cause.status === 409 && selected) {
        const page = await listMessages(selected.id).catch(() => null);
        if (operation.active() && page) { setMessages(page.items); setMessagesCursor(page.nextCursor); }
      }
    } finally {
      if (operation.active()) {
        locked.current = false;
        setBusy(false);
        if (selected) {
          // Once done is received, Node has committed the canonical message positions.
          if (settled) {
            const page = await listMessages(selected.id).catch(() => null);
            if (operation.active() && page) { setMessages(page.items); setMessagesCursor(page.nextCursor); }
          }
          const page = await listSessions().catch(() => null);
          if (operation.active() && page) {
            setSessions((previous) => mergeSessions(previous, page.items).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
            const updated = page.items.find((item) => item.id === selected?.id);
            if (updated) setSession(updated);
          }
        }
      }
    }
  }

  const valid = content.trim().length > 0 && content.length <= MAX_QUESTION_LENGTH;
  return (
    <main className="flex min-h-screen flex-1 flex-col bg-zinc-50 font-sans text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="border-b border-zinc-200 bg-white px-5 py-5 dark:border-zinc-800 dark:bg-zinc-950 sm:px-8">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4">
          <div><p className="text-xs font-semibold uppercase tracking-widest text-blue-600 dark:text-blue-400">RAG Assistant</p><h1 className="mt-1 text-xl font-semibold tracking-tight">Ask your documents</h1></div>
          <p className="hidden text-sm text-zinc-500 sm:block">Answers grounded in your PDF knowledge base</p>
        </div>
      </header>
      <div className="mx-auto grid w-full max-w-7xl flex-1 grid-cols-1 gap-5 p-4 sm:p-6 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="space-y-4" aria-label="Conversations and documents">
          <button type="button" onClick={() => void newSession()} disabled={loadingSessions} className={`${button} w-full bg-blue-600 text-white hover:bg-blue-700`}>+ New session</button>
          <details open className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <summary className="cursor-pointer text-sm font-semibold">Saved conversations</summary>
            <nav aria-label="Saved conversations" className="mt-3 max-h-52 space-y-1 overflow-y-auto lg:max-h-[40vh]">
              {sessions.map((item) => <button key={item.id} type="button" onClick={() => void selectSession(item)} aria-current={session?.id === item.id ? "page" : undefined} className={`block w-full rounded-xl px-3 py-3 text-left text-sm transition-colors ${session?.id === item.id ? "bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200" : "hover:bg-zinc-100 dark:hover:bg-zinc-800"}`}><span className="block truncate">{item.title || "New conversation"}</span><span className="mt-1 block text-xs text-zinc-500">{new Date(item.updatedAt).toLocaleDateString()}</span></button>)}
              {!sessions.length && <p className="py-2 text-sm text-zinc-500">{loadingSessions ? "Loading conversations…" : "Your conversations will appear here."}</p>}
            </nav>
            {sessionsCursor && <button type="button" onClick={() => void loadMoreSessions()} disabled={loadingSessions} className={`${button} mt-2 w-full text-blue-600`}>{loadingSessions ? "Loading…" : "Load more sessions"}</button>}
          </details>
          <details className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <summary className="cursor-pointer text-sm font-semibold">Upload a PDF</summary>
            <p className="mt-3 text-xs leading-5 text-zinc-500">All indexed PDFs are available to every conversation. Processing continues after upload.</p>
            <UploadForm />
          </details>
          <p className="px-1 text-xs leading-5 text-zinc-500">Shared local workspace · Conversations and PDFs are visible to everyone using this app.</p>
        </aside>
        <section aria-label="Chat" className="flex min-h-[65vh] min-w-0 flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900 lg:h-[calc(100vh-144px)]">
          <div className="border-b border-zinc-100 px-5 py-4 dark:border-zinc-800"><h2 className="truncate text-sm font-semibold">{session?.title || "New conversation"}</h2><p className="mt-1 text-xs text-zinc-500">Searches all indexed PDFs and cites filename and page.</p></div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6" onScroll={(event) => { const target = event.currentTarget; scrollToBottom.current = target.scrollHeight - target.scrollTop - target.clientHeight < 100; }}>
            {messagesCursor && <div className="mb-6 text-center"><button type="button" onClick={() => void loadEarlier()} disabled={busy || loadingEarlier} className={`${button} border border-zinc-200 dark:border-zinc-700`}>{loadingEarlier ? "Loading…" : "Load earlier messages"}</button></div>}
            {loadingMessages ? <p role="status" className="py-10 text-center text-sm text-zinc-500">Loading conversation…</p> : !messages.length ? <div className="mx-auto max-w-md py-16 text-center"><div className="mx-auto mb-5 grid h-12 w-12 place-items-center rounded-2xl bg-blue-50 text-xl text-blue-600 dark:bg-blue-950">✦</div><h3 className="text-xl font-semibold">What would you like to know?</h3><p className="mt-3 text-sm leading-6 text-zinc-500">Ask a question about your uploaded PDFs. If the documents do not contain the answer, the assistant will say so.</p></div> : <div className="space-y-6">{messages.map((message) => <article key={message.id} aria-label={message.role === "user" ? "Your message" : "Assistant answer"} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}><div className={`min-w-0 max-w-[94%] rounded-2xl px-4 py-3 sm:max-w-[88%] ${message.role === "user" ? "bg-blue-600 text-white" : "bg-zinc-50 dark:bg-zinc-800"}`}>
              <p className={`mb-2 text-xs font-semibold ${message.role === "user" ? "text-blue-100" : "text-zinc-500 dark:text-zinc-400"}`}>{message.role === "user" ? "You" : "Assistant"}</p>
              <div className="whitespace-pre-wrap break-words text-sm leading-7"><MessageText message={message} />{!message.content && message.status === "streaming" && <span className="text-zinc-500">Searching documents and preparing an answer…</span>}{!message.content && message.status !== "streaming" && message.role === "assistant" && <span className="text-zinc-500">No answer text was received.</span>}</div>
              {message.role === "assistant" && message.status === "streaming" && <p role="status" className="mt-3 text-xs text-blue-600 dark:text-blue-300">Answer in progress…</p>}
              {message.role === "assistant" && (message.status === "interrupted" || message.status === "failed") && <p className="mt-3 text-xs font-medium text-amber-700 dark:text-amber-300">{message.status === "interrupted" ? "Interrupted · Partial answer" : "Failed · Answer may be incomplete"}</p>}
              {message.sources.length > 0 && <details className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-700"><summary className="cursor-pointer text-xs font-semibold">Sources ({message.sources.length})</summary><div className="mt-3 space-y-3">{message.sources.map((source) => <div key={source.id} id={`source-${message.id}-${source.id}`} className="scroll-mt-4 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-700 dark:bg-zinc-900"><p className="break-words text-xs font-semibold">[{source.id}] {source.filename} · Page {source.page}</p><p className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-zinc-500 dark:text-zinc-400">{source.excerpt}</p></div>)}</div></details>}
            </div></article>)}</div>}
            <div ref={bottom} />
          </div>
          <form onSubmit={submit} className="border-t border-zinc-100 p-4 dark:border-zinc-800 sm:p-5" aria-busy={busy}>
            <p role="alert" className="mb-3 empty:hidden break-words text-sm text-red-700 dark:text-red-300">{error}</p>
            <p role="status" className="mb-3 empty:hidden text-sm text-zinc-500">{notice}</p>
            <label htmlFor="chat-question" className="sr-only">Ask a question about your PDFs</label>
            <textarea id="chat-question" value={content} onChange={(event) => setContent(event.target.value)} disabled={busy || loadingMessages || loadingSessions} rows={3} maxLength={MAX_QUESTION_LENGTH} placeholder="Ask about your documents…" aria-describedby="chat-help" className="block w-full resize-y rounded-xl border border-zinc-300 bg-white px-4 py-3 text-sm leading-6 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-950 dark:focus:ring-blue-950" />
            <div className="mt-3 flex items-center justify-between gap-3"><p id="chat-help" className="text-xs leading-5 text-zinc-500">Answers can be mistaken. Check the cited PDF passages.</p>{busy ? <button type="button" onClick={() => current.current?.abort()} className={`${button} shrink-0 border border-zinc-300 dark:border-zinc-600`}>Stop</button> : <button type="submit" disabled={!valid || loadingMessages || loadingSessions} className={`${button} shrink-0 bg-blue-600 text-white hover:bg-blue-700`}>Send</button>}</div>
          </form>
        </section>
      </div>
    </main>
  );
}
