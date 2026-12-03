package collectorkit

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestClassifyFetchError(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"connection deleted meanwhile", ErrConnectionNotFound, http.StatusNotFound, "NOT_FOUND"},
		{"rbac unreachable", fmt.Errorf("%w: calling rbac: %w", ErrConfigUnavailable, errors.New("connection refused")), http.StatusBadGateway, "UPSTREAM_ERROR"},
		{"credentials rejected", fmt.Errorf("%w: InvalidClientTokenId", ErrAuthFailed), http.StatusBadGateway, "AUTH_FAILED"},
		{"missing permission", fmt.Errorf("%w: UnauthorizedOperation", ErrPermissionDenied), http.StatusBadGateway, "PERMISSION_DENIED"},
		{"timeout under a provider sentinel", fmt.Errorf("%w: %w", ErrUpstream, context.DeadlineExceeded), http.StatusGatewayTimeout, "TIMEOUT"},
		{"generic provider failure", fmt.Errorf("%w: 500 internal", ErrUpstream), http.StatusBadGateway, "UPSTREAM_ERROR"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body := ClassifyFetchError(tc.err)
			if status != tc.wantStatus || body.Code != tc.wantCode {
				t.Fatalf("got (%d, %s), want (%d, %s)", status, body.Code, tc.wantStatus, tc.wantCode)
			}
		})
	}
}

func TestClassifyFetchErrorHidesRBACDetail(t *testing.T) {
	err := fmt.Errorf("%w: rbac responded 401: {\"error\":{\"code\":\"UNAUTHORIZED\"}}", ErrConfigUnavailable)
	_, body := ClassifyFetchError(err)
	if strings.Contains(body.Message, "401") || strings.Contains(body.Message, "UNAUTHORIZED") {
		t.Fatalf("RBAC plumbing leaked into the Admin-visible message: %q", body.Message)
	}
}

func TestSanitizeMessage(t *testing.T) {
	multiLine := "Error returned by Compute Service. Http Status Code: 404\nRequest Endpoint: GET https://iaas.example.com/20160918/instances?compartmentId=ocid1.tenancy.oc1..secret\nSuggestion: ..."
	if got := sanitizeMessage(multiLine); strings.Contains(got, "\n") || strings.Contains(got, "Request Endpoint") {
		t.Fatalf("expected only the first line, got %q", got)
	}

	withQuery := "Get \"http://rbac:4002/internal/connections/abc?testToken=s3cret\": connection refused"
	if got := sanitizeMessage(withQuery); strings.Contains(got, "s3cret") || !strings.Contains(got, "/internal/connections/abc") {
		t.Fatalf("expected the query string stripped but the path kept, got %q", got)
	}

	long := strings.Repeat("x", 1000)
	if got := sanitizeMessage(long); len(got) > maxMessageLen+len("…") {
		t.Fatalf("expected the message capped at %d, got length %d", maxMessageLen, len(got))
	}
}
