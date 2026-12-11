CREATE TYPE "ChatRole" AS ENUM ('user', 'assistant');
CREATE TYPE "ChatMessageStatus" AS ENUM ('streaming', 'completed', 'failed', 'interrupted');

CREATE TABLE "ChatSession" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'New chat',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextPosition" INTEGER NOT NULL DEFAULT 0,
    "activeGenerationId" UUID,
    "leaseExpiresAt" TIMESTAMP(3),
    CONSTRAINT "ChatSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ChatMessage" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "role" "ChatRole" NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "status" "ChatMessageStatus" NOT NULL DEFAULT 'completed',
    "sources" JSONB NOT NULL DEFAULT '[]',
    "model" TEXT,
    "finishReason" TEXT,
    "usage" JSONB,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChatMessage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ChatMessage_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ChatSession"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ChatSession_updatedAt_id_idx" ON "ChatSession"("updatedAt", "id");
CREATE INDEX "ChatSession_leaseExpiresAt_idx" ON "ChatSession"("leaseExpiresAt");
CREATE UNIQUE INDEX "ChatMessage_sessionId_position_key" ON "ChatMessage"("sessionId", "position");
CREATE UNIQUE INDEX "ChatMessage_sessionId_requestId_role_key" ON "ChatMessage"("sessionId", "requestId", "role");
CREATE INDEX "ChatMessage_sessionId_role_status_position_idx" ON "ChatMessage"("sessionId", "role", "status", "position");
-- The session claim serializes acquisition; this constraint also protects manual writers.
CREATE UNIQUE INDEX "ChatMessage_one_streaming_answer" ON "ChatMessage"("sessionId") WHERE "role" = 'assistant' AND "status" = 'streaming';
