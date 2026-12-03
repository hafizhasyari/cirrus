package internal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"

	"cirrus/collectorkit"
)

type connectionConfig struct {
	XToken string `json:"xToken"`
}

// productLine pairs a Biznet Portal resource path for one of the two NEO
// product lines with its detail-endpoint builder. InstanceType is sourced
// from each instance's own product_name field, not this pairing.
type productLine struct {
	listPath   string
	detailPath func(id string) string
}

var productLines = []productLine{
	{
		listPath:   "/neolites/accounts",
		detailPath: func(id string) string { return "/neolites/" + id + "/vm-details" },
	},
	{
		listPath:   "/neolite-pros/accounts",
		detailPath: func(id string) string { return "/neolite-pros/" + id + "/vm-details" },
	},
}

// detailFetchConcurrency bounds parallel vm-details lookups per product
// line — a plain channel semaphore, not errgroup, to keep this collector
// dependency-free.
const detailFetchConcurrency = 8

// FetchInstances resolves the connection's x-token and fans out to both NEO
// Lite/NEO Lite Pro product lines in parallel, merging their results. A
// failure in one product line doesn't fail the whole fetch as long as the
// other succeeds — only erroring out if both fail.
func FetchInstances(ctx context.Context, raw json.RawMessage) ([]collectorkit.Instance, error) {
	var cc connectionConfig
	if err := json.Unmarshal(raw, &cc); err != nil || cc.XToken == "" {
		return nil, fmt.Errorf("%w: missing/invalid xToken in connection config", ErrAuthFailed)
	}
	client := newBiznetClient(cc.XToken)

	type lineResult struct {
		instances []collectorkit.Instance
		err       error
	}
	results := make([]lineResult, len(productLines))

	var wg sync.WaitGroup
	for i, pl := range productLines {
		wg.Add(1)
		go func(i int, pl productLine) {
			defer wg.Done()
			instances, err := fetchProductLine(ctx, client, pl)
			results[i] = lineResult{instances: instances, err: err}
		}(i, pl)
	}
	wg.Wait()

	var merged []collectorkit.Instance
	var failed []error
	for i, r := range results {
		if r.err != nil {
			failed = append(failed, r.err)
			log.Printf("biznet collector: product line %s failed: %v", productLines[i].listPath, r.err)
			continue
		}
		merged = append(merged, r.instances...)
	}

	// Only error out if every product line failed — a single failing line
	// (e.g. a tenant with no NEO Lite Pro subscription at all) shouldn't
	// hide the other line's real inventory.
	if len(failed) == len(results) {
		return nil, mostActionable(failed)
	}

	if merged == nil {
		merged = []collectorkit.Instance{}
	}
	return merged, nil
}

// fetchProductLine lists accounts for one product line, then fills in
// cpu/memory for any list item that's missing spec fields via a bounded
// number of parallel vm-details calls.
func fetchProductLine(ctx context.Context, client *biznetClient, pl productLine) ([]collectorkit.Instance, error) {
	body, err := client.getRaw(ctx, pl.listPath)
	if err != nil {
		return nil, err
	}
	items, ok := decodeList(body)
	if !ok {
		return nil, fmt.Errorf("%w: unexpected response shape from %s", ErrUpstream, pl.listPath)
	}

	// Terminated accounts are dropped before any further processing — no
	// vm-details fallback call, no mapping — since Cirrus's inventory only
	// ever surfaces running/stopped VMs (there's no "terminated" bucket in
	// the frontend's VmStatus type).
	live := make([]json.RawMessage, 0, len(items))
	for _, item := range items {
		if mapStatus(extractField(item, "status", "state")) == "terminated" {
			continue
		}
		live = append(live, item)
	}
	items = live

	type detailed struct {
		listRaw   json.RawMessage
		detailRaw json.RawMessage
	}
	prepared := make([]detailed, len(items))
	for i, item := range items {
		prepared[i] = detailed{listRaw: item}
	}

	sem := make(chan struct{}, detailFetchConcurrency)
	var wg sync.WaitGroup
	for i, item := range items {
		if hasSpecFields(item) {
			continue
		}
		id := instanceID(item)
		if id == "" {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(i int, id string) {
			defer wg.Done()
			defer func() { <-sem }()
			detailBody, err := client.getRaw(ctx, pl.detailPath(id))
			if err != nil {
				log.Printf("biznet collector: vm-details for %s failed, using list data only: %v", id, err)
				return // fall back to the thin list item
			}
			detailItems, _ := decodeList(detailBody)
			prepared[i].detailRaw = firstOrSelf(detailItems, detailBody)
		}(i, id)
	}
	wg.Wait()

	result := make([]collectorkit.Instance, 0, len(prepared))
	for _, p := range prepared {
		result = append(result, mapInstance(p.listRaw, p.detailRaw))
	}
	return result, nil
}

// firstOrSelf handles vm-details responses that come back as either a
// single object or a single-element array — undocumented, so both are
// tolerated.
func firstOrSelf(list []json.RawMessage, body []byte) json.RawMessage {
	if len(list) > 0 {
		return list[0]
	}
	return json.RawMessage(body)
}

// mostActionable picks which of several product-line failures to report:
// a credential or permission problem (something an Admin can fix) over a
// generic upstream error, rather than whichever happened to fail last.
func mostActionable(errs []error) error {
	for _, sentinel := range []error{ErrAuthFailed, ErrPermissionDenied} {
		for _, err := range errs {
			if errors.Is(err, sentinel) {
				return err
			}
		}
	}
	return errs[len(errs)-1]
}
