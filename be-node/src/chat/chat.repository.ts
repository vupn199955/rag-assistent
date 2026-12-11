import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.module.js';
import { Prisma } from '../generated/prisma/client.js';
import { metrics } from '../monitoring/metrics.js';
import { StaleGenerationError, type Answer, type Turn } from './chat.types.js';

const sessionSelect = {
  id: true,
  title: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class ChatRepository {
  constructor(private readonly db: PrismaService) {}

  create(id: string) {
    return this.db.chatSession.create({ data: { id }, select: sessionSelect });
  }

  async sessions(cursor: string | undefined, limit: number) {
    let before: { id: string; updatedAt: Date } | undefined;
    if (cursor) {
      try {
        const decoded: unknown = JSON.parse(
          Buffer.from(cursor, 'base64url').toString(),
        );
        if (
          !Array.isArray(decoded) ||
          decoded.length !== 2 ||
          typeof decoded[0] !== 'string' ||
          typeof decoded[1] !== 'string'
        )
          throw new Error();
        before = { updatedAt: new Date(decoded[0]), id: decoded[1] };
        if (
          Number.isNaN(before.updatedAt.getTime()) ||
          !/^[0-9a-f-]{36}$/i.test(before.id)
        )
          throw new Error();
      } catch {
        throw new BadRequestException('Invalid session cursor');
      }
    }
    const rows = await this.db.chatSession.findMany({
      where: before
        ? {
            OR: [
              { updatedAt: { lt: before.updatedAt } },
              { updatedAt: before.updatedAt, id: { lt: before.id } },
            ],
          }
        : {},
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: sessionSelect,
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify([last.updatedAt.toISOString(), last.id]),
            ).toString('base64url')
          : null,
    };
  }

  async messages(sessionId: string, cursor: string | undefined, limit: number) {
    await this.recover(sessionId);
    const session = await this.db.chatSession.findUnique({
      where: { id: sessionId },
      select: { id: true },
    });
    if (!session) throw new NotFoundException('Chat session not found');
    const anchor = cursor
      ? await this.db.chatMessage.findFirst({
          where: { id: cursor, sessionId },
        })
      : null;
    if (cursor && !anchor)
      throw new BadRequestException('Invalid message cursor');
    const rows = await this.db.chatMessage.findMany({
      where: {
        sessionId,
        ...(anchor ? { position: { lt: anchor.position } } : {}),
      },
      orderBy: { position: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.toReversed(),
      nextCursor: rows.length > limit ? page.at(-1)!.id : null,
    };
  }

  private async lock(tx: Prisma.TransactionClient, sessionId: string) {
    await tx.$queryRaw`SELECT "id" FROM "ChatSession" WHERE "id" = ${sessionId}::uuid FOR UPDATE`;
    const session = await tx.chatSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) throw new NotFoundException('Chat session not found');
    return session;
  }

  async claim(
    sessionId: string,
    requestId: string,
    content: string,
    leaseSeconds: number,
  ): Promise<Turn> {
    let recovered = false;
    const turn = await this.db.$transaction(async (tx) => {
      let session = await this.lock(tx, sessionId);
      const now = new Date();
      if (
        session.activeGenerationId &&
        session.leaseExpiresAt &&
        session.leaseExpiresAt <= now
      ) {
        await tx.chatMessage.updateMany({
          where: { id: session.activeGenerationId, status: 'streaming' },
          data: { status: 'interrupted', errorCode: 'LEASE_EXPIRED' },
        });
        session = await tx.chatSession.update({
          where: { id: sessionId },
          data: { activeGenerationId: null, leaseExpiresAt: null },
        });
        recovered = true;
      }
      const duplicate = await tx.chatMessage.findMany({
        where: { sessionId, requestId },
        select: { id: true, role: true },
      });
      if (duplicate.length)
        throw new ConflictException({
          message:
            'This message was already submitted. Reload the session history.',
          code: 'DUPLICATE_MESSAGE',
          userMessageId: duplicate.find((row) => row.role === 'user')?.id,
          assistantMessageId: duplicate.find((row) => row.role === 'assistant')
            ?.id,
        });
      if (session.activeGenerationId)
        throw new ConflictException({
          message: 'An answer is already in progress for this session.',
          code: 'SESSION_BUSY',
          assistantMessageId: session.activeGenerationId,
        });
      const assistantMessageId = randomUUID();
      const userMessageId = randomUUID();
      const history = await this.context(tx, sessionId);
      await tx.chatSession.update({
        where: { id: sessionId },
        data: {
          activeGenerationId: assistantMessageId,
          leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000),
          nextPosition: { increment: 2 },
          ...(session.nextPosition === 0
            ? {
                title: Array.from(content.replace(/\s+/g, ' ').trim())
                  .slice(0, 80)
                  .join(''),
              }
            : {}),
        },
      });
      await tx.chatMessage.createMany({
        data: [
          {
            id: userMessageId,
            sessionId,
            requestId,
            position: session.nextPosition,
            role: 'user',
            content,
            status: 'completed',
          },
          {
            id: assistantMessageId,
            sessionId,
            requestId,
            position: session.nextPosition + 1,
            role: 'assistant',
            status: 'streaming',
          },
        ],
      });
      return {
        sessionId,
        requestId,
        userMessageId,
        assistantMessageId,
        content,
        history,
      };
    });
    if (recovered) metrics.chatRecovered.inc();
    return turn;
  }

  private async context(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<Turn['history']> {
    const answers = await tx.chatMessage.findMany({
      where: { sessionId, role: 'assistant', status: 'completed' },
      orderBy: { position: 'desc' },
      take: 20,
    });
    const users = await tx.chatMessage.findMany({
      where: {
        sessionId,
        role: 'user',
        requestId: { in: answers.map((row) => row.requestId) },
      },
    });
    const pairs: Turn['history'][] = [];
    let remaining = 60_000;
    for (const answer of answers) {
      const question = users.find((row) => row.requestId === answer.requestId);
      if (!question) continue;
      const size = question.content.length + answer.content.length;
      if (size > remaining) break;
      pairs.push([
        { role: 'user', content: question.content },
        { role: 'assistant', content: answer.content },
      ]);
      remaining -= size;
    }
    return pairs.toReversed().flat();
  }

  async checkpoint(turn: Turn, answer: Answer) {
    const result = await this.db.chatMessage.updateMany({
      where: {
        id: turn.assistantMessageId,
        status: 'streaming',
        session: {
          activeGenerationId: turn.assistantMessageId,
          leaseExpiresAt: { gt: new Date() },
        },
      },
      data: {
        content: answer.content,
        sources: answer.sources as unknown as Prisma.InputJsonValue,
      },
    });
    if (result.count !== 1) throw new StaleGenerationError();
  }

  async finish(turn: Turn, answer: Answer) {
    await this.db.$transaction(async (tx) => {
      const session = await this.lock(tx, turn.sessionId);
      if (
        session.activeGenerationId !== turn.assistantMessageId ||
        !session.leaseExpiresAt ||
        session.leaseExpiresAt <= new Date()
      )
        throw new StaleGenerationError();
      await tx.chatMessage.update({
        where: { id: turn.assistantMessageId },
        data: {
          content: answer.content,
          sources: answer.sources as unknown as Prisma.InputJsonValue,
          status: answer.status,
          model: answer.model,
          finishReason: answer.finishReason,
          usage: answer.usage ? { ...answer.usage } : Prisma.DbNull,
          errorCode: answer.errorCode ?? null,
        },
      });
      await tx.chatSession.update({
        where: { id: turn.sessionId },
        data: { activeGenerationId: null, leaseExpiresAt: null },
      });
    });
  }

  async recover(sessionId?: string): Promise<number> {
    const expired = await this.db.chatSession.findMany({
      where: {
        ...(sessionId ? { id: sessionId } : {}),
        activeGenerationId: { not: null },
        leaseExpiresAt: { lte: new Date() },
      },
      select: { id: true },
      take: 100,
    });
    let recovered = 0;
    for (const row of expired) {
      recovered += await this.db.$transaction(async (tx) => {
        const session = await this.lock(tx, row.id);
        if (
          !session.activeGenerationId ||
          !session.leaseExpiresAt ||
          session.leaseExpiresAt > new Date()
        )
          return 0;
        await tx.chatMessage.updateMany({
          where: { id: session.activeGenerationId, status: 'streaming' },
          data: { status: 'interrupted', errorCode: 'LEASE_EXPIRED' },
        });
        await tx.chatSession.update({
          where: { id: row.id },
          data: { activeGenerationId: null, leaseExpiresAt: null },
        });
        return 1;
      });
    }
    if (recovered) metrics.chatRecovered.inc(recovered);
    return recovered;
  }
}
