/**
 * Creates a distributor and its first distributor_admin API key (there is no public
 * endpoint for this on purpose: the root of trust is whoever has database access).
 *
 *   DATABASE_URL=... pnpm bootstrap "Acme Distribution"
 */
import { schema, createDb } from '@hub/core';
import { generateApiKey } from '../auth/auth';

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  const name = process.argv[2] ?? 'Default Distributor';
  if (!url) throw new Error('DATABASE_URL is required');

  const handle = createDb(url, { max: 1 });
  try {
    const result = await handle.db.transaction(async (tx) => {
      const [distributor] = await tx.insert(schema.distributors).values({ name }).returning();
      const key = generateApiKey();
      await tx.insert(schema.apiKeys).values({
        distributorId: distributor!.id,
        merchantId: null,
        name: 'bootstrap admin',
        role: 'distributor_admin',
        prefix: key.prefix,
        secretHash: key.secretHash,
      });
      return { distributorId: distributor!.id, apiKey: key.plaintext };
    });
    console.log(JSON.stringify(result, null, 2));
    console.error('Store the apiKey now: it is not recoverable.');
  } finally {
    await handle.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
