package internal

import (
	"slices"
	"testing"

	lightsailtypes "github.com/aws/aws-sdk-go-v2/service/lightsail/types"
)

func TestLightsailRegionsToScanSkipsRegionsNotEnabledForTheAccount(t *testing.T) {
	regions := []lightsailtypes.Region{
		{Name: "us-east-1"},
		{Name: "ap-east-1"}, // opt-in region the account never enabled
		{Name: "ap-southeast-3"},
		{Name: ""},
	}
	enabled := map[string]bool{"us-east-1": true, "ap-southeast-3": true}

	got := lightsailRegionsToScan(regions, enabled)

	if want := []string{"us-east-1", "ap-southeast-3"}; !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}
