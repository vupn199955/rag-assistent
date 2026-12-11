# Python backend

For the complete Docker development stack and hot reload, see the
[root README](../README.md).

Use Python 3.15.3 and [uv](https://docs.astral.sh/uv/). From this directory, install the locked dependencies and start FastAPI.

```sh
uv sync --locked
uv run fastapi dev
```

The health endpoint is `http://127.0.0.1:8000/health`, and the API docs are at `http://127.0.0.1:8000/docs`.

If uv cannot download the pinned interpreter, install [Python 3.15.3](https://www.python.org/downloads/release/python-3153/) and run `uv sync --locked --python 3.15.3`.

## Embedding database migrations

The embedding database uses pgvector on PostgreSQL and has its own Alembic
migration history, independent of Prisma. Follow the database setup in the Node
README first, including adding `VECTOR_DATABASE_URL` to the root `.env` and
running `./scripts/init-databases.sh`. The URL uses the `postgresql+psycopg://`
SQLAlchemy scheme and points to `rag_embeddings`.

From `be-python`, apply migrations and check the current revision:

```sh
uv sync --locked
uv run --env-file ../.env alembic upgrade head
uv run --env-file ../.env alembic current
```

Create a future migration with `uv run --env-file ../.env alembic revision -m
"describe change"`, edit the generated migration, and run `upgrade head` again.
Use `upgrade head` in deployments with `VECTOR_DATABASE_URL` set in the process
environment. The migrations enable pgvector and create `document_embeddings`.
Each row contains the document ID, source filename, page number, chunk text,
model, and 768-dimensional embedding. The cosine index supports RAG retrieval.

## RabbitMQ worker

Start PostgreSQL and RabbitMQ, then apply the Node Prisma migrations and the
Python Alembic migrations. Start [Ollama](https://docs.ollama.com/) locally and
pull the embedding model:

```sh
ollama pull nomic-embed-text:v1.5
```

Set `OLLAMA_BASE_URL` in the root `.env` if Ollama listens somewhere other than
`http://127.0.0.1:11434`. Both backends use the repository-root `.storage`
directory by default. If deployed separately, give both access to the same
directory and set the absolute `UPLOAD_STORAGE_PATH` for each process.
Set `LLAMA_CLOUD_API_KEY` in the root `.env` to a LlamaCloud API key. PDF
contents are uploaded to LlamaParse for processing and usage may incur charges.

Run the standalone consumer from `be-python`, independently of FastAPI:

```sh
uv sync --locked
uv run --env-file ../.env python -m be_python.worker
```

Start the broker with `npm run rabbitmq:up` from `be-node`, and start the NestJS API there with `npm run start:dev`. Both backends use `RABBITMQ_URL` and `RABBITMQ_QUEUE` from the root `.env`; see the root `.env.example`. The queue defaults to `test_queue`.

POST `{"message":"Hello from NestJS"}` to `http://127.0.0.1:3001/rabbitmq/test`, or use the Bruno request. The worker decodes the NestJS `test.message` envelope, logs its UUID and text, then acknowledges it. It declares the same durable queue, uses prefetch `1`, and reconnects after broker interruptions. Stop it with Ctrl-C or SIGTERM.

The worker also consumes `document.uploaded` from `document_uploads`. It sends
PDFs to LlamaParse, embeds overlapping page chunks in Ollama, and acknowledges
the delivery after all rows commit. It leaves original files on disk and skips a
document whose vectors have already been committed. Previously indexed documents
are not reprocessed automatically.

Malformed events, files without a PDF signature, and PDFs without indexable text go to
`document_uploads.dead`. Temporary failures are retried with a delay, up to the
quorum queue's delivery limit. Inspect failed messages in RabbitMQ Management
and use the worker logs to find the reason by document ID. After correcting the
cause of a temporary failure, republish the original JSON as a persistent message
to the RabbitMQ default exchange with routing key `document_uploads`, then remove
the original dead-letter message. The demo `test_queue` still rejects malformed
test events without requeueing.

Run worker tests:

```sh
uv run --locked python -m unittest discover -s tests -v
```

## Validate ingestion against pgvector

The normal unit suite skips database integration tests unless
`TEST_VECTOR_DATABASE_URL` is set. Use a dedicated database whose name ends in
`_test`; the suite rejects application database names. For the Docker stack,
create the database once from the repository root:

```sh
docker compose exec postgres createdb -U rag rag_embeddings_test
```

From `be-python`, run the full suite with the test database URL (replace the
password with your local PostgreSQL password):

```sh
TEST_VECTOR_DATABASE_URL='postgresql+psycopg://rag:YOUR_PASSWORD@127.0.0.1:5433/rag_embeddings_test' \
  uv run --locked python -m unittest discover -s tests -v
```

The integration suite applies the existing Alembic migrations in a unique
temporary schema, tests 17-chunk batching and metadata, real insert rollback and
retry, concurrent duplicate writes, consumer acknowledgement after commit, the
cosine HNSW index, and nearest-neighbor SQL. It drops its schema and fixtures on
completion, including failed assertions. External extraction and embedding are
stubbed in this suite; PostgreSQL and pgvector are real.

## Live upload smoke test

Start the stack following the root README, including database migrations and the
`python-worker`. Ensure the worker can reach LlamaCloud and Ollama, and pull
`nomic-embed-text:v1.5`. For a host worker, use the worker command above instead
of running a second consumer alongside the Docker worker. From `be-python`:

```sh
uv run --locked --env-file ../.env python scripts/smoke_ingestion.py
```

The script checks Ollama model availability and the embedding table, generates
a two-page synthetic PDF in memory, uploads it through NestJS `POST /upload`,
and polls for committed vectors. It checks page coverage, chunk ordering, source
metadata, the model, 768 dimensions, and a cosine self-match query. Override
`--api-url` or `--timeout` (default 420 seconds) if needed. This uses the real
LlamaCloud service and may incur parsing charges.

The script prints the document ID and retains the uploaded document, application
record, and vectors for inspection. A passing result verifies persistence;
confirm the matching `Indexed PDF` worker log and an acknowledged delivery in
RabbitMQ as well. On timeout inspect `document_uploads`,
`document_uploads.dead`, and worker logs using that ID. HTTP `201` by itself only
confirms upload, not successful indexing.

PostgreSQL maintains the HNSW index automatically as vectors are inserted; no
separate indexing job is needed. These checks establish ingestion correctness,
not retrieval quality or a search API.

## Code structure

The API and worker are independent processes assembled at their entry points:

- `src/be_python/domain`: document types and domain errors.
- `src/be_python/application`: ingestion use case and the ports it requires.
- `src/be_python/infrastructure`: filesystem, PDF parsing, Ollama, and PostgreSQL adapters.
- `src/be_python/interfaces`: FastAPI routes and RabbitMQ event handling.
- `src/be_python/composition.py`: environment-based worker dependency construction.

Add future retrieval use cases and their ports in `application`, HTTP endpoints in
`interfaces/http`, and external-service adapters in `infrastructure`. Keep the
application independent of the delivery mechanism and infrastructure. The stable
entry points remain `be_python.main:app` and `python -m be_python.worker`.
