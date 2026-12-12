import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface.js';

export function corsOptions(origins = process.env.CORS_ORIGINS): CorsOptions {
  return {
    credentials: true,
    origin: (origins ?? 'http://localhost:3000,http://127.0.0.1:3000')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
}
