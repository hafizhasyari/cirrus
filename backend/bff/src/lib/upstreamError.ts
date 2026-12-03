// A failure talking to another Cirrus service (rbac, aggregator, auth). The
// `message` is operator detail (upstream status, cause) and only ever goes
// to the log; clients get the fixed, safe text for `code` from
// UPSTREAM_PUBLIC_MESSAGES via server.ts's error handler. This keeps an
// upstream outage from surfacing as a generic INTERNAL_ERROR (looks like a
// bff bug) or as an upstream's internal plumbing text (e.g. rbac's
// "missing or invalid X-Internal-Secret") in a user's toast.
export type UpstreamCode = 'SERVICE_UNAVAILABLE' | 'UPSTREAM_TIMEOUT' | 'UPSTREAM_ERROR';

export const UPSTREAM_PUBLIC_MESSAGES: Record<UpstreamCode, string> = {
  SERVICE_UNAVAILABLE: 'Cirrus is temporarily unavailable. Try again in a moment.',
  UPSTREAM_TIMEOUT: 'Cirrus took too long to respond. Try again in a moment.',
  UPSTREAM_ERROR: 'Cirrus is having trouble right now. Try again in a moment.',
};

const STATUS_BY_CODE: Record<UpstreamCode, number> = {
  SERVICE_UNAVAILABLE: 503,
  UPSTREAM_TIMEOUT: 504,
  UPSTREAM_ERROR: 502,
};

export class UpstreamError extends Error {
  readonly statusCode: number;
  readonly code: UpstreamCode;

  constructor(code: UpstreamCode, detail: string, options?: { cause?: unknown }) {
    super(detail, options);
    this.name = 'UpstreamError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}

/** Wraps a thrown fetch() (never got a response) into an UpstreamError:
 * a timeout is UPSTREAM_TIMEOUT, anything else (DNS, ECONNREFUSED) means
 * the service is unreachable. */
export function fromFetchFailure(service: string, err: unknown): UpstreamError {
  const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
  return isTimeout
    ? new UpstreamError('UPSTREAM_TIMEOUT', `${service} timed out`, { cause: err })
    : new UpstreamError('SERVICE_UNAVAILABLE', `${service} unreachable`, { cause: err });
}

/** For a non-OK upstream response that isn't a user-facing domain error. */
export function fromBadStatus(service: string, status: number): UpstreamError {
  return new UpstreamError('UPSTREAM_ERROR', `${service} responded ${status}`);
}

/** Decides whether an rbac response on a passthrough route can be relayed
 * to the browser as-is. rbac's own 4xx domain errors (VALIDATION_ERROR,
 * NOT_FOUND, CONFLICT, LAST_ADMIN, ...) are written for users and pass
 * through. A 401 can only mean bff's internal secret was rejected (bff does
 * all user auth itself), and 429/5xx are rbac's own trouble — none of those
 * are the user's fault, so they become an UpstreamError instead. */
export function isRelayableRbacStatus(status: number): boolean {
  return status < 400 || (status < 500 && status !== 401 && status !== 429);
}
