package internal

import (
	"errors"
	"testing"

	"cirrus/collectorkit"

	"github.com/aws/smithy-go"
)

func TestClassifyAWSErr(t *testing.T) {
	cases := []struct {
		code     string
		wantCode string
	}{
		{"InvalidClientTokenId", "AUTH_FAILED"},
		{"SignatureDoesNotMatch", "AUTH_FAILED"},
		{"AuthFailure", "AUTH_FAILED"},
		{"UnauthorizedOperation", "PERMISSION_DENIED"},
		{"AccessDenied", "PERMISSION_DENIED"},
		{"RequestLimitExceeded", "UPSTREAM_ERROR"},
		{"InternalError", "UPSTREAM_ERROR"},
	}
	for _, tc := range cases {
		t.Run(tc.code, func(t *testing.T) {
			err := classifyAWSErr(&smithy.GenericAPIError{Code: tc.code, Message: "msg"})
			if _, body := collectorkit.ClassifyFetchError(err); body.Code != tc.wantCode {
				t.Fatalf("%s: got %s, want %s", tc.code, body.Code, tc.wantCode)
			}
		})
	}
}

func TestClassifyAWSErrKeepsCause(t *testing.T) {
	apiErr := &smithy.GenericAPIError{Code: "UnauthorizedOperation"}
	var got smithy.APIError
	if !errors.As(classifyAWSErr(apiErr), &got) || got.ErrorCode() != "UnauthorizedOperation" {
		t.Fatal("expected the original AWS API error to stay unwrappable")
	}
}
