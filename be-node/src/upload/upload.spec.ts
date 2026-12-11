import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Outbox, OutboxModule } from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { corsOptions } from '../cors.js';
import { PrismaService } from '../database/prisma.module.js';
import { MAX_PDF_SIZE } from './upload.controller.js';
import { UploadModule } from './upload.module.js';
import { UPLOAD_STORAGE_PATH } from './upload.service.js';

const pdf = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
);

describe('PDF upload', () => {
  let app: INestApplication;
  let directory: string;
  let storage: string;
  const transaction = { document: { create: vi.fn() } };
  const db = {
    $transaction: vi.fn((write: (tx: typeof transaction) => Promise<void>) =>
      write(transaction),
    ),
  };
  const outbox = { add: vi.fn(), notify: vi.fn() };

  function testingModule() {
    return Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        OutboxModule.forRoot({ relay: { enabled: false } }),
        UploadModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(Outbox)
      .useValue(outbox);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(join(tmpdir(), 'rag-upload-'));
    storage = join(directory, '.storage');
    const module = await testingModule()
      .overrideProvider(UPLOAD_STORAGE_PATH)
      .useValue(storage)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.enableCors(corsOptions());
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function expectNoUploads() {
    await expect(readdir(directory)).resolves.toEqual([]);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(outbox.add).not.toHaveBeenCalled();
  }

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000'])(
    'allows browser upload preflight from %s',
    async (origin) => {
      await request(app.getHttpServer())
        .options('/upload')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .expect('Access-Control-Allow-Origin', origin)
        .expect(204);
    },
  );

  it('does not permit an unlisted browser origin', async () => {
    const response = await request(app.getHttpServer())
      .options('/upload')
      .set('Origin', 'https://unlisted.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('supports a configured origin allowlist', () => {
    expect(corsOptions(' https://app.example, https://other.example, ').origin)
      .toEqual(['https://app.example', 'https://other.example']);
    expect(corsOptions('').origin).toEqual([]);
  });

  it('uses repository-root storage independently of the working directory', async () => {
    const module = await testingModule().compile();
    expect(module.get(UPLOAD_STORAGE_PATH)).toBe(
      resolve(fileURLToPath(new URL('../../../', import.meta.url)), '.storage'),
    );
    await module.close();
  });

  it('saves exact bytes and records metadata and the event in one transaction', async () => {
    outbox.add.mockImplementationOnce(
      async (_tx, event: { payload: { filename: string } }) => {
        expect(await readFile(join(storage, event.payload.filename))).toEqual(
          pdf,
        );
        expect(outbox.notify).not.toHaveBeenCalled();
      },
    );
    const response = await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, {
        filename: 'document.PDF',
        contentType: 'application/pdf',
      })
      .expect(201);
    expect(response.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      filename: expect.stringMatching(/^[0-9a-f-]{36}\.pdf$/),
      originalName: 'document.PDF',
      size: pdf.length,
      mimetype: 'application/pdf',
    });
    expect(response.body.filename).toBe(`${response.body.id}.pdf`);
    expect(transaction.document.create).toHaveBeenCalledWith({
      data: response.body,
    });
    expect(outbox.add).toHaveBeenCalledWith(transaction, {
      topic: 'document.uploaded',
      payload: {
        documentId: response.body.id,
        filename: response.body.filename,
        originalName: 'document.PDF',
      },
    });
    expect(outbox.notify).toHaveBeenCalledOnce();
    expect(await readdir(storage)).toEqual([response.body.filename]);
  });

  it('removes the file and does not wake the relay if the transaction rolls back', async () => {
    outbox.add.mockRejectedValueOnce(new Error('outbox insert failed'));
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, 'document.pdf')
      .expect(500);

    expect(await readdir(storage)).toEqual([]);
    expect(outbox.notify).not.toHaveBeenCalled();
  });

  it('preserves the file if the transaction commit outcome is unknown', async () => {
    db.$transaction.mockImplementationOnce(async (write) => {
      await write(transaction);
      throw new Error('connection closed during commit');
    });
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, 'document.pdf')
      .expect(500);

    expect(await readdir(storage)).toHaveLength(1);
    expect(outbox.notify).not.toHaveBeenCalled();
  });

  it('does not overwrite repeated original filenames or trust path components', async () => {
    const filenames: string[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await request(app.getHttpServer())
        .post('/upload')
        .attach('file', pdf, {
          filename: '../../document.pdf',
          contentType: 'application/pdf',
        })
        .expect(201);
      filenames.push(response.body.filename);
    }
    expect(new Set(filenames).size).toBe(2);
    expect(await readdir(storage)).toEqual(expect.arrayContaining(filenames));
    expect(await readdir(directory)).toEqual(['.storage']);
  });

  it.each([
    ['wrong extension', pdf, 'document.txt', 'application/pdf'],
    ['wrong MIME type', pdf, 'document.pdf', 'text/plain'],
    [
      'disguised non-PDF',
      Buffer.from('not a PDF'),
      'document.pdf',
      'application/pdf',
    ],
    ['empty file', Buffer.alloc(0), 'document.pdf', 'application/pdf'],
  ])(
    'rejects %s without writing files',
    async (_label, content, filename, contentType) => {
      await request(app.getHttpServer())
        .post('/upload')
        .attach('file', content, { filename, contentType })
        .expect(400);
      await expectNoUploads();
    },
  );

  it('rejects missing files', async () => {
    await request(app.getHttpServer()).post('/upload').send({}).expect(400);
    await expectNoUploads();
  });

  it('rejects the wrong field', async () => {
    await request(app.getHttpServer())
      .post('/upload')
      .attach('document', pdf, 'document.pdf')
      .expect(400);
    await expectNoUploads();
  });

  it('rejects multiple files without saving the first', async () => {
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, 'one.pdf')
      .attach('file', pdf, 'two.pdf')
      .expect(400);
    await expectNoUploads();
  });

  it('accepts exactly 100 MB', async () => {
    const content = Buffer.alloc(MAX_PDF_SIZE, 32);
    pdf.copy(content);
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', content, 'large.pdf')
      .expect(201);
  });

  it('rejects uploads larger than 100 MB without writing files', async () => {
    const content = Buffer.alloc(MAX_PDF_SIZE + 1, 32);
    pdf.copy(content);
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', content, 'large.pdf')
      .expect(413);
    await expectNoUploads();
  });

  it('returns 500 when storage is unavailable', async () => {
    await writeFile(storage, 'blocked');
    const response = await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, 'document.pdf')
      .expect(500);
    expect(response.body.message).toBe('Unable to store uploaded PDF');
    expect(await readFile(storage, 'utf8')).toBe('blocked');
    expect(await readdir(directory)).toEqual(['.storage']);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
