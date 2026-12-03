package internal

import (
	"net"
	"testing"

	openapi "github.com/alibabacloud-go/darabonba-openapi/v2/client"
	ecs20140526 "github.com/alibabacloud-go/ecs-20140526/v7/client"
	"github.com/alibabacloud-go/tea/tea"
	"github.com/aliyun/credentials-go/credentials"
)

// ecsClientFor builds a real ECS client pointed at addr over plain HTTP, so
// tests exercise the SDK's actual error surface rather than a hand-made one.
func ecsClientFor(t *testing.T, addr string) *ecs20140526.Client {
	t.Helper()
	cred, err := credentials.NewCredential(&credentials.Config{
		Type: tea.String("access_key"), AccessKeyId: tea.String("AK"), AccessKeySecret: tea.String("SK"),
	})
	if err != nil {
		t.Fatal(err)
	}
	client, err := ecs20140526.NewClient(&openapi.Config{
		Credential: cred, RegionId: tea.String("cn-test"), Endpoint: tea.String(addr),
		Protocol: tea.String("HTTP"), ReadTimeout: tea.Int(2000), ConnectTimeout: tea.Int(2000),
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestIsTransportErrorForConnectionReset(t *testing.T) {
	// Accepts, then resets every connection — the "read tcp ... connection
	// reset" seen against real Alibaba regional endpoints.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			if tc, ok := c.(*net.TCPConn); ok {
				_ = tc.SetLinger(0)
			}
			c.Close()
		}
	}()

	_, err = describeAllInstances(ecsClientFor(t, ln.Addr().String()), "cn-test")
	if err == nil || !isTransportError(err) {
		t.Fatalf("a reset connection must count as a transport error (region skipped), got %v", err)
	}
}

func TestIsTransportErrorForRefusedConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close() // nothing listens here any more

	_, err = describeAllInstances(ecsClientFor(t, addr), "cn-test")
	if err == nil || !isTransportError(err) {
		t.Fatalf("a refused connection must count as a transport error, got %v", err)
	}
}

func TestAPIErrorsAreNotTransportErrors(t *testing.T) {
	// A real answer from Alibaba (here: a rejected AccessKey) applies to every
	// region and must still fail the fetch rather than be skipped.
	sdkErr := tea.NewSDKError(map[string]interface{}{"code": "InvalidAccessKeyId.NotFound", "message": "not found", "statusCode": 404})
	if isTransportError(sdkErr) {
		t.Fatal("an API error response must not be treated as a transport error")
	}
}
