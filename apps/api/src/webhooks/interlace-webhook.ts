import { Body, Controller, HttpCode, Inject, Logger, Post, Req } from '@nestjs/common';
import { recordWebhookEvent, type Database } from '@hub/core';
import { resourceToSign, verifyWebhookSignature, webhookEventSchema, webhookEventType } from '@hub/interlace-sdk';
import { Public, type AuthedRequest } from '../auth/auth';
import { AppError } from '../common/errors';
import type { AppConfig } from '../config';
import { clientIp, tooManyRequests, type RateLimiter } from '../security/rate-limit';
import { CONFIG, DB, RATE_LIMITER } from '../tokens';

const SOURCE = 'interlace';
const ALERT_WINDOW_MS = 5 * 60_000;
const ALERT_THRESHOLD = 5;

/** Strips anything but a short, harmless token before an untrusted value reaches a log line. */
const safe = (v: unknown): string => String(v ?? '').replace(/[^\w.:-]/g, '').slice(0, 64);

/**
 * Receives Interlace webhooks. Order matters: authenticate first (a forged event must never touch
 * the database), persist to the inbox, THEN acknowledge. Processing happens later from the inbox,
 * so a crash after the 200 cannot lose an event and Interlace's retries are deduplicated.
 */
@Controller('webhooks')
export class InterlaceWebhookController {
  private readonly log = new Logger('InterlaceWebhook');

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Database,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  @Public()
  @Post('interlace')
  @HttpCode(200)
  async receive(@Req() req: AuthedRequest, @Body() body: unknown): Promise<{ received: true; ignored?: true }> {
    const secrets = [this.config.INTERLACE_WEBHOOK_SECRET, ...this.config.INTERLACE_WEBHOOK_SECRETS_PREVIOUS].filter(
      (s): s is string => !!s,
    );
    // Fail closed: without a secret every delivery would be unauthenticated. 503 makes Interlace retry.
    if (secrets.length === 0) throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Webhook secret is not configured');

    const ip = clientIp(req);
    const failures = await this.limiter.peek(`whfail:${ip}`);
    if (failures.count >= this.config.AUTH_FAIL_PER_15MIN) throw tooManyRequests(failures.resetInMs);

    const parsed = webhookEventSchema.safeParse(body);
    const event = parsed.success ? parsed.data : null;
    const resource = event ? resourceToSign(event) : null;
    const signature = req.header('signature') ?? '';

    if (!event || resource === null || !verifyWebhookSignature(resource, signature, secrets)) {
      await this.rejected(ip, event?.id);
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or invalid');
    }

    if (event.apiVersion !== undefined && event.apiVersion !== 'v3') {
      this.log.warn(`ignoring webhook with apiVersion=${safe(event.apiVersion)}`);
      return { received: true, ignored: true };
    }

    await recordWebhookEvent(this.db, {
      source: SOURCE,
      eventId: event.id === undefined ? undefined : String(event.id),
      eventType: webhookEventType(event) ?? 'UNKNOWN',
      resource,
    });
    return { received: true };
  }

  /** Counts failures per IP (lockout) and raises one alert per window when they spike. */
  private async rejected(ip: string, eventId: unknown): Promise<void> {
    await this.limiter.hit(`whfail:${ip}`, 15 * 60_000);
    const { count } = await this.limiter.hit('whfail:global', ALERT_WINDOW_MS);
    this.log.warn(`rejected webhook with bad signature (id=${safe(eventId)})`);
    if (count === ALERT_THRESHOLD) {
      this.log.error(
        `ALERT: ${ALERT_THRESHOLD} rejected webhook signatures within ${ALERT_WINDOW_MS / 60_000} min: wrong secret, or someone is probing the endpoint`,
      );
    }
  }
}
