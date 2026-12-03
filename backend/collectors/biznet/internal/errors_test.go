package internal

import (
	"errors"
	"fmt"
	"testing"
)

func TestMostActionablePrefersCredentialProblems(t *testing.T) {
	notFound := fmt.Errorf("%w: biznet responded 404", ErrUpstream)
	authErr := fmt.Errorf("%w: x-token rejected (401)", ErrAuthFailed)

	// A 401 on one line must not be hidden behind the other line's 404 just
	// because the 404 happened to come last.
	if got := mostActionable([]error{authErr, notFound}); !errors.Is(got, ErrAuthFailed) {
		t.Fatalf("expected the auth failure, got %v", got)
	}
	if got := mostActionable([]error{notFound}); got != notFound {
		t.Fatalf("expected the only error back, got %v", got)
	}
}

func TestDecodeListDistinguishesEmptyFromUnexpected(t *testing.T) {
	for _, body := range []string{`[]`, `{"data": []}`, `{"data": null}`} {
		if _, ok := decodeList([]byte(body)); !ok {
			t.Fatalf("%s: a legitimately empty list must decode ok", body)
		}
	}
	if _, ok := decodeList([]byte(`<html>maintenance</html>`)); ok {
		t.Fatal("an HTML page must not decode as an empty inventory")
	}
}

func TestSummarizeBody(t *testing.T) {
	if got := summarizeBody([]byte("  <!DOCTYPE html><html>...</html>")); got != "(HTML error page)" {
		t.Fatalf("got %q", got)
	}
}
