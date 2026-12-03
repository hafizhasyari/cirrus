package internal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strings"
	"sync"

	"cirrus/collectorkit"

	openapi "github.com/alibabacloud-go/darabonba-openapi/v2/client"
	ecs20140526 "github.com/alibabacloud-go/ecs-20140526/v7/client"
	"github.com/alibabacloud-go/tea/tea"
	"github.com/aliyun/credentials-go/credentials"
	"golang.org/x/sync/errgroup"
)

// defaultBootstrapRegion is only used to resolve the initial client used for
// DescribeRegions — that call isn't truly region-scoped, this just needs to
// be a valid region to construct an SDK client with (mirrors the AWS
// collector's own defaultBootstrapRegion).
const defaultBootstrapRegion = "cn-hangzhou"

// regionFetchTimeoutMs bounds each region's DescribeInstances calls. Alibaba's
// tea-generated SDK methods don't accept a Go context at all, so a
// context.WithTimeout around a call has no effect on the underlying HTTP
// request — the only real way to bound one is the SDK's own ReadTimeout/
// ConnectTimeout config fields (milliseconds), set per-client in
// newECSClient. Kept smaller than AWS's 20s per-region budget since Alibaba
// only makes one paginated DescribeInstances call per region, no extra
// DescribeVolumes/DescribeInstanceTypes round-trips.
const regionFetchTimeoutMs = 15000

type connectionConfig struct {
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
}

// buildAlibabaCredential builds a static RAM User AccessKey/Secret credential
// straight from the connection's own config — no hub identity, no role
// assumption, built fresh per request, mirroring the AWS collector's
// buildAWSConfig pattern — shared by the full inventory fetch and the
// lightweight connection-test path.
func buildAlibabaCredential(cc connectionConfig) (credentials.Credential, error) {
	credCfg := new(credentials.Config).
		SetType("access_key").
		SetAccessKeyId(cc.AccessKeyID).
		SetAccessKeySecret(cc.SecretAccessKey)
	cred, err := credentials.NewCredential(credCfg)
	if err != nil {
		return nil, fmt.Errorf("%w: building credential: %w", ErrAuthFailed, err)
	}
	return cred, nil
}

// newECSClient builds an ECS client scoped to a single region's endpoint,
// with a read/connect timeout so one slow/unreachable region can't hang
// indefinitely (see regionFetchTimeoutMs).
func newECSClient(cred credentials.Credential, region string) (*ecs20140526.Client, error) {
	client, err := ecs20140526.NewClient(&openapi.Config{
		Credential:     cred,
		RegionId:       tea.String(region),
		Endpoint:       tea.String(fmt.Sprintf("ecs.%s.aliyuncs.com", region)),
		ReadTimeout:    tea.Int(regionFetchTimeoutMs),
		ConnectTimeout: tea.Int(regionFetchTimeoutMs),
	})
	if err != nil {
		return nil, fmt.Errorf("%w: building ECS client: %w", ErrUpstream, err)
	}
	return client, nil
}

// describeAllInstances pages through DescribeInstances for one region,
// returning the raw error unclassified so the caller can tell a transport
// failure (skip this region gracefully) apart from an API error (classify
// and propagate) — see isTransportError and its use in FetchInstances.
func describeAllInstances(client *ecs20140526.Client, region string) ([]*ecs20140526.DescribeInstancesResponseBodyInstancesInstance, error) {
	var all []*ecs20140526.DescribeInstancesResponseBodyInstancesInstance
	for page := int32(1); ; page++ {
		resp, err := client.DescribeInstances(&ecs20140526.DescribeInstancesRequest{
			RegionId:   tea.String(region),
			PageSize:   tea.Int32(100),
			PageNumber: tea.Int32(page),
		})
		if err != nil {
			return nil, err
		}
		if resp.Body == nil || resp.Body.Instances == nil {
			break
		}
		insts := resp.Body.Instances.Instance
		all = append(all, insts...)
		if len(insts) < 100 {
			break
		}
	}
	return all, nil
}

// describeAllDisks pages through DescribeDisks for one region, region-wide
// (no per-instance filter) — each returned disk carries its own InstanceId,
// joined back to instances by the caller, mirroring how describeAllInstances
// itself is grouped by region.
func describeAllDisks(client *ecs20140526.Client, region string) ([]*ecs20140526.DescribeDisksResponseBodyDisksDisk, error) {
	var all []*ecs20140526.DescribeDisksResponseBodyDisksDisk
	for page := int32(1); ; page++ {
		resp, err := client.DescribeDisks(&ecs20140526.DescribeDisksRequest{
			RegionId:   tea.String(region),
			PageSize:   tea.Int32(100),
			PageNumber: tea.Int32(page),
		})
		if err != nil {
			return nil, err
		}
		if resp.Body == nil || resp.Body.Disks == nil {
			break
		}
		disks := resp.Body.Disks.Disk
		all = append(all, disks...)
		if len(disks) < 100 {
			break
		}
	}
	return all, nil
}

