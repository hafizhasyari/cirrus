package internal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"cirrus/collectorkit"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/ec2"
	ec2types "github.com/aws/aws-sdk-go-v2/service/ec2/types"
	smithy "github.com/aws/smithy-go"
	"golang.org/x/sync/errgroup"
)

// defaultBootstrapRegion is only used to resolve the initial client used for
// DescribeRegions — IAM/STS calls aren't region-scoped, this just needs to be
// a valid region to construct an SDK client with.
const defaultBootstrapRegion = "us-east-1"

type connectionConfig struct {
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
}

// buildAWSConfig builds an aws.Config directly from the connection's own
// static IAM user credentials — no hub identity, no role assumption. Built
// fresh per request, mirroring the OCI collector's buildConfigProvider.
func buildAWSConfig(ctx context.Context, cc connectionConfig) (aws.Config, error) {
	provider := credentials.NewStaticCredentialsProvider(cc.AccessKeyID, cc.SecretAccessKey, "")
	cfg, err := config.LoadDefaultConfig(ctx,
		config.WithCredentialsProvider(provider),
		config.WithRegion(defaultBootstrapRegion),
	)
	if err != nil {
		return aws.Config{}, fmt.Errorf("%w: %w", ErrUpstream, err)
	}
	return cfg, nil
}

