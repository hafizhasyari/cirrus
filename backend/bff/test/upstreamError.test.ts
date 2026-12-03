import { describe, expect, it } from 'vitest';
import { fromFetchFailure, isRelayableRbacStatus } from '../src/lib/upstreamError.js';

describe('isRelayableRbacStatus', () => {
  it("relays rbac's user-facing outcomes and domain 4xx errors", () => {
    for (const status of [200, 201, 204, 400, 404, 409]) expect(isRelayableRbacStatus(status)).toBe(true);
  });

  it("refuses to relay statuses that are rbac's or bff's own fault", () => {
    // 401 = bff's internal secret rejected; 429 = rbac throttling bff; 5xx = rbac broken.
    for (const status of [401, 429, 500, 502, 503]) expect(isRelayableRbacStatus(status)).toBe(false);
  });
});

describe('fromFetchFailure', () => {
  it('maps an AbortSignal.timeout abort to UPSTREAM_TIMEOUT (504)', () => {
    const err = fromFetchFailure('rbac', new DOMException('timed out', 'TimeoutError'));
    expect(err.code).toBe('UPSTREAM_TIMEOUT');
    expect(err.statusCode).toBe(504);
  });

  it('maps a connection failure to SERVICE_UNAVAILABLE (503)', () => {
    const err = fromFetchFailure('rbac', new TypeError('fetch failed'));
    expect(err.code).toBe('SERVICE_UNAVAILABLE');
    expect(err.statusCode).toBe(503);
  });
});
