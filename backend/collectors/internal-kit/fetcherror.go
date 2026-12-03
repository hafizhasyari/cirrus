package collectorkit

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"regexp"
	"strings"
)

// maxMessageLen bounds the message persisted to cloud_connections.
// last_check_message and shown to Admins — SDK errors can otherwise run to a
// dozen lines (OCI) or a full JSON/HTML response body (Alibaba, Biznet).
const maxMessageLen = 300

var urlQuery = regexp.MustCompile(`(https?://[^\s?"']+)\?[^\s"']*`)

// sanitizeMessage keeps an error's first line, drops URL query strings
// (which can carry e.g. a /test override token or tenancy OCIDs), and caps
// the length.
func sanitizeMessage(msg string) string {
	if i := strings.IndexAny(msg, "\r\n"); i >= 0 {
		msg = msg[:i]
	}
	msg = urlQuery.ReplaceAllString(msg, "$1")
	msg = strings.TrimSpace(msg)
	if len(msg) > maxMessageLen {
		msg = msg[:maxMessageLen] + "…"
	}
	return msg
}

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// ClassifyFetchError maps a collector error to its wire code, HTTP status,
// and an Admin-safe message. Order matters: a specific, verified cause wins
// over the generic UPSTREAM_ERROR bucket.
func ClassifyFetchError(err error) (status int, body ErrorBody) {
	switch {
	case errors.Is(err, ErrConnectionNotFound):
		return http.StatusNotFound, ErrorBody{Code: "NOT_FOUND", Message: "connection no longer exists"}
	case errors.Is(err, ErrConfigUnavailable):
		// The underlying RBAC error (status, body) is log-only — it's Cirrus
		// plumbing, meaningless and potentially sensitive for an Admin.
		return http.StatusBadGateway, ErrorBody{Code: "UPSTREAM_ERROR", Message: "Cirrus couldn't load this connection's configuration"}
	case errors.Is(err, ErrAuthFailed):
		return http.StatusBadGateway, ErrorBody{Code: "AUTH_FAILED", Message: sanitizeMessage(err.Error())}
	case errors.Is(err, ErrPermissionDenied):
		return http.StatusBadGateway, ErrorBody{Code: "PERMISSION_DENIED", Message: sanitizeMessage(err.Error())}
	case isTimeout(err):
		return http.StatusGatewayTimeout, ErrorBody{Code: "TIMEOUT", Message: "the provider didn't respond in time"}
	default:
		return http.StatusBadGateway, ErrorBody{Code: "UPSTREAM_ERROR", Message: sanitizeMessage(err.Error())}
	}
}

// WriteFetchError logs a failed /instances or /test call with enough context
// to find it again (provider, connection, request id, full untruncated
// error) and writes the classified error envelope.
func WriteFetchError(w http.ResponseWriter, r *http.Request, provider, connectionID string, err error) {
	status, body := ClassifyFetchError(err)
	log.Printf("%s collector: %s failed connectionId=%s requestId=%s code=%s err=%v",
		provider, r.URL.Path, connectionID, r.Header.Get("X-Request-Id"), body.Code, err)
	WriteJSON(w, status, ErrorResponse{Error: body})
}

// WriteMissingConnectionID answers a request without ?connectionId= — only
// ever a caller bug, so it's a plain 400, not an upstream failure.
func WriteMissingConnectionID(w http.ResponseWriter) {
	WriteJSON(w, http.StatusBadRequest, ErrorResponse{
		Error: ErrorBody{Code: "BAD_REQUEST", Message: "connectionId query param is required"},
	})
}
