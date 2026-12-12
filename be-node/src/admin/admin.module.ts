import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module.js';
import { AdminController } from './admin.controller.js';
import { AdminGuard } from './admin.guard.js';
import { AdminSessions } from './admin-session.js';
import { GoogleLogin } from './google-login.js';

@Module({
  imports: [PrismaModule],
  controllers: [AdminController],
  providers: [AdminGuard, AdminSessions, GoogleLogin],
  exports: [AdminGuard, AdminSessions],
})
export class AdminModule {}
