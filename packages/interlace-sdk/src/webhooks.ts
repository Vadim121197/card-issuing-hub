import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Interlace webhook signature: Base64( HMAC-SHA256( clientSecret, resource ) ), sent in the
 * `Signature` header, where `resource` is the string carried in the event body.
 *
 * ASSUMPTION (verify in the sandbox): `resource` arrives as a JSON-encoded STRING, so the bytes
 * that were signed are exactly the bytes we receive. If it ever arrives as a nested object, we
 * verify over JSON.stringify(object), which can differ byte-for-byte from what was signed. That
 * can only cause false rejections, never a false acceptance.
 */
export const webhookEventSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    eventType: z.string().optional(),
    businessType: z.string().optional(),
    apiVersion: z.string().optional(),
    resource: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  })
  .loose();
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

/** The exact string the signature is computed over, or null when the event has no resource. */
export function resourceToSign(event: WebhookEvent): string | null {
  if (event.resource === undefined) return null;
  return typeof event.resource === 'string' ? event.resource : JSON.stringify(event.resource);
}

export const webhookEventType = (event: WebhookEvent): string | undefined => event.eventType ?? event.businessType;

export function signWebhookResource(resource: string, secret: string): string {
  return createHmac('sha256', secret).update(resource, 'utf8').digest('base64');
}

/**
 * Constant-time check against one or more secrets (several during a secret rotation).
 * Every secret is always evaluated, so timing does not reveal which one matched.
 */
export function verifyWebhookSignature(resource: string, signature: string, secrets: readonly string[]): boolean {
  const given = Buffer.from(signature, 'base64');
  let ok = false;
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(resource, 'utf8').digest();
    if (given.length === expected.length && timingSafeEqual(given, expected)) ok = true;
  }
  return ok;
}
