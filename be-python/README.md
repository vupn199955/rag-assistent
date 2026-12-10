# Python backend

Use Python 3.15.3 and [uv](https://docs.astral.sh/uv/). From this directory, install the locked dependencies and start FastAPI.

```sh
uv sync --locked
uv run fastapi dev
```

The health endpoint is `http://127.0.0.1:8000/health`, and the API docs are at `http://127.0.0.1:8000/docs`.

If uv cannot download the pinned interpreter, install [Python 3.15.3](https://www.python.org/downloads/release/python-3153/) and run `uv sync --locked --python 3.15.3`. Docling may compile native dependencies when wheels are unavailable.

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
environment. The initial migration enables pgvector; it intentionally does not
create embedding tables until an embedding model and dimensions are chosen.
The migration's downgrade leaves the extension installed so an extension that
predated the migration is not removed.

## RabbitMQ worker

Run the standalone consumer from `be-python`, independently of FastAPI:

```sh
uv sync --locked
uv run --env-file ../.env python -m be_python.worker
```

Start the broker with `npm run rabbitmq:up` from `be-node`, and start the NestJS API there with `npm run start:dev`. Both backends use `RABBITMQ_URL` and `RABBITMQ_QUEUE` from the root `.env`; see the root `.env.example`. The queue defaults to `test_queue`.

POST `{"message":"Hello from NestJS"}` to `http://127.0.0.1:3001/rabbitmq/test`, or use the Bruno request. The worker decodes the NestJS `test.message` envelope, logs its UUID and text, then acknowledges it. It declares the same durable queue, uses prefetch `1`, and reconnects after broker interruptions. Stop it with Ctrl-C or SIGTERM.

Malformed or unsupported messages are logged and rejected without requeueing; this demo has no dead-letter queue. Unacknowledged messages can be redelivered, so future handlers with side effects must account for duplicate deliveries. No database writes or job-status API are included.

Run worker tests:

```sh
uv run --locked python -m unittest discover -s tests -v
```
