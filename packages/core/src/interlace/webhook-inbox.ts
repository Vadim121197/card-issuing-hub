import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Executor } from '../db/client';
import { webhookEvents } from '../db/schema';

export interface InboxEvent {
  source: string;
  /** Provider event id; when absent a content hash is used so retries still dedup. */
  eventId?: string | undefined;
  eventType: string;
  resource: string;
}

export const fallbackEventId = (resource: string): string =>
  `sha256:${createHash('sha256').update(resource).digest('hex')}`;

/** Stores a verified delivery. Returns `duplicate: true` when it was already received. */
export async function recordWebhookEvent(db: Executor, e: InboxEvent): Promise<{ duplicate: boolean; id: string | null }> {
  const eventId = e.eventId && e.eventId.length > 0 ? e.eventId : fallbackEventId(e.resource);
  const [row] = await db
    .insert(webhookEvents)
    .values({ source: e.source, eventId, eventType: e.eventType, resource: e.resource })
    .onConflictDoNothing({ target: [webhookEvents.source, webhookEvents.eventId] })
    .returning({ id: webhookEvents.id });
  return { duplicate: !row, id: row?.id ?? null };
}

export async function getWebhookEvent(db: Executor, source: string, eventId: string) {
  const [row] = await db
    .select()
    .from(webhookEvents)
    .where(and(eq(webhookEvents.source, source), eq(webhookEvents.eventId, eventId)));
  return row ?? null;
}
