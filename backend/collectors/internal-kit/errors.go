package collectorkit

import "errors"

// Sentinel errors every collector wraps its failures in, so WriteFetchError
// can classify them into the shared error-code vocabulary (see
// backend/shared-types' COLLECTOR_ERROR_CODES) without knowing anything
// provider-specific. Wrap with "%w: %w" (sentinel, cause) so the original
// cause stays inspectable — e.g. a context.DeadlineExceeded underneath is
// still detected as TIMEOUT.
var (
	// ErrAuthFailed: the provider rejected the credentials themselves
	// (invalid/expired key, bad signature) — or they're missing from the
	// connection config entirely.
	ErrAuthFailed = errors.New("credentials rejected")
	// ErrPermissionDenied: the credentials are valid, but the identity lacks
	// a permission the collector needs (IAM policy, OCI policy, a disabled
	// API). An Admin fixes this in the provider's console, not by re-entering
	// the key.
	ErrPermissionDenied = errors.New("missing permission")
	// ErrUpstream: anything else from the provider (5xx, throttling,
	// malformed response, network) — not the stored credentials' fault.
	ErrUpstream = errors.New("provider error")
	// ErrConfigUnavailable: the collector couldn't load the connection's
	// config from RBAC (RBAC/Vault down, misconfigured collector secret) — a
	// Cirrus-internal problem, never the provider's or the credentials'.
	ErrConfigUnavailable = errors.New("internal configuration service unavailable")
)
