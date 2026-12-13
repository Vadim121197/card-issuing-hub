import { createHash } from 'node:crypto';
import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
  UseInterceptors,
  applyDecorators,
} from '@nestjs/common';
import type { Response } from 'express';
import { and, eq, lt } from 'drizzle-orm';
import { Observable, catchError, defer, from, of, switchMap, tap, throwError } from 'rxjs';
import { schema, type Database } from '@hub/core';
import { AppError } from '../common/errors';
import { DB } from '../tokens';
import type { AuthedRequest } from '../auth/auth';

const HTTP_CODE_METADATA = '__httpCode__'; // Nest's metadata key for @HttpCode()
const DEFAULT_POST_STATUS = 201;
const KEY_RE = /^[\x21-\x7e]{1,255}$/;
/** An in_progress record older than this is considered abandoned (crashed process). */
const LOCK_TTL_MS = 60_000;

type Decision =
  | { kind: 'run'; id: string }
  | { kind: 'replay'; status: number; body: unknown };

/**
 * Idempotency-Key support for POST endpoints (Stripe-style semantics):
 *  - the key is REQUIRED; scope is (distributor, key);
 *  - same key + same request  -> the stored response is replayed (header Idempotent-Replayed: true);
 *  - same key + different request -> 422;
 *  - same key while the first request is still running -> 409;
 *  - failed requests are not stored, so the client can retry with the same key.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(DB) private readonly db: Database) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key || !KEY_RE.test(key)) {
      throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A valid Idempotency-Key header (1-255 printable ASCII chars) is required');
    }
    const principal = req.principal;
    if (!principal) throw new AppError(401, 'UNAUTHORIZED', 'Not authenticated');

    const requestHash = createHash('sha256')
      .update(JSON.stringify([req.method, req.path, principal.merchantId, req.body ?? null]))
      .digest('hex');
    const successStatus =
      (Reflect.getMetadata(HTTP_CODE_METADATA, ctx.getHandler()) as number | undefined) ?? DEFAULT_POST_STATUS;

    return defer(() => from(this.begin(principal.distributorId, key, requestHash))).pipe(
      switchMap((decision) => {
        if (decision.kind === 'replay') {
          res.setHeader('Idempotent-Replayed', 'true');
          res.status(decision.status);
          return of(decision.body);
        }
        return next.handle().pipe(
          switchMap((body) =>
            from(this.complete(decision.id, successStatus, body ?? null)).pipe(switchMap(() => of(body))),
          ),
          catchError((err: unknown) =>
            from(this.release(decision.id)).pipe(switchMap(() => throwError(() => err))),
          ),
        );
      }),
    );
  }

  private async begin(distributorId: string, key: string, requestHash: string): Promise<Decision> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [inserted] = await this.db
        .insert(schema.idempotencyKeys)
        .values({ distributorId, key, requestHash, state: 'in_progress' })
        .onConflictDoNothing()
        .returning({ id: schema.idempotencyKeys.id });
      if (inserted) return { kind: 'run', id: inserted.id };

      const [existing] = await this.db
        .select()
        .from(schema.idempotencyKeys)
        .where(and(eq(schema.idempotencyKeys.distributorId, distributorId), eq(schema.idempotencyKeys.key, key)));
      if (!existing) continue; // released between our insert and select; try again

      if (existing.requestHash !== requestHash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request');
      }
      if (existing.state === 'completed') {
        return { kind: 'replay', status: existing.responseStatus ?? 200, body: existing.responseBody };
      }
      const [taken] = await this.db
        .update(schema.idempotencyKeys)
        .set({ updatedAt: new Date() })
        .where(
          and(
            eq(schema.idempotencyKeys.id, existing.id),
            eq(schema.idempotencyKeys.state, 'in_progress'),
            lt(schema.idempotencyKeys.updatedAt, new Date(Date.now() - LOCK_TTL_MS)),
          ),
        )
        .returning({ id: schema.idempotencyKeys.id });
      if (taken) return { kind: 'run', id: taken.id };
      throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed');
    }
    throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Could not acquire the Idempotency-Key');
  }

  private async complete(id: string, status: number, body: unknown): Promise<void> {
    await this.db
      .update(schema.idempotencyKeys)
      .set({ state: 'completed', responseStatus: status, responseBody: body })
      .where(eq(schema.idempotencyKeys.id, id));
  }

  private async release(id: string): Promise<void> {
    await this.db
      .delete(schema.idempotencyKeys)
      .where(and(eq(schema.idempotencyKeys.id, id), eq(schema.idempotencyKeys.state, 'in_progress')));
  }
}

/** Put on every state-changing POST. */
export const Idempotent = (): MethodDecorator & ClassDecorator =>
  applyDecorators(UseInterceptors(IdempotencyInterceptor));

/** The client's Idempotency-Key (already validated by the interceptor). */
export const idempotencyKeyOf = (req: AuthedRequest): string => req.header('idempotency-key')!;
