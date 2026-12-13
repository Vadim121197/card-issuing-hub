import {
  ArgumentsHost,
  Catch,
  HttpException,
  Logger,
  type ExceptionFilter,
  type PipeTransform,
} from '@nestjs/common';
import type { Response } from 'express';
import { ZodError, type ZodType } from 'zod';
import { InvalidKybTransitionError } from '@hub/core';

/** Business error with a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    /** Extra response headers, e.g. Retry-After on a 429. */
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what: string): AppError => new AppError(404, 'NOT_FOUND', `${what} not found`);

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Every error leaves the API as `{ error: { code, message, details? } }`. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toResponse(exception);
    if (status >= 500) this.logger.error(exception);
    if (exception instanceof AppError && exception.headers) {
      for (const [name, value] of Object.entries(exception.headers)) res.setHeader(name, value);
    }
    res.status(status).json(body);
  }

  private toResponse(e: unknown): { status: number; body: ErrorBody } {
    if (e instanceof AppError) {
      return { status: e.status, body: { error: { code: e.code, message: e.message, details: e.details } } };
    }
    if (e instanceof InvalidKybTransitionError) {
      return { status: 409, body: { error: { code: 'KYB_INVALID_STATE', message: e.message } } };
    }
    if (e instanceof ZodError) {
      return { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'Invalid request', details: e.issues } } };
    }
    if (e instanceof HttpException) {
      const status = e.getStatus();
      const code = status === 404 ? 'NOT_FOUND' : status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : 'HTTP_ERROR';
      return { status, body: { error: { code, message: e.message } } };
    }
    return { status: 500, body: { error: { code: 'INTERNAL', message: 'Internal server error' } } };
  }
}

export class ZodPipe<T extends ZodType> implements PipeTransform {
  constructor(private readonly schema: T) {}
  transform(value: unknown): unknown {
    return this.schema.parse(value);
  }
}
