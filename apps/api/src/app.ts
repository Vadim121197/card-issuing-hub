import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { createDb, runMigrations } from '@hub/core';
import { AppModule, type AppOverrides } from './app.module';
import type { AppConfig } from './config';

export async function createApp(config: AppConfig, overrides: AppOverrides = {}): Promise<INestApplication> {
  if (config.RUN_MIGRATIONS) {
    const h = createDb(config.DATABASE_URL, { max: 1 });
    try {
      await runMigrations(h.db, config.MIGRATIONS_DIR);
    } finally {
      await h.close();
    }
  }
  const app = await NestFactory.create(AppModule.register(config, overrides), { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  return app;
}
