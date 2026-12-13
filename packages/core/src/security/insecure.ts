/**
 * Documented development values. They are public (they live in the repo), so a production
 * process must refuse to start with any of them.
 */
export const DEV_DATA_ENCRYPTION_KEY = Buffer.from('dev-only-data-key-dev-only-key!!').toString('base64');

const INSECURE_FRAGMENTS = ['dev-only', 'change-me', 'mock-access-token'] as const;

/** Names of the settings whose value is a known development placeholder. */
export function findInsecureValues(values: Record<string, string | undefined>): string[] {
  return Object.entries(values)
    .filter(([, v]) => {
      if (!v) return false;
      return v === DEV_DATA_ENCRYPTION_KEY || INSECURE_FRAGMENTS.some((f) => v.includes(f));
    })
    .map(([name]) => name);
}

/** localhost and mock hosts are fine in development and never in production. */
export function isLocalOrMockUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.includes('mock');
  } catch {
    return false;
  }
}
