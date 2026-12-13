/** Interlace answered, but with an error envelope or a non-2xx status. */
export class InterlaceApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    readonly apiMessage: string,
  ) {
    super(`Interlace API error ${httpStatus} [${code}]: ${apiMessage}`);
    this.name = 'InterlaceApiError';
  }

  /** 5xx and 429 may succeed on retry; other 4xx are permanent for the same payload. */
  get retryable(): boolean {
    return this.httpStatus >= 500 || this.httpStatus === 429;
  }
}

/** Could not get a response at all (DNS, connection reset, timeout). Outcome is unknown. */
export class InterlaceNetworkError extends Error {
  readonly retryable = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InterlaceNetworkError';
  }
}

/** Response did not match the contract we expect. */
export class InterlaceProtocolError extends Error {
  readonly retryable = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InterlaceProtocolError';
  }
}

export type InterlaceError = InterlaceApiError | InterlaceNetworkError | InterlaceProtocolError;

export function isRetryableInterlaceError(err: unknown): boolean {
  return (
    (err instanceof InterlaceApiError ||
      err instanceof InterlaceNetworkError ||
      err instanceof InterlaceProtocolError) &&
    err.retryable
  );
}
