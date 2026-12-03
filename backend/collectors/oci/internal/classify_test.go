package internal

import (
	"errors"
	"strings"
	"testing"

	"cirrus/collectorkit"
)

// fakeServiceError implements the OCI SDK's common.ServiceError interface.
type fakeServiceError struct {
	status int
	code   string
}

func (e fakeServiceError) GetHTTPStatusCode() int  { return e.status }
func (e fakeServiceError) GetMessage() string      { return "detail" }
func (e fakeServiceError) GetCode() string         { return e.code }
func (e fakeServiceError) GetOpcRequestID() string { return "opc-1" }
func (e fakeServiceError) Error() string {
	return "Error returned by Compute Service.\nRequest Endpoint: GET https://iaas.example/instances?compartmentId=ocid1.tenancy\nSuggestion: set OCI_GO_SDK_DEBUG"
}

func TestClassifyOCIErr(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantCode string
	}{
		{"401 NotAuthenticated", fakeServiceError{401, "NotAuthenticated"}, "AUTH_FAILED"},
		{"404 NotAuthorizedOrNotFound (missing policy)", fakeServiceError{404, "NotAuthorizedOrNotFound"}, "PERMISSION_DENIED"},
		{"403", fakeServiceError{403, "NotAllowed"}, "PERMISSION_DENIED"},
		{"429 throttled", fakeServiceError{429, "TooManyRequests"}, "UPSTREAM_ERROR"},
		{"wrong key passphrase", errors.New("can not create client: x509: decryption password incorrect"), "AUTH_FAILED"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, body := collectorkit.ClassifyFetchError(classifyOCIErr(tc.err))
			if body.Code != tc.wantCode {
				t.Fatalf("got %s, want %s", body.Code, tc.wantCode)
			}
			if strings.Contains(body.Message, "Request Endpoint") || strings.Contains(body.Message, "ocid1.tenancy") {
				t.Fatalf("SDK dump leaked into the message: %q", body.Message)
			}
		})
	}
}

func TestMostActionablePrefersPermissionOverUpstream(t *testing.T) {
	upstream := classifyOCIErr(fakeServiceError{500, "InternalError"})
	denied := classifyOCIErr(fakeServiceError{404, "NotAuthorizedOrNotFound"})
	if got := mostActionable([]error{upstream, denied}); !errors.Is(got, ErrPermissionDenied) {
		t.Fatalf("expected the permission error, got %v", got)
	}
}
