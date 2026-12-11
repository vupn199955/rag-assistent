import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.module.js';
import { ChatRepository } from './chat.repository.js';
import { StaleGenerationError, type Answer } from './chat.types.js';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Chat repository with isolated PostgreSQL schema', () => {
  let db: PrismaService;
  let admin: PrismaService;
  let repository: ChatRepository;
  const schema = `chat_test_${randomUUID().replaceAll('-', '')}`;
  const answer: Answer = {
    content: 'Grounded answer [S1]',
    sources: [],
    status: 'completed',
    model: 'test',
    usage: null,
    finishReason: 'stop',
  };

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (!url.pathname.slice(1).endsWith('_test'))
      throw new Error('TEST_DATABASE_URL must target a database named *_test');
    url.searchParams.delete('schema');
    url.searchParams.delete('options');
    admin = new PrismaService(
      new ConfigService({ DATABASE_URL: url.toString() }),
    );
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set('options', `-c search_path=${schema}`);
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url.toString() }, { schema }),
    }) as PrismaService;
    const migration = await readFile(
      new URL(
        '../../prisma/migrations/20261211000100_chat_history/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    for (const statement of migration
      .replace(/--[^\n]*/g, '')
      .split(';')
      .map((sql) => sql.trim())
      .filter(Boolean))
      await db.$executeRawUnsafe(statement);
    repository = new ChatRepository(db);
  });

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(
        `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
      );
      await admin.$disconnect();
    }
  });

  it('serializes concurrent sends and keeps just one user/assistant pair', async () => {
    const session = await repository.create(randomUUID());
    const results = await Promise.allSettled([
      repository.claim(session.id, randomUUID(), 'First', 210),
      repository.claim(session.id, randomUUID(), 'Second', 210),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ConflictException);
    expect(
      await db.chatMessage.count({ where: { sessionId: session.id } }),
    ).toBe(2);
  });

  it('deduplicates retries and returns existing message identifiers', async () => {
    const session = await repository.create(randomUUID());
    const requestId = randomUUID();
    const turn = await repository.claim(session.id, requestId, 'Question', 210);
    await repository.finish(turn, answer);
    try {
      await repository.claim(session.id, requestId, 'Question', 210);
      throw new Error('Expected a duplicate conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'DUPLICATE_MESSAGE',
        assistantMessageId: turn.assistantMessageId,
        userMessageId: turn.userMessageId,
      });
    }
    expect(
      await db.chatMessage.count({ where: { sessionId: session.id } }),
    ).toBe(2);
  });

  it('rolls back the claim and user insert if the assistant insert fails', async () => {
    const session = await repository.create(randomUUID());
    await db.$executeRawUnsafe(
      `CREATE FUNCTION reject_answer() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.role = ''assistant'' THEN RAISE EXCEPTION ''test rejection''; END IF; RETURN NEW; END'`,
    );
    await db.$executeRawUnsafe(
      `CREATE TRIGGER reject_answer BEFORE INSERT ON "ChatMessage" FOR EACH ROW EXECUTE FUNCTION reject_answer()`,
    );
    try {
      await expect(
        repository.claim(session.id, randomUUID(), 'Question', 210),
      ).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER reject_answer ON "ChatMessage"');
      await db.$executeRawUnsafe('DROP FUNCTION reject_answer()');
    }
    expect(
      await db.chatMessage.count({ where: { sessionId: session.id } }),
    ).toBe(0);
    expect(
      await db.chatSession.findUnique({ where: { id: session.id } }),
    ).toMatchObject({ activeGenerationId: null, nextPosition: 0 });
  });

  it('retains checkpointed partial text, recovers an expired lease and fences the old writer', async () => {
    const session = await repository.create(randomUUID());
    const turn = await repository.claim(
      session.id,
      randomUUID(),
      'Question',
      210,
    );
    await repository.checkpoint(turn, {
      ...answer,
      content: 'Partial content',
    });
    await db.chatSession.update({
      where: { id: session.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await repository.recover(session.id)).toBe(1);
    const next = await repository.claim(
      session.id,
      randomUUID(),
      'New question',
      210,
    );
    await expect(repository.finish(turn, answer)).rejects.toBeInstanceOf(
      StaleGenerationError,
    );
    expect(
      await db.chatMessage.findUnique({
        where: { id: turn.assistantMessageId },
      }),
    ).toMatchObject({
      content: 'Partial content',
      status: 'interrupted',
      errorCode: 'LEASE_EXPIRED',
    });
    expect(next.history).toEqual([]);
    expect(
      (await db.chatSession.findUnique({ where: { id: session.id } }))
        ?.activeGenerationId,
    ).toBe(next.assistantMessageId);
  });

  it('includes completed pairs in order and excludes interrupted/failed turns', async () => {
    const session = await repository.create(randomUUID());
    for (const [question, status] of [
      ['Successful question', 'completed'],
      ['Failed question', 'failed'],
      ['Stopped question', 'interrupted'],
    ] as const) {
      const turn = await repository.claim(
        session.id,
        randomUUID(),
        question,
        210,
      );
      await repository.finish(turn, { ...answer, status });
    }
    const next = await repository.claim(
      session.id,
      randomUUID(),
      'Follow-up',
      210,
    );
    expect(next.history).toEqual([
      { role: 'user', content: 'Successful question' },
      { role: 'assistant', content: answer.content },
    ]);
  });

  it('paginates history backwards with chronological pages and lists sessions', async () => {
    const session = await repository.create(randomUUID());
    for (let index = 0; index < 3; index++) {
      const turn = await repository.claim(
        session.id,
        randomUUID(),
        `Question ${index}`,
        210,
      );
      await repository.finish(turn, answer);
    }
    const first = await repository.messages(session.id, undefined, 3);
    expect(first.items.map((row) => row.position)).toEqual([3, 4, 5]);
    const second = await repository.messages(session.id, first.nextCursor!, 3);
    expect(second.items.map((row) => row.position)).toEqual([0, 1, 2]);
    expect(second.nextCursor).toBeNull();
    expect((await repository.sessions(undefined, 1)).items).toHaveLength(1);
  });
});