// FetchInstances resolves a connection's own static AccessKey/Secret,
// discovers every region the account can access, and returns a real ECS
// inventory across every enabled region (or a classified error —
// ErrAuthFailed / ErrUpstream, see errors.go).
func FetchInstances(ctx context.Context, raw json.RawMessage) ([]collectorkit.Instance, error) {
	var cc connectionConfig
	if err := json.Unmarshal(raw, &cc); err != nil || cc.AccessKeyID == "" || cc.SecretAccessKey == "" {
		return nil, fmt.Errorf("%w: missing/invalid accessKeyId or secretAccessKey in connection config", ErrAuthFailed)
	}

	cred, err := buildAlibabaCredential(cc)
	if err != nil {
		return nil, err
	}

	bootstrapClient, err := newECSClient(cred, defaultBootstrapRegion)
	if err != nil {
		return nil, err
	}

	// DescribeRegions doubles as the earliest possible credential-rejection
	// signal — mirrors the AWS collector's own DescribeRegions bootstrap call.
	regionsResp, err := bootstrapClient.DescribeRegions(&ecs20140526.DescribeRegionsRequest{})
	if err != nil {
		return nil, classifyAlibabaErr(err)
	}

	var regions []string
	if regionsResp.Body != nil && regionsResp.Body.Regions != nil {
		for _, r := range regionsResp.Body.Regions.Region {
			if r.RegionId != nil {
				regions = append(regions, *r.RegionId)
			}
		}
	}

	var mu sync.Mutex
	var all []*ecs20140526.DescribeInstancesResponseBodyInstancesInstance
	regionByInstance := make(map[string]string)
	disksByInstance := make(map[string][]collectorkit.Disk)
	skippedRegions := 0
	var firstSkipErr error

	var g errgroup.Group
	for _, region := range regions {
		region := region
		g.Go(func() error {
			client, err := newECSClient(cred, region)
			if err != nil {
				return err
			}

			insts, err := describeAllInstances(client, region)
			if err != nil {
				// No answer ever came back from this region's endpoint
				// (timeout, connection reset, DNS, TLS) — a transient
				// network problem with one region, not with the AccessKey.
				// Skip just this region, like AWS does, instead of failing
				// every other region's inventory along with it. An actual
				// API answer (*tea.SDKError — rejected key, missing
				// permission) still fails the fetch: it applies everywhere.
				if isTransportError(err) {
					log.Printf("alibaba collector: region %s unreachable, skipping: %v", region, err)
					mu.Lock()
					skippedRegions++
					if firstSkipErr == nil {
						firstSkipErr = err
					}
					mu.Unlock()
					return nil
				}
				return classifyAlibabaErr(err)
			}

			// A DescribeDisks failure — timeout or anything else — only
			// costs disk info for this region; the instances themselves
			// were already found and must not be dropped. This differs
			// from describeAllInstances' own error handling just above
			// (which still fails the whole fetch on a non-timeout error)
			// because DescribeDisks is a brand-new call this pass adds: an
			// existing connection's RAM policy predates it, so a fresh
			// AccessDenied here is the expected first-contact experience
			// for every existing connection until its policy is updated,
			// not a signal worth failing the whole region over.
			disks, err := describeAllDisks(client, region)
			if err != nil {
				log.Printf("alibaba collector: region %s disk lookup failed, keeping instances without disk info: %v", region, err)
				disks = nil
			}
			byInstance := groupDisksByInstance(disks)

			mu.Lock()
			for _, inst := range insts {
				if inst.InstanceId != nil {
					regionByInstance[*inst.InstanceId] = region
				}
			}
			all = append(all, insts...)
			for id, d := range byInstance {
				disksByInstance[id] = d
			}
			mu.Unlock()
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// Every region unreachable isn't an empty account — report it rather
	// than a 200 with no instances that would be cached as fresh data.
	if len(regions) > 0 && skippedRegions == len(regions) {
		return nil, classifyAlibabaErr(firstSkipErr)
	}

	result := make([]collectorkit.Instance, 0, len(all))
	for _, inst := range all {
		region := ""
		id := ""
		if inst.InstanceId != nil {
			id = *inst.InstanceId
			region = regionByInstance[id]
		}
		result = append(result, mapInstance(inst, region, disksByInstance[id]))
	}
	return result, nil
}

// alibabaAPIError reduces a *tea.SDKError — whose Error() is a multi-line
// dump starting with a bare "SDKError:" line and ending in the full response
// JSON — to "Code: Message", while keeping the original unwrappable.
type alibabaAPIError struct {
	code, message string
	cause         error
}

func (e alibabaAPIError) Error() string { return e.code + ": " + e.message }
func (e alibabaAPIError) Unwrap() error { return e.cause }

// classifyAlibabaErr wraps err in the sentinel matching its Alibaba error
// code: InvalidAccessKeyId.* / SignatureDoesNotMatch mean the AccessKey
// itself was rejected; Forbidden* / NoPermission / AccessDenied mean a
// valid AccessKey whose RAM user lacks a permission.
func classifyAlibabaErr(err error) error {
	var sdkErr *tea.SDKError
	if !errors.As(err, &sdkErr) || sdkErr.Code == nil {
		return fmt.Errorf("%w: %w", ErrUpstream, err)
	}
	code := *sdkErr.Code
	apiErr := alibabaAPIError{code: code, message: tea.StringValue(sdkErr.Message), cause: err}
	switch {
	case strings.HasPrefix(code, "InvalidAccessKeyId") || code == "SignatureDoesNotMatch" || code == "IncompleteSignature":
		return fmt.Errorf("%w: %w", ErrAuthFailed, apiErr)
	case strings.Contains(code, "Forbidden") || strings.Contains(code, "NoPermission") ||
		strings.Contains(code, "Unauthorized") || code == "AccessDenied":
		return fmt.Errorf("%w: %w", ErrPermissionDenied, apiErr)
	}
	return fmt.Errorf("%w: %w", ErrUpstream, apiErr)
}

// isTransportError reports whether err means no response ever came back
// from Alibaba — connection reset/refused, DNS, TLS, or a timeout. The
// tea SDK surfaces those as the raw *url.Error from net/http, whereas any
// actual API answer (a rejected AccessKey, a missing permission, throttling)
// arrives as a *tea.SDKError.
func isTransportError(err error) bool {
	var sdkErr *tea.SDKError
	if errors.As(err, &sdkErr) {
		return false
	}
	var urlErr *url.Error
	return errors.As(err, &urlErr)
}
