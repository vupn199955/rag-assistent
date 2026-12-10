import { Module } from '@nestjs/common';
import { OutboxModule, OutboxStorage } from '@nestjs/outbox';
import { fromPrisma, PostgresOutboxStore } from '@nestjs/outbox/postgres';
import { PrismaModule, PrismaService } from '../database/prisma.module.js';
import { UploadEventTransport } from './upload-event.transport.js';

export const DOCUMENT_UPLOADED = 'document.uploaded';

@Module({
  imports: [
    PrismaModule,
    OutboxModule.forRoot({
      transports: { uploads: UploadEventTransport },
      route: () => 'uploads',
      relay: { pollInterval: '1s', publishTimeout: '5s' },
    }),
  ],
  providers: [
    {
      provide: PostgresOutboxStore,
      inject: [PrismaService, OutboxStorage],
      useFactory: (db: PrismaService, storage: OutboxStorage) =>
        new PostgresOutboxStore(
          { executor: fromPrisma(db), migrate: false },
          storage,
        ),
    },
  ],
})
export class UploadEventsModule {}
