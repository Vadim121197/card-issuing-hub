import {
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Post,
  HttpCode,
  Req,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import { LoggerModule } from 'nestjs-pino';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { JOBS, QUEUES, createDb, createInterlaceClient, syncCaseJobId, type Database, type DbHandle } from '@hub/core';
import { AuthGuard, AuthService, Public, type AuthedRequest } from './auth/auth';
import { AllExceptionsFilter, AppError } from './common/errors';
import type { AppConfig } from './config';
import { IdempotencyInterceptor } from './idempotency/idempotency';
import { KybController, KybService } from './kyb/kyb';
import { buildOpenApiDocument } from './openapi';
import { MerchantsController, MerchantsService } from './tenancy/tenancy';
import { CONFIG, DB, INTERLACE, KYB_QUEUE, RATE_LIMITER, type InterlacePort, type KybQueuePort } from './tokens';
import { MemoryRateLimiter, RateLimitGuard } from './security/rate-limit';
import { InterlaceWebhookController } from './webhooks/interlace-webhook';
import { WalletsController, WalletsService } from './wallets/wallets';

@Controller()
class SystemController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Public()
  @Get('health')
  async health() {
    await this.db.execute(sql`select 1`);
    return { status: 'ok' };
  }

  @Public()
  @Get('openapi.json')
  openapi() {
    return buildOpenApiDocument();
  }

  /** API key -> short-lived JWT. The key is passed in the x-api-key header. */
  @Public()
  @Post('auth/token')
  @HttpCode(200)
  async token(@Req() req: AuthedRequest) {
    // Only an API key may mint a JWT; a JWT must not be able to renew itself forever.
    if (!req.header('x-api-key')) throw new AppError(401, 'UNAUTHORIZED', 'x-api-key header is required');
    const principal = await this.auth.authenticate(req); // shares the failed-login lockout
    const { accessToken, expiresIn } = await this.auth.issueJwt(principal);
    return { accessToken, tokenType: 'Bearer', expiresIn };
  }
}

/** Closes pools/connections we own when the app shuts down. */
@Injectable()
class Lifecycle implements OnApplicationShutdown {
  constructor(@Inject('CLOSERS') private readonly closers: (() => Promise<unknown>)[]) {}
  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.closers.map((c) => c()));
  }
}

export interface AppOverrides {
  interlace?: InterlacePort;
  kybQueue?: KybQueuePort;
}

function bullKybQueue(redisUrl: string): { port: KybQueuePort; close: () => Promise<void> } {
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
  const queue = new Queue(QUEUES.kybSync, { connection });
  return {
    port: {
      enqueueSync: async (caseId) => {
        await queue.add(JOBS.syncCase, { caseId }, { jobId: syncCaseJobId(caseId), removeOnComplete: true });
      },
    },
    close: async () => {
      await queue.close();
      connection.disconnect();
    },
  };
}

@Module({})
export class AppModule {
  static register(config: AppConfig, overrides: AppOverrides = {}): DynamicModule {
    const handle: DbHandle = createDb(config.DATABASE_URL);
    const closers: (() => Promise<unknown>)[] = [handle.close];
    let kybQueue = overrides.kybQueue;
    if (!kybQueue) {
      const q = bullKybQueue(config.REDIS_URL);
      kybQueue = q.port;
      closers.push(q.close);
    }
    const interlace: InterlacePort =
      overrides.interlace ??
      createInterlaceClient({
        baseUrl: config.INTERLACE_BASE_URL,
        db: handle.db,
        ...(config.INTERLACE_CLIENT_ID && config.INTERLACE_CLIENT_SECRET
          ? { oauth: { clientId: config.INTERLACE_CLIENT_ID, clientSecret: config.INTERLACE_CLIENT_SECRET } }
          : { accessToken: config.INTERLACE_ACCESS_TOKEN! }),
      });

    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: config.LOG_LEVEL,
            redact: ['req.headers.authorization', 'req.headers["x-api-key"]'],
            customProps: (req) => ({ principal: (req as AuthedRequest).principal?.keyId }),
          },
        }),
      ],
      controllers: [SystemController, MerchantsController, KybController, WalletsController, InterlaceWebhookController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: DB, useValue: handle.db },
        { provide: INTERLACE, useValue: interlace },
        { provide: KYB_QUEUE, useValue: kybQueue },
        { provide: 'CLOSERS', useValue: closers },
        Lifecycle,
        AuthService,
        MerchantsService,
        KybService,
        WalletsService,
        IdempotencyInterceptor,
        { provide: RATE_LIMITER, useFactory: () => new MemoryRateLimiter() },
        // Guards run in this order: per-IP budget first, then authentication + RBAC.
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    };
  }
}
