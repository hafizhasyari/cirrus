package internal

import (
	"cirrus/collectorkit"
	"fmt"
	"strings"

	"github.com/oracle/oci-go-sdk/v65/common"
	"github.com/oracle/oci-go-sdk/v65/core"
)

// mapStatus maps OCI's instance lifecycle-state vocabulary onto our
// 3-bucket one. PROVISIONING/STARTING/CREATING_IMAGE/MOVING are
// judgment-called to "running" (transitioning toward or still running,
// symmetric with AWS's "pending"/GCP's "PROVISIONING"/"STAGING").
func mapStatus(state core.InstanceLifecycleStateEnum) string {
	switch state {
	case core.InstanceLifecycleStateRunning,
		core.InstanceLifecycleStateProvisioning,
		core.InstanceLifecycleStateStarting,
		core.InstanceLifecycleStateCreatingImage,
		core.InstanceLifecycleStateMoving:
		return "running"
	case core.InstanceLifecycleStateTerminating, core.InstanceLifecycleStateTerminated:
		return "terminated"
	default:
		return "stopped"
	}
}

// shapeSpec is one shape's resolved CPU-core-count/memory, whether read
// directly off the instance's inline ShapeConfig or resolved via a
// ListShapes fallback lookup for shapes that don't populate it.
type shapeSpec struct {
	CPU      int
	MemoryGB float64
}

// specFromShapeConfig reads CPU/memory directly off the instance when
// populated (confirmed reliable for Flex shapes) — CPU always prefers OCI's
// own authoritative Ocpus count, matching what the frontend labels this
// field as for OCI ("OCPU"). Vcpus is an alternate unit some instances also
// report (x86 thread count, ~2x the OCPU count) and is only used as a
// last-resort approximation when Ocpus itself is absent.
func specFromShapeConfig(cfg *core.InstanceShapeConfig) (shapeSpec, bool) {
	if cfg == nil {
		return shapeSpec{}, false
	}
	spec := shapeSpec{}
	switch {
	case cfg.Ocpus != nil:
		spec.CPU = int(*cfg.Ocpus)
	case cfg.Vcpus != nil:
		spec.CPU = *cfg.Vcpus / 2
	}
	if cfg.MemoryInGBs != nil {
		spec.MemoryGB = float64(*cfg.MemoryInGBs)
	}
	if spec.CPU == 0 && spec.MemoryGB == 0 {
		return shapeSpec{}, false
	}
	return spec, true
}

func mapInstance(inst core.Instance, spec shapeSpec, disks []collectorkit.Disk, privateIP string, publicIP *string) collectorkit.Instance {
	id := ""
	if inst.Id != nil {
		id = *inst.Id
	}
	name := ""
	if inst.DisplayName != nil {
		name = *inst.DisplayName
	}
	region := ""
	if inst.Region != nil {
		region = *inst.Region
	}
	instanceType := ""
	if inst.Shape != nil {
		instanceType = *inst.Shape
	}
	launchedAt := ""
	if inst.TimeCreated != nil {
		launchedAt = inst.TimeCreated.UTC().Format("2006-01-02T15:04:05Z")
	}

	if disks == nil {
		disks = []collectorkit.Disk{}
	}

	return collectorkit.Instance{
		ID:           id,
		Name:         name,
		Region:       region,
		Status:       mapStatus(inst.LifecycleState),
		InstanceType: instanceType,
		CPU:          spec.CPU,
		MemoryGB:     spec.MemoryGB,
		Disks:        disks,
		PrivateIP:    privateIP,
		PublicIP:     publicIP,
		LaunchedAt:   launchedAt,
	}
}

// classifyOCIErr wraps err in the sentinel matching OCI's response:
//   - 401 (NotAuthenticated): the API signing key/fingerprint was rejected.
//   - 403, or 404 NotAuthorizedOrNotFound: the key is valid but no IAM
//     policy grants this call — OCI deliberately answers "not found" rather
//     than "forbidden" for resources the caller can't see.
//   - a client-side signing failure (wrong passphrase for an encrypted key)
//     never reaches OCI at all, but is still a credential problem.
func classifyOCIErr(err error) error {
	if svcErr, ok := common.IsServiceError(err); ok {
		msg := fmt.Sprintf("%s (%d): %s", svcErr.GetCode(), svcErr.GetHTTPStatusCode(), svcErr.GetMessage())
		switch {
		case svcErr.GetHTTPStatusCode() == 401:
			return &wrappedErr{sentinel: ErrAuthFailed, message: msg, cause: err}
		case svcErr.GetHTTPStatusCode() == 403, svcErr.GetCode() == "NotAuthorizedOrNotFound":
			return &wrappedErr{sentinel: ErrPermissionDenied, message: msg, cause: err}
		}
		return &wrappedErr{sentinel: ErrUpstream, message: msg, cause: err}
	}
	if s := err.Error(); strings.Contains(s, "decryption password incorrect") || strings.Contains(s, "private key") {
		return &wrappedErr{sentinel: ErrAuthFailed, message: "the API signing key couldn't be used (wrong passphrase?)", cause: err}
	}
	return &wrappedErr{sentinel: ErrUpstream, message: err.Error(), cause: err}
}

// wrappedErr lets errors.Is(err, ErrAuthFailed/ErrUpstream/...) keep working
// and the original error stay unwrappable, while Error() carries a concise
// message — an OCI ServiceError's own Error() is a ~10-line dump including
// the full request URL and SDK debugging tips.
type wrappedErr struct {
	sentinel error
	message  string
	cause    error
}

func (e *wrappedErr) Error() string        { return e.sentinel.Error() + ": " + e.message }
func (e *wrappedErr) Is(target error) bool { return target == e.sentinel }
func (e *wrappedErr) Unwrap() error        { return e.cause }
