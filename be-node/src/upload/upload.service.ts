import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';

export const UPLOAD_STORAGE_PATH = Symbol('UPLOAD_STORAGE_PATH');

@Injectable()
export class UploadService {
  constructor(
    @Inject(UPLOAD_STORAGE_PATH) private readonly storagePath: string,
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

    const filename = `${randomUUID()}.pdf`;
    const path = join(this.storagePath, filename);
    let created = false;
    try {
      await mkdir(this.storagePath, { recursive: true });
      const handle = await open(path, 'wx');
      created = true;
      try {
        await handle.writeFile(file.buffer);
      } finally {
        await handle.close();
      }
    } catch {
      if (created) {
        await unlink(path).catch(() => undefined);
      }
      throw new InternalServerErrorException('Unable to store uploaded PDF');
    }

    return {
      filename,
      originalName: file.originalname,
      size: file.size,
      mimetype: file.mimetype,
    };
  }
}
