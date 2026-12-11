export interface Source {
  id: string;
  documentId: string;
  filename: string;
  page: number;
  chunkIndex: number;
  excerpt: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface Turn {
  sessionId: string;
  requestId: string;
  userMessageId: string;
  assistantMessageId: string;
  content: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface Answer {
  content: string;
  sources: Source[];
  model?: string;
  finishReason?: string;
  usage: Usage | null;
  status: 'completed' | 'failed' | 'interrupted';
  errorCode?: string;
}

export class ChatStreamError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class StaleGenerationError extends Error {}