// FetchInstances resolves a connection's accessKeyId/secretAccessKey and
// returns a real EC2 inventory across every enabled region (or a classified
// error — ErrAuthFailed / ErrUpstream, see errors.go).
func FetchInstances(ctx context.Context, raw json.RawMessage) ([]collectorkit.Instance, error) {
	var cc connectionConfig
	if err := json.Unmarshal(raw, &cc); err != nil || cc.AccessKeyID == "" || cc.SecretAccessKey == "" {
		return nil, fmt.Errorf("%w: missing/invalid accessKeyId/secretAccessKey in connection config", ErrAuthFailed)
	}

	base, err := buildAWSConfig(ctx, cc)
	if err != nil {
		return nil, err
	}
	ec2Base := ec2.NewFromConfig(base)

	// DescribeRegions doubles as the earliest possible credential-rejection
	// signal — matches RBAC's own advertised AWS test-connection checklist.
	// Without AllRegions it returns only the regions *enabled* for this
	// account, which also scopes the Lightsail sweep below.
	regionsOut, err := ec2Base.DescribeRegions(ctx, &ec2.DescribeRegionsInput{})
	if err != nil {
		return nil, classifyAWSErr(err)
	}

	var regions []string
	enabledRegions := make(map[string]bool)
	for _, r := range regionsOut.Regions {
		if r.RegionName != nil {
			regions = append(regions, *r.RegionName)
			enabledRegions[*r.RegionName] = true
		}
	}

	// Kicked off now, joined at the very end — Lightsail's own region
	// discovery + fan-out runs the entire time the EC2 sweep below runs, so
	// it doesn't add to the wall-clock budget on top of EC2's.
	lightsailCh := make(chan []collectorkit.Instance, 1)
	go func() {
		lightsailCh <- fetchLightsailInstances(ctx, base, enabledRegions)
	}()

	var mu sync.Mutex
	var allInstances []ec2types.Instance
	deniedRegions := 0
	var firstDenied error
	disksByInstance := make(map[string][]collectorkit.Disk)

	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(16)
	for _, region := range regions {
		region := region
		g.Go(func() error {
			// Bound each region to its own sub-budget so one slow/unreachable
			// region can't burn the entire shared fetch deadline for every
			// other region — skip it gracefully instead of failing the whole
			// fetch.
			regionCtx, cancel := context.WithTimeout(gctx, 20*time.Second)
			defer cancel()

			regionalCfg := base.Copy()
			regionalCfg.Region = region
			client := ec2.NewFromConfig(regionalCfg)

			instances, err := describeAllInstances(regionCtx, client)
			if err != nil {
				if errors.Is(regionCtx.Err(), context.DeadlineExceeded) {
					log.Printf("aws collector: region %s timed out, skipping", region)
					return nil
				}
				// An SCP / region-deny policy blocks EC2 outside approved
				// regions while DescribeRegions still lists them — skip
				// those regions rather than failing every region's
				// inventory as if the key itself were bad.
				if isAWSPermissionDenied(err) {
					log.Printf("aws collector: region %s denied (%s), skipping", region, awsErrorCode(err))
					mu.Lock()
					deniedRegions++
					if firstDenied == nil {
						firstDenied = err
					}
					mu.Unlock()
					return nil
				}
				return err
			}
			if len(instances) == 0 {
				return nil
			}

			rootDeviceByInstance := make(map[string]string)
			for _, inst := range instances {
				if inst.InstanceId == nil || inst.RootDeviceName == nil {
					continue
				}
				rootDeviceByInstance[*inst.InstanceId] = *inst.RootDeviceName
			}

			// A timed-out volumes lookup only costs disk info for this region —
			// the instances themselves were already found and must not be
			// dropped just because their disk sizes couldn't be fetched in time.
			// Disk info is enrichment: a timeout or a missing
			// ec2:DescribeVolumes permission costs only disk sizes, never the
			// instances already found (same as Alibaba/OCI).
			disks, err := describeVolumesByInstance(regionCtx, client, instanceIDs(instances), rootDeviceByInstance)
			if err != nil {
				log.Printf("aws collector: region %s volumes lookup failed, keeping instances without disk info: %v", region, err)
				disks = nil
			}

			mu.Lock()
			allInstances = append(allInstances, instances...)
			for id, d := range disks {
				disksByInstance[id] = d
			}
			mu.Unlock()
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return nil, classifyAWSErr(err)
	}
	// Denied everywhere isn't "no VMs" — it's a policy that doesn't allow
	// ec2:DescribeInstances at all, and must surface as such.
	if len(regions) > 0 && deniedRegions == len(regions) {
		return nil, fmt.Errorf("%w: ec2:DescribeInstances denied in every region: %w", ErrPermissionDenied, firstDenied)
	}

	memByType, err := lookupMemoryByType(ctx, ec2Base, uniqueTypes(allInstances))
	if err != nil {
		log.Printf("aws collector: instance type lookup failed, keeping instances without memory info: %v", err)
		memByType = nil
	}

	result := make([]collectorkit.Instance, 0, len(allInstances))
	for _, inst := range allInstances {
		region := ""
		if inst.Placement != nil && inst.Placement.AvailabilityZone != nil && len(*inst.Placement.AvailabilityZone) > 1 {
			az := *inst.Placement.AvailabilityZone
			region = az[:len(az)-1]
		}
		id := ""
		if inst.InstanceId != nil {
			id = *inst.InstanceId
		}
		result = append(result, mapInstance(inst, region, memByType, disksByInstance[id]))
	}

	result = append(result, <-lightsailCh...)

	return result, nil
}

func describeAllInstances(ctx context.Context, client *ec2.Client) ([]ec2types.Instance, error) {
	var out []ec2types.Instance
	paginator := ec2.NewDescribeInstancesPaginator(client, &ec2.DescribeInstancesInput{})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, res := range page.Reservations {
			out = append(out, res.Instances...)
		}
	}
	return out, nil
}

// volumeAttachment carries what describeVolumesByInstance needs from one
// EBS volume's attachment: its size (already fetched) and the real device
// name it's attached as (e.g. /dev/sda1) — previously discarded, now used
// as the disk label's provider-native identifier.
type volumeAttachment struct {
	SizeGB int32
	Device string
}

// describeVolumesByInstance resolves each instance's EBS volumes and labels
// exactly one as "Root", matched against the instance's own reported
// RootDeviceName rather than assumed from DescribeVolumes' return order —
// that order is not documented or guaranteed to put the boot volume first.
func describeVolumesByInstance(ctx context.Context, client *ec2.Client, ids []string, rootDeviceByInstance map[string]string) (map[string][]collectorkit.Disk, error) {
	result := make(map[string][]collectorkit.Disk)
	if len(ids) == 0 {
		return result, nil
	}

	attachmentsByInstance := make(map[string][]volumeAttachment)
	paginator := ec2.NewDescribeVolumesPaginator(client, &ec2.DescribeVolumesInput{
		Filters: []ec2types.Filter{
			{Name: aws.String("attachment.instance-id"), Values: ids},
		},
	})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, v := range page.Volumes {
			size := int32(0)
			if v.Size != nil {
				size = *v.Size
			}
			for _, att := range v.Attachments {
				if att.InstanceId == nil {
					continue
				}
				device := ""
				if att.Device != nil {
					device = *att.Device
				}
				attachmentsByInstance[*att.InstanceId] = append(attachmentsByInstance[*att.InstanceId], volumeAttachment{SizeGB: size, Device: device})
			}
		}
	}

	for id, attachments := range attachmentsByInstance {
		rootDevice := rootDeviceByInstance[id]

		rootIdx := -1
		for i, a := range attachments {
			if rootDevice != "" && a.Device == rootDevice {
				rootIdx = i
				break
			}
		}
		if rootIdx == -1 {
			// No attachment matched the instance's reported root device
			// (root device name unknown, or an older Xen-based instance
			// where the kernel-visible device can legitimately differ from
			// what EC2 reports) — fall back to the first attachment
			// DescribeVolumes happened to return, the same best-effort
			// guess this collector always made before RootDeviceName was
			// used, rather than leaving the instance with no Root label.
			rootIdx = 0
		}

		disks := make([]collectorkit.Disk, 0, len(attachments))
		disks = append(disks, collectorkit.Disk{Label: volumeLabel(true, 0, attachments[rootIdx].Device), SizeGB: int(attachments[rootIdx].SizeGB)})
		dataIndex := 0
		for i, a := range attachments {
			if i == rootIdx {
				continue
			}
			dataIndex++
			disks = append(disks, collectorkit.Disk{Label: volumeLabel(false, dataIndex, a.Device), SizeGB: int(a.SizeGB)})
		}
		result[id] = disks
	}
	return result, nil
}

