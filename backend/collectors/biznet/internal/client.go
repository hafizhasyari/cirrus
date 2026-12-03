package internal

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const baseURL = "https://api.portal.biznetgio.com/v1"

type biznetClient struct {
	token string
	http  *http.Client
}

func newBiznetClient(token string) *biznetClient {
	return &biznetClient{token: token, http: &http.Client{Timeout: 10 * time.Second}}
}

// getRaw returns the raw response body — the caller decodes it, since
// Biznet's real OpenAPI spec declares an empty response schema for every
// endpoint here (no confirmed shape to decode straight into a struct).
func (c *biznetClient) getRaw(ctx context.Context, path string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+path, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: building request: %w", ErrUpstream, err)
	}
	req.Header.Set("x-token", c.token)

	res, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUpstream, err)
	}
	defer res.Body.Close()

	body, readErr := io.ReadAll(res.Body)

	if res.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w: x-token rejected (401)", ErrAuthFailed)
	}
	if res.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: x-token isn't allowed to access %s (403)", ErrPermissionDenied, path)
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: biznet responded %d: %s", ErrUpstream, res.StatusCode, summarizeBody(body))
	}
	if readErr != nil {
		return nil, fmt.Errorf("%w: reading response: %w", ErrUpstream, readErr)
	}
	return body, nil
}

// summarizeBody keeps an error body short and readable — Biznet's error
// pages can be full HTML documents, which are useless (and noisy) in an
// Admin-facing message.
func summarizeBody(body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if strings.HasPrefix(trimmed, "<") {
		return "(HTML error page)"
	}
	if len(trimmed) > 200 {
		return trimmed[:200] + "…"
	}
	return trimmed
}
