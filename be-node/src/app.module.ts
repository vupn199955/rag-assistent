import { AdminModule } from './admin/admin.module.js';
import { MonitoringModule } from './monitoring/monitoring.module.js';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { RabbitmqModule } from './rabbitmq/rabbitmq.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { UploadModule } from './upload/upload.module.js';
import { UploadEventsModule } from './upload/upload-events.module.js';
import { ChatModule } from './chat/chat.module.js';

@Module({
  imports: [
    MonitoringModule,
    AdminModule,
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../.env'] }),
    RabbitmqModule,
    UploadEventsModule,
    UploadModule,
    ChatModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
