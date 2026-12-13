import { describe, expect, it } from 'vitest';
import { resourceToSign, signWebhookResource, verifyWebhookSignature, webhookEventSchema } from '../src';

const secret = 's3cret-value';
const resource = JSON.stringify({ id: 'x1', accountId: 'a1', status: 'PASSED' });

describe('webhook signature', () => {
  it('accepts a correct signature', () => {
    expect(verifyWebhookSignature(resource, signWebhookResource(resource, secret), [secret])).toBe(true);
  });

  it('rejects a tampered resource, a wrong secret and garbage', () => {
    const sig = signWebhookResource(resource, secret);
    expect(verifyWebhookSignature(resource + ' ', sig, [secret])).toBe(false);
    expect(verifyWebhookSignature(resource, sig, ['other'])).toBe(false);
    expect(verifyWebhookSignature(resource, 'not-base64!!', [secret])).toBe(false);
    expect(verifyWebhookSignature(resource, '', [secret])).toBe(false);
    expect(verifyWebhookSignature(resource, sig, [])).toBe(false);
  });

  it('accepts either secret during a rotation', () => {
    const sig = signWebhookResource(resource, 'old-secret');
    expect(verifyWebhookSignature(resource, sig, ['new-secret', 'old-secret'])).toBe(true);
  });

  it('signs a string resource as-is and an object resource by its JSON', () => {
    expect(resourceToSign(webhookEventSchema.parse({ resource }))).toBe(resource);
    expect(resourceToSign(webhookEventSchema.parse({ resource: { a: 1 } }))).toBe('{"a":1}');
    expect(resourceToSign(webhookEventSchema.parse({}))).toBeNull();
  });
});
