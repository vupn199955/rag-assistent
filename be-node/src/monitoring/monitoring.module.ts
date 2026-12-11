import {
  Controller,
  Get,
  Module,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { metrics } from './metrics.js';

@Controller('metrics')
class MetricsController {
  @Get()
  async getMetrics() {
    return new Response(await metrics.registry.metrics(), {
      headers: {
        'Content-Type': metrics.registry.contentType,
        'Cache-Control': 'no-store',
      },
    });
  }
}

@Module({ controllers: [MetricsController] })
export class MonitoringModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(metrics.middleware).forRoutes('{*path}');
  }
}
