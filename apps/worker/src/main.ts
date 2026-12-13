import IORedis from 'ioredis';
import { Queue, Worker, type Job } from 'bullmq';
import pino from 'pino';
import { z } from 'zod';
import { InterlaceClient } from '@hub/interlace-sdk';
import { JOBS, QUEUES, createDb, syncCaseJobId, syncCaseJobSchema } from '@hub/core';
import { listSubmittedCaseIds, syncKybCase } from './sync';

const env = z
  .object({
    DATABASE_URL: z.string(),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    INTERLACE_BASE_URL: z.string().default('http://localhost:4010'),
    INTERLACE_ACCESS_TOKEN: z.string(),
    RECONCILE_EVERY_MS: z.coerce.number().default(5000),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);

const logger = pino({ level: env.LOG_LEVEL, name: 'worker' });
const { db, close: closeDb } = createDb(env.DATABASE_URL);
const interlace = new InterlaceClient({ baseUrl: env.INTERLACE_BASE_URL, accessToken: env.INTERLACE_ACCESS_TOKEN });
const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

const queue = new Queue(QUEUES.kybSync, {
  connection,
  defaultJobOptions: {
    attempts: 8,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: { age: 7 * 24 * 3600 },
  },
});

async function process_(job: Job): Promise<unknown> {
  if (job.name === JOBS.reconcile) {
    const ids = await listSubmittedCaseIds(db);
    // jobId dedupes: a case already queued/active is not enqueued twice.
    await Promise.all(ids.map((caseId) => queue.add(JOBS.syncCase, { caseId }, { jobId: syncCaseJobId(caseId) })));
    return { enqueued: ids.length };
  }
  if (job.name === JOBS.syncCase) {
    const { caseId } = syncCaseJobSchema.parse(job.data);
    return syncKybCase({ db, interlace, logger }, caseId);
  }
  throw new Error(`Unknown job ${job.name}`);
}

const worker = new Worker(QUEUES.kybSync, process_, { connection, concurrency: 5 });
worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, err: err.message }, 'job failed'));
worker.on('error', (err) => logger.error({ err: err.message }, 'worker error'));

async function main(): Promise<void> {
  await queue.upsertJobScheduler('kyb-reconcile', { every: env.RECONCILE_EVERY_MS }, { name: JOBS.reconcile });
  logger.info('worker started');

  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    await worker.close();
    await queue.close();
    await closeDb();
    connection.disconnect();
    process.exit(0);
  }
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err: unknown) => {
  logger.error({ err }, 'fatal');
  process.exit(1);
});
