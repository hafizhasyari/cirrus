package internal

import "cirrus/collectorkit"

// Aliases of the shared sentinels, so this package's existing
// fmt.Errorf("%w: ...", ErrAuthFailed, ...) call sites feed
// collectorkit.ClassifyFetchError directly. Wrap the cause with %w (not %v)
// so e.g. a context.DeadlineExceeded underneath is still detected as TIMEOUT.
var (
	ErrAuthFailed       = collectorkit.ErrAuthFailed
	ErrPermissionDenied = collectorkit.ErrPermissionDenied
	ErrUpstream         = collectorkit.ErrUpstream
)
