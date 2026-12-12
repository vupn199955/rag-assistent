# RAG Assistant development

The Compose development stack runs Next.js, the NestJS API, FastAPI, the Python
worker, PostgreSQL with pgvector, RabbitMQ, and Redis.

1. Copy `.env.example` to `.env` if needed. Set the PostgreSQL and RabbitMQ
   credentials, and update both the host URLs and the `COMPOSE_` URLs to use
   the same credentials. URL-encode reserved characters in URL credentials.
   Existing database and RabbitMQ volumes retain their original credentials.
   Set `LLAMA_CLOUD_API_KEY` to enable hosted PDF parsing in the worker.
   Set `LLM_MODEL` (for example `openai/gpt-4o-mini` or
   `anthropic/claude-sonnet-4-5`) and `LLM_API_KEY` to enable chat through LiteLLM.
   See the [Python chat configuration](be-python/README.md#stateless-streaming-pdf-chat).
2. Start Ollama on the host and run `ollama pull nomic-embed-text:v1.5`.
   The worker connects to `host.docker.internal:11434` by default. Set
   `COMPOSE_OLLAMA_BASE_URL` if necessary, and ensure Ollama listens on an
   address reachable from Docker (especially on Linux).
3. From the repository root, run:

   ```sh
   docker compose up --build
   ```

The frontend is at http://localhost:3000, NestJS at http://localhost:3001,
FastAPI at http://localhost:8000 (documentation at `/docs`), and RabbitMQ
management at http://localhost:15672. The stack creates the embedding database
if needed and applies the checked-in Prisma and Alembic migrations before
starting the services that use them. Failures appear in the migration service
logs; correct the configuration and run `docker compose up` again.

Edits under `fe/src`, `fe/public`, `be-node/src`, and `be-python/src` reload
the appropriate service automatically. Both backends share the repository's
`.storage` directory. Uploaded PDFs are sent to LlamaParse for processing.
Changes to dependencies, lockfiles, configuration outside the mounted source
directories, or migration files require `docker compose up --build` to rebuild
the affected images. For Prisma schema changes, recreate the NestJS container
to regenerate its client; create migrations using the workflow in the Node
README. Stop the stack with `docker compose down`; do not add `-v` if you want
to keep database and broker data.

If Fast Refresh
does not detect frontend edits on Docker Desktop, check its file-sharing setup;
Next.js also supports `watchOptions.pollIntervalMs` as a last-resort workaround,
at the cost of additional CPU and disk activity.

See [the Node README](be-node/README.md) and [the Python README](be-python/README.md)
for host-based development, migration workflows, and the upload pipeline.

## Chat

The homepage includes saved sessions, a streaming conversation, and a **New
session** button. Administrators can sign in with Google and upload PDFs at
[/admin](http://localhost:3000/admin). See the [frontend setup](fe/README.md#admin-portal)
for configuration. Answers search all indexed PDFs and cite filenames and pages.
The assistant is instructed to explain when the passages do not support an answer.
An uploaded PDF is not searchable until its ingestion succeeds.

Node owns session/message history in `rag_assistant`; Python reads the existing
`rag_embeddings` index and keeps no chat state. Node supplies completed turns on
every request. Conversations are shared in this local unauthenticated app.
Sessions can be reopened after refresh. Stop or a disconnected stream preserves
available partial text with an interrupted status; failed/interrupted turns are
excluded from later model context. Checkpoints occur at most once per second, so
a process crash can lose the last uncheckpointed text. Expired generation leases
are recovered automatically.

For host development, Node uses `PYTHON_API_BASE_URL=http://127.0.0.1:8000`.
Python needs `LLM_MODEL`, `LLM_API_KEY`, `VECTOR_DATABASE_URL`, and `OLLAMA_BASE_URL`.
Compose supplies container-facing URLs
automatically; LLM credentials are passed only to Python. The HTTP health and
metrics routes remain available when chat configuration is missing, while chat
returns a safe configuration error.
After adding credentials or changing dependencies/migrations, rebuild with
`docker compose up --build`. Existing database volumes and upload data are retained.

Each message uses a POST SSE stream through Node to Python. The stream emits
`meta`, `sources`, `delta`, then `done` or `error`; Node emits `done` only after
history is saved. Request IDs prevent accidental duplicate submissions. There
is one active generation per session, a 180-second request deadline, and no
automatic generation retry. The default budget is 8,192 completion tokens.
Reasoning effort is omitted unless configured. These limits can be adjusted with
the chat variables in
`.env.example`; reasoning text is not displayed or saved.

Bruno's `nestjs` and `fastapi` folders contain session, history, and streaming
message requests. Create a Node session first, then use the saved `chatSessionId`
variable for subsequent requests. For a terminal smoke test, use `curl -N` with
the Node message endpoint and a fresh UUID `clientMessageId` for each question.

Run a repeatable integration smoke test without external LLM calls:

```sh
(cd be-node && npm run build)
uv run --project be-python python scripts/smoke-chat.py
```

This requires the local PostgreSQL/RabbitMQ services and credentials with permission
to create databases. It creates uniquely named test databases, starts temporary
Node/Python servers and a local LLM/Ollama stub, and removes the test databases
and processes afterward. It checks real HTTP streaming, retrieval, saved history,
deduplication, cancellation while the provider is silent, partial failures, and
metrics. It leaves application data intact and does not validate provider account
access or model answer quality.

## Monitoring

Prometheus and Grafana start with `docker compose up --build` alongside the apps.
Set `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` in `.env` before Grafana's
first start (local defaults: `admin` / `admin`). Grafana persists its initial
credentials; changing these variables later does not reset an existing account.

- Prometheus: http://localhost:9090; target status at `/targets`.
- Grafana: http://localhost:3002; open the **RAG Assistant** dashboard folder.
- App metrics: http://localhost:3000/metrics, http://localhost:3001/metrics,
  and http://localhost:8000/metrics.

Prometheus scrapes every 15 seconds and retains 7 days of metrics in a Docker
volume. Grafana's data source and four dashboards (Overview, Ingestion and
queues, Data services, Chat Assistant) are provisioned from `monitoring/`. Dashboard edits belong
in the checked-in JSON files; file provisioning replaces UI edits. Historical
metrics and Grafana settings survive container restarts and `docker compose down`
without `-v`. Restart Prometheus after editing `monitoring/prometheus.yml`.

The frontend reports Node server process metrics; backend HTTP metrics include
request counts, response status, and duration. Worker metrics distinguish
processing results from delivery acknowledgements/rejections, including failures
after successful indexing. `worker_consumer_connected` indicates that its RabbitMQ
connection and consumers are ready; it is separate from the metrics endpoint's
`up` status. Queue depth and consumers come from RabbitMQ's built-in Prometheus
plugin. Exporters report PostgreSQL statistics for both `rag_assistant` and
`rag_embeddings`, and Redis statistics. Exporter ports and the worker's metrics
port 8001 are internal to Docker. The PostgreSQL exporter uses the stack's existing
local `rag` credentials. Metrics contain bounded route templates and outcome
labels, not document IDs, filenames, request bodies, or query strings.

Useful PromQL queries:

```promql
up
pg_up
redis_up
sum by (job, route) (rate(http_requests_total[5m]))
histogram_quantile(0.95, sum by (job, le) (rate(http_request_duration_seconds_bucket[5m])))
rabbitmq_queue_messages_ready{job="rabbitmq-queues"}
rabbitmq_queue_messages{job="rabbitmq-queues",queue="document_uploads.dead"}
sum by (outcome) (rate(worker_ingestion_attempts_total[5m]))
sum by (action, outcome) (rate(worker_delivery_settlements_total[5m]))
sum by (outcome) (rate(chat_generations_total{job="be-node"}[5m]))
histogram_quantile(0.95, sum by (le) (rate(chat_time_to_first_token_seconds_bucket{job="be-node"}[10m])))
ALERTS{alertname=~"Chat.*",alertstate="firing"}
```

For missing data, check Prometheus `/targets` and `docker compose logs` for the
relevant service. An exporter may be reachable (`up == 1`) while its database is
unavailable (`pg_up == 0` or `redis_up == 0`). The worker still requires valid
`LLAMA_CLOUD_API_KEY`, database, RabbitMQ, and Ollama configuration. No traffic or
an empty queue can leave request/queue series absent; rates need multiple scrapes,
and Redis's cache hit ratio is undefined until hits or misses occur. Default
Python process memory/CPU metrics are available in the Linux containers; some are
unavailable when running directly on macOS. Development reloads restart processes
and reset their counters; use `rate`/`increase` for counter queries.

Validation commands:

```sh
docker compose config --quiet
docker compose run --rm --no-deps --entrypoint promtool prometheus check config /etc/prometheus/prometheus.yml
docker compose run --rm --no-deps --entrypoint promtool prometheus test rules /etc/prometheus/rules/chat.test.yml
```

The **Chat Assistant** dashboard covers active streams, outcomes, first-answer
token and end-to-end latency, retrieval, provider requests/reported usage,
persistence failures, and recovered interruptions. Stream failures are counted
even when HTTP headers already reported 200. User cancellations are excluded
from failure-rate alerts; token usage is provider-reported and can be unknown,
especially for interrupted calls.

Prometheus loads `monitoring/rules/chat.yml`: backend unavailable for two minutes;
generation failures above 5% for five minutes with at least 20 attempts in ten
minutes; first-answer-token p95 above 15 seconds for ten minutes with at least
20 samples; and any history persistence failure in five minutes. Alerts appear
at Prometheus `/alerts` and on the chat dashboard. No external notification
receiver is configured. Restart/recreate Prometheus after rule/config changes.
The backend logs emit structured chat records with correlation IDs and outcomes,
excluding prompts, passages, and credentials; inspect them using
`docker compose logs -f be-node be-python`.

Monitoring UIs bind only to localhost. Ingress traffic, browser Web Vitals, host
and container-wide resource monitoring, external Ollama/LlamaParse metrics,
centralized log storage, distributed traces, and alert notifications are deferred.
