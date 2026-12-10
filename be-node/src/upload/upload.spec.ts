import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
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

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'rag-upload-'));
    storage = join(directory, '.storage');
    const module = await Test.createTestingModule({ imports: [UploadModule] })
      .overrideProvider(UPLOAD_STORAGE_PATH)
      .useValue(storage)
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function expectNoUploads() {
    await expect(readdir(directory)).resolves.toEqual([]);
  }

  it('uses repository-root storage independently of the working directory', async () => {
    const module = await Test.createTestingModule({
      imports: [UploadModule],
    }).compile();
    expect(module.get(UPLOAD_STORAGE_PATH)).toBe(
      resolve(fileURLToPath(new URL('../../../', import.meta.url)), '.storage'),
    );
    await module.close();
  });

  it('creates storage and saves exact bytes with response metadata', async () => {
    const response = await request(app.getHttpServer())
      .post('/upload')
      .attach('file', pdf, {
        filename: 'document.PDF',
        contentType: 'application/pdf',
      })
      .expect(201);
    expect(response.body).toEqual({
      filename: expect.stringMatching(/^[0-9a-f-]{36}\.pdf$/),
      originalName: 'document.PDF',
      size: pdf.length,
      mimetype: 'application/pdf',
    });
    expect(await readFile(join(storage, response.body.filename))).toEqual(pdf);
    expect(await readdir(storage)).toEqual([response.body.filename]);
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

  it('accepts exactly 10 MiB', async () => {
    const content = Buffer.alloc(MAX_PDF_SIZE, 32);
    pdf.copy(content);
    await request(app.getHttpServer())
      .post('/upload')
      .attach('file', content, 'large.pdf')
      .expect(201);
  });

  it('rejects uploads larger than 10 MiB without writing files', async () => {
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
  });
});
