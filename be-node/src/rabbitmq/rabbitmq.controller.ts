import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
} from '@nestjs/common';
import { RabbitmqService } from './rabbitmq.service.js';

@Controller('rabbitmq')
export class RabbitmqController {
  constructor(private readonly rabbitmq: RabbitmqService) {}

  @Post('test')
  @HttpCode(202)
  publish(@Body() body: unknown) {
    if (
      typeof body !== 'object' ||
      body === null ||
      !('message' in body) ||
      typeof body.message !== 'string' ||
      body.message.trim().length === 0 ||
      body.message.length > 4096
    ) {
      throw new BadRequestException(
        'message must be nonempty text of at most 4096 characters',
      );
    }
    return this.rabbitmq.publish(body.message);
  }
}
