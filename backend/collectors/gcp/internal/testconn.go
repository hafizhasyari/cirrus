package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
)

// TestConnection performs the cheapest authenticated call per PRD §7.3's GCP
// checklist — the WIF token exchange itself, then
// resourcemanager.testIamPermissions — without listing any real instances.
func TestConnection(ctx context.Context, connectionID string, raw json.RawMessage) (string, error) {
	var gcfg gcpConfig
	if err := json.Unmarshal(raw, &gcfg); err != nil ||
		gcfg.ProjectNumber == "" || gcfg.PoolID == "" || gcfg.ProviderID == "" || gcfg.SAEmail == "" {
		return "", fmt.Errorf("%w: missing/invalid WIF config (projectId/poolId/providerId/saEmail)", ErrAuthFailed)
	}

	ts, err := buildTestTokenSource(ctx, connectionID, gcfg)
	if err != nil {
		return "", err
	}

	granted, err := testIamPermissions(ctx, ts, gcfg.ProjectNumber)
	if err != nil {
		return "", err
	}
	// testIamPermissions returns only the permissions actually held — an
	// empty list is a successful call that proves the inventory fetch would
	// 403, so it must fail the test rather than mark the connection active.
	if !slices.Contains(granted, "compute.instances.list") {
		return "", fmt.Errorf("%w: the service account lacks compute.instances.list on project %s (grant e.g. roles/compute.viewer)", ErrPermissionDenied, gcfg.ProjectNumber)
	}

	return "WIF token exchange ok; compute.instances.list granted", nil
}
