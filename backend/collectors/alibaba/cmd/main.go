package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"cirrus/collector-alibaba/internal"
	"cirrus/collectorkit"

	"golang.org/x/time/rate"
)

const providerName = "alibaba"

var rbacClient *collectorkit.RBACClient

// Shared across /instances and /test — see collectorkit.RateLimit.
var limiter = rate.NewLimiter(rate.Limit(20), 40)

func main() {
	internalSecret := requireEnv("INTERNAL_SHARED_SECRET")
	rbacClient = collectorkit.NewRBACClient(requireEnv("RBAC_URL"), internalSecret, providerName, requireEnv("COLLECTOR_SECRET"))
	metrics := collectorkit.NewMetrics(providerName)

	mux := http.NewServeMux()
	// Fans out across every enabled region (DescribeRegions + per-region
	// DescribeInstances + DescribeDisks, see internal/instances.go). Each
	// region now makes two sequential paginated calls rather than one
	// (DescribeDisks was added to fetch real per-disk labels), so the
	// budget is raised to 45s to match AWS's own budget for the same
	// 2-call-per-region shape. Each region is separately bounded by the
	// SDK's own ReadTimeout/ConnectTimeout (regionFetchTimeoutMs in
	// instances.go) since Alibaba's tea-generated SDK methods don't accept
	// a Go context at all — unlike AWS, deriving a cancellable context here
	// wouldn't actually stop an in-flight call, so this handler doesn't
	// bother.
	mux.Handle("GET /instances", metrics.Wrap(collectorkit.RequireInternalSecret(internalSecret, collectorkit.RateLimit(limiter, collectorkit.WithTimeout(http.HandlerFunc(handleInstances), 45*time.Second))), "instances"))
	// The lightweight connection test is AssumeRole + one identity call only.
	mux.Handle("GET /test", metrics.Wrap(collectorkit.RequireInternalSecret(internalSecret, collectorkit.RateLimit(limiter, collectorkit.WithTimeout(http.HandlerFunc(handleTest), 10*time.Second))), "test"))
	mux.Handle("GET /metrics", metrics.Handler())
	mux.HandleFunc("GET /healthz", collectorkit.HealthHandler)

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	log.Printf("%s collector listening on :%s", providerName, port)
	if err := http.ListenAndServe(":"+port, mux); err != nil {
		log.Fatal(err)
	}
}

func requireEnv(name string) string {
	v := os.Getenv(name)
	if v == "" {
		log.Fatalf("missing required env var: %s", name)
	}
	return v
}

func handleInstances(w http.ResponseWriter, r *http.Request) {
	connectionID := r.URL.Query().Get("connectionId")
	if connectionID == "" {
		collectorkit.WriteMissingConnectionID(w)
		return
	}

	ctx := collectorkit.WithRequestID(r.Context(), r)
	select {
	case <-ctx.Done():
		return
	default:
	}

	cfg, err := rbacClient.GetConnectionConfig(ctx, connectionID)
	if err != nil {
		collectorkit.WriteFetchError(w, r, providerName, connectionID, err)
		return
	}

	instances, err := internal.FetchInstances(ctx, cfg.Config)
	if err != nil {
		collectorkit.WriteFetchError(w, r, providerName, connectionID, err)
		return
	}

	collectorkit.WriteJSON(w, http.StatusOK, collectorkit.InstancesResponse{
		ConnectionID: connectionID,
		Provider:     providerName,
		FetchedAt:    time.Now().UTC().Format(time.RFC3339),
		Instances:    instances,
	})
}

func handleTest(w http.ResponseWriter, r *http.Request) {
	connectionID := r.URL.Query().Get("connectionId")
	if connectionID == "" {
		collectorkit.WriteMissingConnectionID(w)
		return
	}
	testToken := r.URL.Query().Get("testToken")

	ctx := collectorkit.WithRequestID(r.Context(), r)
	select {
	case <-ctx.Done():
		return
	default:
	}

	cfg, err := rbacClient.GetConnectionConfig(ctx, connectionID, testToken)
	if err != nil {
		collectorkit.WriteFetchError(w, r, providerName, connectionID, err)
		return
	}

	message, err := internal.TestConnection(ctx, cfg.Config)
	if err != nil {
		collectorkit.WriteFetchError(w, r, providerName, connectionID, err)
		return
	}

	collectorkit.WriteJSON(w, http.StatusOK, collectorkit.TestResult{
		ConnectionID: connectionID,
		Provider:     providerName,
		CheckedAt:    time.Now().UTC().Format(time.RFC3339),
		Message:      message,
	})
}
