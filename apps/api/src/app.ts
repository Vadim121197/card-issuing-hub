import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { FieldCipher, configureFieldCipher, createDb, runMigrations } from '@hub/core';
import { AppModule, type AppOverrides } from './app.module';
import type { AppConfig } from './config';

export async function createApp(config: AppConfig, overrides: AppOverrides = {}): Promise<NestExpressApplication> {
  // Must happen before any query touches an encrypted column. Throws on a malformed key.
  configureFieldCipher(new FieldCipher(config.DATA_ENCRYPTION_KEY, config.DATA_ENCRYPTION_KEYS_PREVIOUS));

  if (config.RUN_MIGRATIONS) {
    const h = createDb(config.DATABASE_URL, { max: 1 });
    try {
      await runMigrations(h.db, config.MIGRATIONS_DIR);
    } finally {
      await h.close();
    }
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config, overrides), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));

  // Security headers (nosniff, frameguard, HSTS, no x-powered-by, ...).
  app.use(helmet());
  // Behind a reverse proxy, trust exactly N hops so req.ip (used for rate limits) is the client.
  if (config.TRUST_PROXY > 0) app.set('trust proxy', config.TRUST_PROXY);
  // CORS is closed unless origins are listed explicitly. This is a server-to-server API.
  if (config.CORS_ORIGINS.length > 0) {
    app.enableCors({
      origin: config.CORS_ORIGINS,
      methods: ['GET', 'POST', 'PUT'],
      allowedHeaders: ['content-type', 'authorization', 'x-api-key', 'idempotency-key'],
      exposedHeaders: ['Idempotent-Replayed', 'Retry-After'],
      maxAge: 600,
    });
  }
  app.useBodyParser('json', { limit: '100kb' });
  app.enableShutdownHooks();
  return app;
}
