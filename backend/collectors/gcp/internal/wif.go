package internal

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sync"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google/externalaccount"
)

// subjectTokenSupplier plugs Cirrus's own Auth Service into the
// externalaccount package's WIF exchange — externalaccount handles the
// STS token-exchange and service-account impersonation calls internally
// once it has a fresh subject token from us.
type subjectTokenSupplier struct {
	connectionID string
}

func (s *subjectTokenSupplier) SubjectToken(ctx context.Context, opts externalaccount.SupplierOptions) (string, error) {
	return mintWifToken(ctx, s.connectionID, opts.Audience)
}

// cachedTokenSourceEntry remembers which config a cached token source was
// built from, so an edited connection (or a /test of typed-but-unsaved
// values) rebuilds it instead of silently reusing the old audience/service
// account until the collector restarts.
type cachedTokenSourceEntry struct {
	fingerprint string
	ts          oauth2.TokenSource
}

var (
	tokenSourceCacheMu sync.Mutex
	tokenSourceCache   = map[string]cachedTokenSourceEntry{}
)

// tokenHTTPTimeout bounds each STS / impersonation call — without it the
// cached token source falls back to http.DefaultClient (no timeout), and
// oauth2.ReuseTokenSource holds its lock during a refresh, so one hung call
// would stall every request for that connection.
const tokenHTTPTimeout = 10 * time.Second

// buildTokenSource builds (or reuses, per-connection) an oauth2.TokenSource
// that performs the full WIF exchange: Cirrus JWT -> GCP STS federated token
// -> service-account impersonation. Cached per connection so repeated
// Aggregator cache-refill cycles don't re-run the whole chain every time —
// oauth2.ReuseTokenSource handles refresh-on-expiry transparently.
func buildTokenSource(ctx context.Context, connectionID string, gcfg gcpConfig) (oauth2.TokenSource, error) {
	return cachedTokenSource(connectionID, "fetch", gcfg, []string{"https://www.googleapis.com/auth/compute.readonly"})
}

// buildTestTokenSource is the connection-test equivalent of buildTokenSource
// — same WIF exchange, but scoped broadly enough
// ("cloud-platform.read-only") to also call Cloud Resource Manager's
// testIamPermissions, which compute.readonly's narrower scope doesn't cover.
// Cached under a distinct key so it never collides with the full-fetch
// token source above.
func buildTestTokenSource(ctx context.Context, connectionID string, gcfg gcpConfig) (oauth2.TokenSource, error) {
	return cachedTokenSource(connectionID, "test", gcfg, []string{"https://www.googleapis.com/auth/cloud-platform.read-only"})
}

func cachedTokenSource(connectionID, variant string, gcfg gcpConfig, scopes []string) (oauth2.TokenSource, error) {
	audience := fmt.Sprintf(
		"//iam.googleapis.com/projects/%s/locations/global/workloadIdentityPools/%s/providers/%s",
		gcfg.ProjectNumber, gcfg.PoolID, gcfg.ProviderID,
	)
	cacheKey := connectionID + ":" + variant
	fingerprint := audience + "|" + gcfg.SAEmail

	tokenSourceCacheMu.Lock()
	if entry, ok := tokenSourceCache[cacheKey]; ok && entry.fingerprint == fingerprint {
		tokenSourceCacheMu.Unlock()
		return entry.ts, nil
	}
	tokenSourceCacheMu.Unlock()

	cfg := externalaccount.Config{
		Audience:                       audience,
		SubjectTokenType:               "urn:ietf:params:oauth:token-type:jwt",
		TokenURL:                       "https://sts.googleapis.com/v1/token",
		ServiceAccountImpersonationURL: fmt.Sprintf("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/%s:generateAccessToken", gcfg.SAEmail),
		SubjectTokenSupplier:           &subjectTokenSupplier{connectionID: connectionID},
		Scopes:                         scopes,
	}

	// Deliberately context.Background(), not the caller's ctx: this token
	// source is cached and reused across future requests (see below), but a
	// request-scoped ctx is canceled the moment the request that created it
	// returns — every later reuse would then fail immediately with "context
	// canceled" instead of attempting a real refresh, since externalaccount's
	// TokenSource has no per-call ctx param to override it with.
	baseCtx := context.WithValue(context.Background(), oauth2.HTTPClient, &http.Client{Timeout: tokenHTTPTimeout})
	base, err := externalaccount.NewTokenSource(baseCtx, cfg)
	if err != nil {
		return nil, fmt.Errorf("%w: building WIF token source: %w", ErrAuthFailed, err)
	}

	ts := oauth2.ReuseTokenSource(nil, base)

	tokenSourceCacheMu.Lock()
	tokenSourceCache[cacheKey] = cachedTokenSourceEntry{fingerprint: fingerprint, ts: ts}
	tokenSourceCacheMu.Unlock()

	return ts, nil
}

// oauthStatus matches the plain-string errors golang.org/x/oauth2's STS
// exchange and service-account impersonation return for a non-2xx response
// (both "oauth2/google: status code %d: %s" — no typed error to inspect).
var oauthStatus = regexp.MustCompile(`oauth2/google: status code (\d{3})`)

// classifyTokenErr classifies a failure to obtain a GCP access token through
// the WIF chain. Shared by /test and /instances so the same failure never
// gets opposite labels between the two:
//   - Cirrus's own auth service failing to mint the subject token is
//     already wrapped ErrUpstream by mintWifToken — a Cirrus problem, never
//     the connection's credentials.
//   - STS rejecting the exchange (400 invalid_grant/invalid_target, 401) or
//     an unknown service account (404): the WIF configuration is wrong.
//   - impersonation 403: the federated identity isn't allowed to act as the
//     service account (missing roles/iam.workloadIdentityUser binding).
func classifyTokenErr(err error) error {
	if errors.Is(err, ErrUpstream) || errors.Is(err, ErrAuthFailed) || errors.Is(err, ErrPermissionDenied) {
		return err
	}
	if m := oauthStatus.FindStringSubmatch(err.Error()); m != nil {
		switch m[1] {
		case "400", "401", "404":
			return fmt.Errorf("%w: Google rejected the Workload Identity Federation exchange: %w", ErrAuthFailed, err)
		case "403":
			return fmt.Errorf("%w: the service account can't be impersonated (check its roles/iam.workloadIdentityUser binding): %w", ErrPermissionDenied, err)
		}
	}
	return fmt.Errorf("%w: %w", ErrUpstream, err)
}
