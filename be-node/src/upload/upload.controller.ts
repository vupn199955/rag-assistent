import { AdminGuard } from '../admin/admin.guard.js';
import {
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UploadService } from './upload.service.js';

export const MAX_PDF_SIZE = 100_000_000;

@Controller('upload')
export class UploadController {
  constructor(private readonly uploads: UploadService) {}

  @Post()
  @UseGuards(AdminGuard)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_PDF_SIZE } }),
  )
  upload(@UploadedFile() file?: Express.Multer.File) {
    return this.uploads.save(file);
  }
}
