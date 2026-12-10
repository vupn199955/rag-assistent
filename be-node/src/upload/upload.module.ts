import { Module } from '@nestjs/common';
import { fileURLToPath } from 'node:url';
import { UploadController } from './upload.controller.js';
import { UPLOAD_STORAGE_PATH, UploadService } from './upload.service.js';

@Module({
  controllers: [UploadController],
  providers: [
    UploadService,
    {
      provide: UPLOAD_STORAGE_PATH,
      // src/upload and dist/upload have the same depth relative to the repo.
      useValue: fileURLToPath(new URL('../../../.storage', import.meta.url)),
    },
  ],
})
export class UploadModule {}
