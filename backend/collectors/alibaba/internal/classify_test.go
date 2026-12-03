package internal

import (
	"fmt"
	"strings"
	"testing"

	"cirrus/collectorkit"

	"github.com/alibabacloud-go/tea/tea"
)

func TestClassifyAlibabaErr(t *testing.T) {
	cases := []struct {
		code     string
		wantCode string
	}{
		{"InvalidAccessKeyId.NotFound", "AUTH_FAILED"},
		{"SignatureDoesNotMatch", "AUTH_FAILED"},
		{"Forbidden.RAM", "PERMISSION_DENIED"},
		{"NoPermission", "PERMISSION_DENIED"},
		{"Throttling.User", "UPSTREAM_ERROR"},
	}
	for _, tc := range cases {
		t.Run(tc.code, func(t *testing.T) {
			sdkErr := tea.NewSDKError(map[string]interface{}{"code": tc.code, "message": "detail", "statusCode": 403})
			// Wrapped once, as the SDK's callers sometimes do — errors.As must
			// still find it.
			err := classifyAlibabaErr(fmt.Errorf("describe instances: %w", sdkErr))
			_, body := collectorkit.ClassifyFetchError(err)
			if body.Code != tc.wantCode {
				t.Fatalf("%s: got %s, want %s", tc.code, body.Code, tc.wantCode)
			}
			if !strings.Contains(body.Message, tc.code+": detail") || strings.Contains(body.Message, "SDKError") {
				t.Fatalf("expected a concise \"Code: Message\" message, got %q", body.Message)
			}
		})
	}
}
