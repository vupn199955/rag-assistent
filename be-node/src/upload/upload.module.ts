import { AdminModule } from '../admin/admin.module.js';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileURLToPath } from 'node:url';
import { PrismaModule } from '../database/prisma.module.js';
import { UploadController } from './upload.controller.js';
import { UPLOAD_STORAGE_PATH, UploadService } from './upload.service.js';

@Module({
  imports: [PrismaModule, AdminModule],
  controllers: [UploadController],
  providers: [
    UploadService,
    {
      provide: UPLOAD_STORAGE_PATH,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get<string>('UPLOAD_STORAGE_PATH') ??
        fileURLToPath(new URL('../../../.storage', import.meta.url)),
    },
  ],
})
export class UploadModule {}
