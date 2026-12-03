package internal

import (
	"errors"
	"fmt"
	"net/url"
	"testing"

	"cirrus/collectorkit"

	"google.golang.org/api/googleapi"
)

func codeOf(err error) string {
	_, body := collectorkit.ClassifyFetchError(err)
	return body.Code
}

func TestClassifyTokenErr(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantCode string
	}{
		// Cirrus's own auth service down: mintWifToken already wraps it
		// ErrUpstream — must never be reported as rejected credentials.
		{"auth service unreachable", fmt.Errorf("%w: calling auth service: %w", ErrUpstream, errors.New("connection refused")), "UPSTREAM_ERROR"},
		{"STS invalid_grant (wrong pool/provider)", errors.New(`oauth2/google: status code 400: {"error":"invalid_grant"}`), "AUTH_FAILED"},
		{"impersonation denied", errors.New(`oauth2/google: status code 403: {"error":{"status":"PERMISSION_DENIED"}}`), "PERMISSION_DENIED"},
		{"STS 503", errors.New(`oauth2/google: status code 503: unavailable`), "UPSTREAM_ERROR"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := codeOf(classifyTokenErr(tc.err)); got != tc.wantCode {
				t.Fatalf("got %s, want %s", got, tc.wantCode)
			}
		})
	}
}

func TestClassifyGCPErr(t *testing.T) {
	disabled := &googleapi.Error{Code: 403, Message: "Compute Engine API has not been used in project 123", Errors: []googleapi.ErrorItem{{Reason: "accessNotConfigured"}}}
	if got := classifyGCPErr(disabled); !errors.Is(got, ErrPermissionDenied) {
		t.Fatalf("API disabled: want PERMISSION_DENIED, got %v", got)
	}
	if got := codeOf(classifyGCPErr(&googleapi.Error{Code: 401})); got != "AUTH_FAILED" {
		t.Fatalf("401: got %s", got)
	}
	// A token failure inside a Compute call arrives wrapped in *url.Error by
	// the HTTP transport — it must get the same label /test would give it.
	tokenFailure := &url.Error{Op: "Get", URL: "https://compute.googleapis.com/x", Err: errors.New(`oauth2/google: status code 403: denied`)}
	if got := codeOf(classifyGCPErr(tokenFailure)); got != "PERMISSION_DENIED" {
		t.Fatalf("token failure via transport: got %s", got)
	}
}

func TestCachedTokenSourceRebuildsWhenConfigChanges(t *testing.T) {
	cfg := gcpConfig{ProjectNumber: "1", PoolID: "pool", ProviderID: "prov", SAEmail: "sa@p.iam.gserviceaccount.com"}
	first, err := cachedTokenSource("conn-cache-test", "test", cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	same, _ := cachedTokenSource("conn-cache-test", "test", cfg, nil)
	if first != same {
		t.Fatal("an unchanged config should reuse the cached token source")
	}

	cfg.PoolID = "fixed-pool"
	rebuilt, _ := cachedTokenSource("conn-cache-test", "test", cfg, nil)
	if rebuilt == first {
		t.Fatal("an edited config must not reuse the token source built from the old one")
	}
}
