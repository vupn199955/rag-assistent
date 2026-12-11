import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { PostgresOutboxStore } from '@nestjs/outbox/postgres';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { RABBITMQ_CLIENT } from '../src/rabbitmq/rabbitmq.service.js';
import { of } from 'rxjs';
import { AppModule } from './../src/app.module.js';
import { PrismaService } from '../src/database/prisma.module.js';
import { UploadEventTransport } from '../src/upload/upload-event.transport.js';
import { ChatRepository } from '../src/chat/chat.repository.js';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(RABBITMQ_CLIENT)
      .useValue({
        connect: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
        emit: vi.fn(() => of(undefined)),
      })
      .overrideProvider(UploadEventTransport)
      .useValue({ publish: vi.fn() })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(ChatRepository)
      .useValue({ recover: vi.fn().mockResolvedValue(0) })
      .overrideProvider(PostgresOutboxStore)
      .useValue({})
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('/metrics exposes Prometheus text and captures failed HTTP responses', async () => {
    await request(app.getHttpServer()).get('/missing-document-id').expect(404);
    await request(app.getHttpServer())
      .post('/rabbitmq/test')
      .send({ message: ' ' })
      .expect(400);
    const response = await request(app.getHttpServer())
      .get('/metrics')
      .expect(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.text).toContain('http_requests_total');
    expect(response.text).toContain('status="400"');
    expect(response.text).toContain('route="unmatched",status="404"');
    expect(response.text).not.toContain('missing-document-id');
    expect(response.text).not.toContain('route="/metrics"');
  });

  it('/rabbitmq/test (POST)', async () => {
    const response = await request(app.getHttpServer())
      .post('/rabbitmq/test')
      .send({ message: 'Hello from NestJS' })
      .expect(202);
    expect(response.body).toEqual({
      id: expect.any(String),
      queue: 'test_queue',
      status: 'queued',
    });
  });

  it('/rabbitmq/test rejects invalid input', async () => {
    await request(app.getHttpServer())
      .post('/rabbitmq/test')
      .send({ message: ' ' })
      .expect(400);
  });

  afterEach(async () => {
    await app.close();
  });
});
