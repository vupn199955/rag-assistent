import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { RabbitmqModule } from './rabbitmq/rabbitmq.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { UploadModule } from './upload/upload.module.js';
import { UploadEventsModule } from './upload/upload-events.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../.env'] }),
    RabbitmqModule,
    UploadEventsModule,
    UploadModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