func lookupMemoryByType(ctx context.Context, client *ec2.Client, types []string) (map[string]int32, error) {
	result := make(map[string]int32)
	if len(types) == 0 {
		return result, nil
	}

	ec2Types := make([]ec2types.InstanceType, len(types))
	for i, t := range types {
		ec2Types[i] = ec2types.InstanceType(t)
	}

	paginator := ec2.NewDescribeInstanceTypesPaginator(client, &ec2.DescribeInstanceTypesInput{
		InstanceTypes: ec2Types,
	})
	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, it := range page.InstanceTypes {
			if it.MemoryInfo == nil || it.MemoryInfo.SizeInMiB == nil {
				continue
			}
			result[string(it.InstanceType)] = int32(*it.MemoryInfo.SizeInMiB)
		}
	}
	return result, nil
}

func uniqueTypes(instances []ec2types.Instance) []string {
	seen := map[string]bool{}
	var out []string
	for _, inst := range instances {
		t := string(inst.InstanceType)
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func instanceIDs(instances []ec2types.Instance) []string {
	var ids []string
	for _, inst := range instances {
		if inst.InstanceId != nil {
			ids = append(ids, *inst.InstanceId)
		}
	}
	return ids
}

// awsAuthFailureCodes mean the access key itself was rejected; awsPermission
// DeniedCodes mean the key is valid but its IAM user lacks a required
// permission (or an SCP/region-deny policy blocks the call). Kept apart so
// an Admin is told to fix the right thing — re-enter the key vs. update the
// IAM policy.
var (
	awsAuthFailureCodes      = map[string]bool{"InvalidClientTokenId": true, "SignatureDoesNotMatch": true, "UnrecognizedClientException": true, "AuthFailure": true}
	awsPermissionDeniedCodes = map[string]bool{"AccessDenied": true, "AccessDeniedException": true, "UnauthorizedOperation": true}
)

func awsErrorCode(err error) string {
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		return apiErr.ErrorCode()
	}
	return ""
}

func isAWSPermissionDenied(err error) bool {
	return awsPermissionDeniedCodes[awsErrorCode(err)]
}

// classifyAWSErr wraps err in the sentinel matching its AWS error code.
func classifyAWSErr(err error) error {
	code := awsErrorCode(err)
	switch {
	case awsAuthFailureCodes[code]:
		return fmt.Errorf("%w: %w", ErrAuthFailed, err)
	case awsPermissionDeniedCodes[code]:
		return fmt.Errorf("%w: %w", ErrPermissionDenied, err)
	}
	return fmt.Errorf("%w: %w", ErrUpstream, err)
}
