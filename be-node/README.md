<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

For the complete Docker development stack and hot reload, see the
[root README](../README.md).

## Application database migrations

PostgreSQL also hosts a separate Python embedding database. Copy the database
URL examples from the root `.env.example` into the root `.env`, replacing the
password in both URLs with the URL-encoded `POSTGRES_PASSWORD`. Existing process
variables take precedence. From the repository root, start or recreate the
PostgreSQL service using the pgvector-enabled PostgreSQL 19 image, then create
the Python database (this command is safe to repeat on an existing volume):

```sh
docker compose --env-file .env up -d --wait postgres
./scripts/init-databases.sh
```

This keeps the existing PostgreSQL volume; back up important data before changing
images. The database credentials on an existing volume are not updated by changing
`.env`. The initialization command uses the configured PostgreSQL superuser.

From `be-node`, install dependencies and apply the checked-in application migrations:

```sh
npm install
npm run db:migrate:deploy
```

For a schema change during development, edit `prisma/schema.prisma` and run
`npm run db:migrate:dev -- --name describe_change`. Use `npm run db:migrate:deploy`
in deployment and `npm run db:migrate:status` to inspect migration status.
Prisma and NestJS use the process environment first, then `be-node/.env`, then
the repository-root `.env`.
Build, development start, lint, and test commands generate the Prisma client
automatically. Client generation works without a database URL.
The migrations create the `Document` table and the `nest_outbox` schema in the
application database. See the Python README for its independent Alembic migrations.

## RabbitMQ test queue

The root Compose file runs RabbitMQ. NestJS declares the durable `test_queue` queue at startup and publishes persistent events; a separate Python worker consumes them.

The root `.env` must contain the variables shown in `.env.example`. Set `RABBITMQ_USER` and `RABBITMQ_PASSWORD`, and use the same credentials in `RABBITMQ_URL` (URL-encode reserved characters). NestJS reads the root `.env`; process environment variables take precedence. The queue defaults to `test_queue` in both backends.

From `be-node`:

```sh
npm install
npm run rabbitmq:up
npm run start:dev
```

From `be-python`, in another terminal:

```sh
uv sync --locked
uv run --env-file ../.env python -m be_python.worker
```

Publish a message using `bruno/nestjs/rabbitmq-test.bru` or:

```sh
curl -i http://127.0.0.1:3001/rabbitmq/test \
  -H 'Content-Type: application/json' \
  -d '{"message":"Hello from NestJS"}'
```

The API returns HTTP `202` and `{ "id": "<uuid>", "queue": "test_queue", "status": "queued" }` after broker confirmation. The worker logs the same ID and text, then acknowledges the message. You can publish before starting the worker to see messages remain queued.

RabbitMQ management is at http://127.0.0.1:15672 using the credentials in the root `.env`. AMQP is on port `5672`. Broker data persists in the Compose volume. Credentials initialize a new volume; editing `.env` does not change an existing broker user.

The API accepts nonblank text of at most 4,096 characters. Invalid bodies return `400`; publish failures or a five-second confirmation timeout return `503`. Startup requires RabbitMQ and fails after ten seconds if it cannot initialize. A publish timeout can occur after broker acceptance, so retrying can create duplicates. Messages use at-least-once delivery.

The wire format is NestJS's JSON event envelope:

```json
{
  "pattern": "test.message",
  "data": {
    "id": "86e262cc-39bc-4caf-a42a-2e6ce313b3c9",
    "message": "Hello from NestJS",
    "createdAt": "2026-12-10T12:00:00.000Z"
  }
}
```

Focused checks:

```sh
npm run build
npm run lint
npm test
npm run test:e2e
```

HTTP tests replace the broker client with a mock; use the steps above to verify the real broker and Python worker together.

## PDF uploads

Browser requests use the `CORS_ORIGINS` comma-separated allowlist. It defaults to
`http://localhost:3000,http://127.0.0.1:3000`. Configure exact frontend origins
without trailing slashes for other environments.

`POST /upload` accepts one multipart file under the `file` field, up to 100 MB
(100,000,000 bytes). The file must be nonempty, have a `.pdf` extension (case
insensitive), use MIME type `application/pdf`, and start with the PDF header
signature. This checks the format signature, not the complete PDF structure.

```sh
curl -i http://127.0.0.1:3001/upload \
  -F 'file=@/path/to/document.pdf;type=application/pdf'
```

Alternatively, open `bruno/nestjs/upload-pdf.bru` and select a local PDF in
**Body > Multipart Form > file** before sending. Let Bruno set the multipart
Content-Type boundary.

The server creates `.storage/` at the repository root and saves uploads as
`<uuid>.pdf`, independently of the working directory. For a different location,
set `UPLOAD_STORAGE_PATH` to the same absolute directory for Node and Python.
The worker needs read access to that directory. HTTP `201` confirms the file
was saved and the document and outbox event were committed to Postgres.

```json
{
  "id": "86e262cc-39bc-4caf-a42a-2e6ce313b3c9",
  "filename": "86e262cc-39bc-4caf-a42a-2e6ce313b3c9.pdf",
  "originalName": "document.pdf",
  "size": 1234,
  "mimetype": "application/pdf"
}
```

Missing, extra, or invalid files return `400`. Oversized uploads return `413`.
File or database failures return `500`.

The outbox publishes `document.uploaded` to the durable `document_uploads` queue
with broker confirmation and retries unroutable messages. The event uses the
NestJS `pattern` and `data` envelope. The outbox supplies `data.id`, `data.topic`,
and `data.createdAt` (epoch milliseconds). `data.payload` contains `documentId`, `filename`, and
`originalName`. The outbox retries broker failures after upload and records
exhausted publishes in `nest_outbox.dead_letters` in the application database.
Use the document ID to correlate the application record and worker logs.
PDF extraction and embedding run asynchronously in the Python worker.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

To add it to this project, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It installs `@nestjs/observe`, wires it into `AppModule` and `main.ts`, and writes the app key and secret into `.env`, which every `nest start` script (`start`, `start:dev`, `start:debug`) then loads. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand:

```bash
$ npm install @nestjs/observe
```

Then follow the [setup guide](https://docs.nestjs.com/observability/sdk) - it takes a single import and an app key.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
