import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { Outbox } from '@nestjs/outbox';
import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PrismaService } from '../database/prisma.module.js';
import { DOCUMENT_UPLOADED } from './upload-events.module.js';

export const UPLOAD_STORAGE_PATH = Symbol('UPLOAD_STORAGE_PATH');

@Injectable()
export class UploadService {
  private readonly logger = new Logger(UploadService.name);

  constructor(
    @Inject(UPLOAD_STORAGE_PATH) private readonly storagePath: string,
    private readonly prisma: PrismaService,
    private readonly outbox: Outbox,
  ) {}

  async save(file?: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('A PDF file is required in field "file"');
    }
    if (
      extname(file.originalname).toLowerCase() !== '.pdf' ||
      file.mimetype !== 'application/pdf' ||
      file.buffer.length === 0 ||
      !file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
    ) {
      throw new BadRequestException('Only nonempty PDF files are accepted');
    }

    const id = randomUUID();
    const filename = `${id}.pdf`;
    const path = join(this.storagePath, filename);
    let created = false;
    try {
      await mkdir(this.storagePath, { recursive: true });
      const handle = await open(path, 'wx');
      created = true;
      try {
        await handle.writeFile(file.buffer);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      if (created) {
        await this.removeFile(path, id);
      }
      throw new InternalServerErrorException('Unable to store uploaded PDF');
    }

    const document = {
      id,
      filename,
      originalName: file.originalname,
      size: file.size,
      mimetype: file.mimetype,
    };

    let readyToCommit = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.document.create({ data: document });
        await this.outbox.add(tx, {
          topic: DOCUMENT_UPLOADED,
          payload: {
            documentId: id,
            filename,
            originalName: document.originalName,
          },
        });
        readyToCommit = true;
      });
    } catch {
      if (!readyToCommit) {
        await this.removeFile(path, id);
        this.logger.error(`Could not record upload documentId=${id}`);
      } else {
        // A lost connection during COMMIT can leave a committed row and event.
        this.logger.error(`Unknown upload commit outcome documentId=${id}`);
      }
      throw new InternalServerErrorException('Unable to record uploaded PDF');
    }

    this.outbox.notify();
    return document;
  }

  private async removeFile(path: string, id: string): Promise<void> {
    try {
      await unlink(path);
    } catch {
      this.logger.error(`Could not remove upload documentId=${id}`);
    }
  }
}
