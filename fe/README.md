# RAG Assistant frontend

A Next.js workspace for chatting with indexed PDFs. Administrators sign in
with Google to view and upload PDFs. Tailwind CSS uses its Turbopack loader.

## Local development

Run `npm ci`, then `npm run dev` and open http://localhost:3000.
Start NestJS and its dependencies using the [root instructions](../README.md).

Set the API URLs in `fe/.env.local` when developing outside Compose. Both
default to `http://localhost:3001`.

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:3001
API_BASE_URL=http://localhost:3001
```

`NEXT_PUBLIC_API_BASE_URL` is the browser-accessible NestJS URL for Google
sign-in, document requests, uploads, and chat. Next.js embeds it at build time.
`API_BASE_URL` is server-only and is used by Next.js to verify the admin session
with NestJS. Restart the development server after changing either value.

For Compose, set `NEXT_PUBLIC_API_BASE_URL` in the root `.env` and recreate
`fe`. Compose defaults the server URL to `http://be-node:3001` and accepts a
`COMPOSE_API_BASE_URL` override. Use the same public hostname and scheme for
the portal, API, and Google callback so requests share NestJS's host-only
session cookie. The local URLs use `localhost` with ports 3000 and 3001.
Include the frontend origin in `CORS_ORIGINS` on NestJS (comma-separated
origins, without trailing slashes).

## Admin portal

Open [the admin portal](http://localhost:3000/admin) and sign in with an
allowlisted Google account. See the [Node admin setup](../be-node/README.md#pdf-uploads)
for Google callback and allowlist configuration.

Upload one PDF at a time, up to 100 MB. The browser sends multipart field
`file` directly to NestJS with the admin session cookie and CSRF token.
After NestJS confirms receipt, the portal refreshes the list to show the
original filename and stored upload date in UTC. If the refresh fails, use
**Retry document list**. The PDF becomes searchable after the worker indexes it.

## Chat behavior

The homepage lists saved conversations and their history. **New session** creates
a conversation; sending from the initial empty screen creates one automatically.
The selected session ID is remembered in browser storage, while all conversation
content is loaded from Node. Chat history and answers from indexed PDFs are shared across the local
workspace. The document list and upload endpoint require an admin session.

The frontend calls Node's `/chat/sessions` endpoints directly. Messages use a
streaming `POST` with SSE events (`meta`, `sources`, `delta`, `done`, `error`), not
an automatically reconnecting `EventSource`. Text appears as it arrives; `done`
means Node committed the answer to history. Stopping, switching conversations,
starting a new session, or leaving the page aborts the stream. Incomplete answers
remain visibly marked. A resumed history containing an in-progress answer is
polled every second until Node saves its terminal status, without restarting the
generation. Polling is cancelled on session changes and local sends. Requests are
not automatically resent, including on a
409 conflict; conflicts reload the canonical history.

All indexed PDFs are searched. Source cards show filename, page and an excerpt;
only citation identifiers matching returned sources become links. Answer and
source text are escaped rather than rendered as HTML. The frontend has no
MiniMax credentials. PDF indexing happens
asynchronously, so a newly uploaded PDF may not be searchable immediately.

History pagination loads earlier messages above the current conversation; session
pagination loads additional conversations. Questions are limited to 10,000
characters. The input is locked while a message is running, with a **Stop** button
to retain the partial answer.

## Checks

```sh
npm run lint
npm test
npm run build
```
