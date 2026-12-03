package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"cirrus/collector-gcp/internal"
	"cirrus/collectorkit"

	"golang.org/x/time/rate"
)

const providerName = "gcp"

var rbacClient *collectorkit.RBACClient

// Shared across /instances and /test — see collectorkit.RateLimit.
var limiter = rate.NewLimiter(rate.Limit(20), 40)

func main() {
	internalSecret := requireEnv("INTERNAL_SHARED_SECRET")
	rbacClient = collectorkit.NewRBACClient(requireEnv("RBAC_URL"), internalSecret, providerName, requireEnv("COLLECTOR_SECRET"))
	requireEnv("AUTH_URL") // read directly by internal.mintWifToken via os.Getenv
	metrics := collectorkit.NewMetrics(providerName)

	mux := http.NewServeMux()
	// Real WIF exchange (mint -> STS -> impersonate) + AggregatedList +
	// a few machineTypes.get lookups doesn't fit in the old 5s stub-era budget.
	mux.Handle("GET /instances", metrics.Wrap(collectorkit.RequireInternalSecret(internalSecret, collectorkit.RateLimit(limiter, collectorkit.WithTimeout(http.HandlerFunc(handleInstances), 15*time.Second))), "instances"))
	// The lightweight connection test is the same WIF chain (4 sequential
	// hops) plus one testIamPermissions call, no instance listing.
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

	instances, err := internal.GenerateInstances(ctx, connectionID, cfg.Config)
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

	message, err := internal.TestConnection(ctx, connectionID, cfg.Config)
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
