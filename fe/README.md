# RAG Assistant frontend

A Next.js workspace for chatting with indexed PDFs and uploading one PDF at a
time. Tailwind CSS is configured with its Turbopack loader.

## Local development

Run `npm ci`, then `npm run dev` and open http://localhost:3000.
Start NestJS and its dependencies using the [root instructions](../README.md).

The browser sends `POST /upload` directly to NestJS using multipart field `file`.
The default API base URL is `http://localhost:3001`. To override it, create
`fe/.env.local`:

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:3001
```

Restart the dev server after changing this value. Next.js embeds public variables
at build time, so production builds must receive the correct URL before building.
Use a browser-accessible URL, rather than the Docker service name.

For Compose, set `NEXT_PUBLIC_API_BASE_URL` in the root `.env` and recreate `fe`.
Set `CORS_ORIGINS` on NestJS (comma-separated origins, without trailing slashes)
to allow the frontend. Defaults are `http://localhost:3000` and
`http://127.0.0.1:3000`; Compose passes the root `.env` setting to NestJS.

## Upload behavior

Select a nonempty PDF up to **100 MB (100,000,000 bytes)**, then click Upload.
The frontend checks the filename, MIME type (when available), size, and `%PDF-`
header; NestJS validates the upload again. An empty browser MIME type is normalized
to `application/pdf` after validation. Upload success confirms storage, not the
completion of background document processing. Failed uploads retain the selection
for manual retry; requests are never retried automatically.

## Chat behavior

The homepage lists saved conversations and their history. **New session** creates
a conversation; sending from the initial empty screen creates one automatically.
The selected session ID is remembered in browser storage, while all conversation
content is loaded from Node. This is a shared local workspace without sign-in:
sessions and PDFs are visible to everyone using the app.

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
MiniMax credentials. Uploads remain available in the sidebar; indexing happens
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
