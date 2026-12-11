import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response as ExpressResponse } from 'express';
import { ChatService } from './chat.service.js';

@Controller('chat/sessions')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post()
  create() {
    return this.chat.createSession();
  }

  @Get()
  list(@Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.chat.sessions(cursor, limit);
  }

  @Get(':id/messages')
  history(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.chat.messages(id, cursor, limit);
  }

  @Post(':id/messages')
  async message(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: ExpressResponse,
  ) {
    const abort = new AbortController();
    const disconnect = () => {
      if (!res.writableFinished) abort.abort();
    };
    const cleanup = () => {
      req.off('aborted', disconnect);
      res.off('close', disconnect);
    };
    req.once('aborted', disconnect);
    res.once('close', disconnect);
    res.once('finish', cleanup);
    if (req.aborted || res.destroyed) abort.abort();
    try {
      return await this.chat.message(id, body, abort.signal);
    } catch (error) {
      cleanup();
      throw error;
    }
  }
}
