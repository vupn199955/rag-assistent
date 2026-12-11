# RAG Assistant development

The Compose development stack runs Next.js, the NestJS API, FastAPI, the Python
worker, PostgreSQL with pgvector, RabbitMQ, and Redis.

1. Copy `.env.example` to `.env` if needed. Set the PostgreSQL and RabbitMQ
   credentials, and update both the host URLs and the `COMPOSE_` URLs to use
   the same credentials. URL-encode reserved characters in URL credentials.
   Existing database and RabbitMQ volumes retain their original credentials.
   Set `LLAMA_CLOUD_API_KEY` to enable hosted PDF parsing in the worker.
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
volume. Grafana's data source and three dashboards (Overview, Ingestion and
queues, Data services) are provisioned from `monitoring/`. Dashboard edits belong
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
```

Monitoring UIs bind only to localhost. Ingress traffic, browser Web Vitals, host
and container-wide resource monitoring, external Ollama/LlamaParse metrics, logs,
traces, and alert notifications are deferred.
