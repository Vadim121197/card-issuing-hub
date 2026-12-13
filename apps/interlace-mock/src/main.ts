import { z } from 'zod';
import { buildMockServer } from './server';

const env = z
  .object({
    PORT: z.coerce.number().default(4010),
    MOCK_ACCESS_TOKEN: z.string().default('mock-access-token'),
    MOCK_KYB_DELAY_MS: z.coerce.number().default(3000),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);

const app = buildMockServer({
  accessToken: env.MOCK_ACCESS_TOKEN,
  kybDecisionDelayMs: env.MOCK_KYB_DELAY_MS,
  logger: { level: env.LOG_LEVEL },
});

app.listen({ port: env.PORT, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void app.close().then(() => process.exit(0)));
}
