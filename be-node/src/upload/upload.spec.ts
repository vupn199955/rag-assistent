import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Outbox, OutboxModule } from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import {
  AdminSessions,
  SESSION_COOKIE,
  SESSION_MS,
} from '../admin/admin-session.js';
import { corsOptions } from '../cors.js';
import { PrismaService } from '../database/prisma.module.js';
import { MAX_PDF_SIZE, UploadController } from './upload.controller.js';
import { UploadModule } from './upload.module.js';
import { UPLOAD_STORAGE_PATH } from './upload.service.js';

const pdf = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
);

describe('PDF upload', () => {
  let app: INestApplication;
  let cookie: string;
  let csrfToken: string;
  let directory: string;
  let storage: string;
  const transaction = { document: { create: vi.fn() } };
  const db = {
    document: { findMany: vi.fn() },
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
    vi.stubEnv('ADMIN_SESSION_SECRET', 'unit-test-secret'.repeat(3));
    vi.stubEnv('ADMIN_EMAIL_ALLOWLIST', 'admin@example.org');
    directory = await mkdtemp(join(tmpdir(), 'rag-upload-'));
    storage = join(directory, '.storage');
    const module = await testingModule()
      .overrideProvider(UPLOAD_STORAGE_PATH)
      .useValue(storage)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.enableCors(corsOptions());
    await app.init();
    cookie =
      SESSION_COOKIE + '=' + app.get(AdminSessions).issue('admin@example.org');
    csrfToken = app.get(AdminSessions).authorize(cookie).csrfToken;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });

  function upload() {
    return request(app.getHttpServer())
      .post('/upload')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken);
  }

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
        .expect('Access-Control-Allow-Credentials', 'true')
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
    expect(
      corsOptions(' https://app.example, https://other.example, ').origin,
    ).toEqual(['https://app.example', 'https://other.example']);
    expect(corsOptions('').origin).toEqual([]);
  });

  it('uses repository-root storage independently of the working directory', async () => {
    const module = await testingModule().compile();
    expect(module.get(UPLOAD_STORAGE_PATH)).toBe(
      resolve(fileURLToPath(new URL('../../../', import.meta.url)), '.storage'),
    );
    await module.close();
  });

  it('returns the session-bound upload token', async () => {
    await request(app.getHttpServer())
      .get('/admin/session')
      .set('Cookie', cookie)
      .expect('Cache-Control', 'no-store')
      .expect(200, { csrfToken });
  });

  it.each(['missing', 'invalid', 'expired', 'revoked'])(
    'denies all protected routes for a %s session',
    async (kind) => {
      if (kind === 'expired') vi.setSystemTime(Date.now() + SESSION_MS + 1000);
      if (kind === 'revoked') vi.stubEnv('ADMIN_EMAIL_ALLOWLIST', '');
      const expected = kind === 'revoked' ? 403 : 401;
      const api = request(app.getHttpServer());
      for (const path of ['/admin/session', '/admin/documents', '/upload']) {
        const req =
          path === '/upload'
            ? api.post(path).attach('file', pdf, 'document.pdf')
            : api.get(path);
        if (kind !== 'missing')
          req.set('Cookie', kind === 'invalid' ? cookie + 'bad' : cookie);
        await req.set('X-CSRF-Token', csrfToken).expect(expected);
      }
      expect(db.document.findMany).not.toHaveBeenCalled();
      await expectNoUploads();
    },
  );

  it.each(['missing', 'incorrect'])(
    'rejects a %s CSRF token before multipart validation',
    async (kind) => {
      const req = request(app.getHttpServer())
        .post('/upload')
        .set('Cookie', cookie);
      if (kind === 'incorrect') req.set('X-CSRF-Token', 'wrong');
      await req.attach('wrong-field', pdf, 'document.pdf').expect(403);
      await expectNoUploads();
    },
  );

  it('lists stored document metadata including pre-portal rows and handles an empty list', async () => {
    const old = {
      id: 'old-id',
      originalName: 'Archive.pdf',
      createdAt: new Date('2020-01-02T00:00:00Z'),
    };
    for (const items of [[old], []]) {
      db.document.findMany.mockResolvedValueOnce(items);
      await request(app.getHttpServer())
        .get('/admin/documents')
        .set('Cookie', cookie)
        .expect('Cache-Control', 'no-store')
        .expect(200, JSON.parse(JSON.stringify({ items })));
    }
    expect(db.document.findMany).toHaveBeenCalledWith({
      select: { id: true, originalName: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  it('waits for commit and returns with the relay paused', async () => {
    const prepared = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    db.$transaction.mockImplementationOnce(async (write) => {
      await write(transaction);
      prepared.resolve();
      await commit.promise;
    });
    const received = vi.fn();
    const receipt = app
      .get(UploadController)
      .upload({
        originalname: 'document.pdf',
        mimetype: 'application/pdf',
        buffer: pdf,
        size: pdf.length,
      } as Express.Multer.File)
      .then(received);
    await prepared.promise;
    expect(received).not.toHaveBeenCalled();
    expect(outbox.notify).not.toHaveBeenCalled();
    commit.resolve();
    await receipt;
    expect(received).toHaveBeenCalledWith(
      expect.objectContaining({ originalName: 'document.pdf' }),
    );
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
    const response = await upload()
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
    await upload().attach('file', pdf, 'document.pdf').expect(500);

    expect(await readdir(storage)).toEqual([]);
    expect(outbox.notify).not.toHaveBeenCalled();
  });

  it('preserves the file if the transaction commit outcome is unknown', async () => {
    db.$transaction.mockImplementationOnce(async (write) => {
      await write(transaction);
      throw new Error('connection closed during commit');
    });
    await upload().attach('file', pdf, 'document.pdf').expect(500);

    expect(await readdir(storage)).toHaveLength(1);
    expect(outbox.notify).not.toHaveBeenCalled();
  });

  it('does not overwrite repeated original filenames or trust path components', async () => {
    const filenames: string[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await upload()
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
      await upload()
        .attach('file', content, { filename, contentType })
        .expect(400);
      await expectNoUploads();
    },
  );

  it('rejects missing files', async () => {
    await upload().send({}).expect(400);
    await expectNoUploads();
  });

  it('rejects the wrong field', async () => {
    await upload().attach('document', pdf, 'document.pdf').expect(400);
    await expectNoUploads();
  });

  it('rejects multiple files without saving the first', async () => {
    await upload()
      .attach('file', pdf, 'one.pdf')
      .attach('file', pdf, 'two.pdf')
      .expect(400);
    await expectNoUploads();
  });

  it('accepts exactly 100 MB', async () => {
    const content = Buffer.alloc(MAX_PDF_SIZE, 32);
    pdf.copy(content);
    await upload().attach('file', content, 'large.pdf').expect(201);
  });

  it('rejects uploads larger than 100 MB without writing files', async () => {
    const content = Buffer.alloc(MAX_PDF_SIZE + 1, 32);
    pdf.copy(content);
    await upload().attach('file', content, 'large.pdf').expect(413);
    await expectNoUploads();
  });

  it('returns 500 when storage is unavailable', async () => {
    await writeFile(storage, 'blocked');
    const response = await upload()
      .attach('file', pdf, 'document.pdf')
      .expect(500);
    expect(response.body.message).toBe('Unable to store uploaded PDF');
    expect(await readFile(storage, 'utf8')).toBe('blocked');
    expect(await readdir(directory)).toEqual(['.storage']);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
