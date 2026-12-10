import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxyFactory, Transport } from '@nestjs/microservices';
import { RabbitmqController } from './rabbitmq.controller.js';
import { RabbitmqService, RABBITMQ_CLIENT } from './rabbitmq.service.js';

@Module({
  controllers: [RabbitmqController],
  providers: [
    {
      provide: RABBITMQ_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        ClientProxyFactory.create({
          transport: Transport.RMQ,
          options: {
            urls: [config.getOrThrow<string>('RABBITMQ_URL')],
            queue: config.get<string>('RABBITMQ_QUEUE', 'test_queue'),
            queueOptions: { durable: true, autoDelete: false },
            persistent: true,
            socketOptions: { connectionOptions: { timeout: 5000 } },
          },
        }),
    },
    RabbitmqService,
  ],
})
export class RabbitmqModule {}
