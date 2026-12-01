package engine

import (
	"context"
	"encoding/json"
	"testing"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/send"
	"roar.app/prowl/internal/wire"
)

var sendMethods = []string{"send.upload", "send.plan", "send.authorize", "send.execute"}

func TestSendMethodsAreOfferedOnlyWithASender(t *testing.T) {
	without, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{})
	for _, name := range sendMethods {
		if methodNamed(without.Methods(nil), name) != nil {
			t.Fatalf("%s is offered by a build that cannot execute sends", name)
		}
	}
	with, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapSend), Components{Sender: send.New(send.Config{})})
	for _, name := range sendMethods {
		if methodNamed(with.Methods(nil), name) == nil {
			t.Fatalf("%s is missing", name)
		}
	}
}

// The handlers validate before the sender sees anything: the daemon is the
// privileged side and never trusts that the control plane checked.
func TestSendHandlersRefuseInvalidParametersBeforeTheSender(t *testing.T) {
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapSend), Components{Sender: send.New(send.Config{})})
	methods := engine.Methods(nil)
	cases := []struct {
		method string
		params string
	}{
		{"send.plan", `{"method":"GET","url":"http://example.com/","headers":[{"name":"x","value":"a\r\nInjected: 1"}],"explicitHeaders":[],"cause":"send","policy":{"allowlist":[]},"bodyLimit":2048}`},
		{"send.plan", `{"method":"G T","url":"http://example.com/","headers":[],"explicitHeaders":[],"cause":"send","policy":{"allowlist":[]},"bodyLimit":2048}`},
		{"send.plan", `{"method":"GET","url":"http://example.com/","headers":[],"explicitHeaders":[],"cause":"rule","policy":{"allowlist":[]},"bodyLimit":2048}`},
		{"send.plan", `{"method":"GET","url":"http://example.com/","headers":[],"explicitHeaders":[],"cause":"send","policy":{"allowlist":[]},"addresses":["not-an-ip"],"bodyLimit":2048}`},
		{"send.plan", `{"method":"GET","url":"http://example.com/","headers":[],"explicitHeaders":[],"cause":"send","credentialPolicy":"strip","policy":{"allowlist":[]},"bodyLimit":2048}`},
		{"send.authorize", `{"planId":"plan_x","hash":"not-a-hash"}`},
		{"send.execute", `{"planId":"plan_x","timeoutMs":10}`},
		{"send.upload", `{"offset":5,"total":10,"data":"YQ=="}`},
		{"send.upload", `{"offset":0,"total":1,"data":"YWJj"}`},
	}
	for _, tc := range cases {
		_, rpcErr := methodNamed(methods, tc.method).Handle(context.Background(), json.RawMessage(tc.params))
		if rpcErr == nil || rpcErr.Code != wire.CodeInvalidParams {
			t.Errorf("%s %s: got %v, want invalid params", tc.method, tc.params, rpcErr)
		}
	}
}

func TestSendExecuteOfAnUnknownPlanSendsNothing(t *testing.T) {
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapSend), Components{Sender: send.New(send.Config{})})
	_, rpcErr := methodNamed(engine.Methods(nil), "send.execute").Handle(context.Background(), json.RawMessage(`{"planId":"plan_made_up","token":"forged","timeoutMs":5000}`))
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrNotFound {
		t.Fatalf("got %v", rpcErr)
	}
}
