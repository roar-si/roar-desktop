package ipc

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// TestNoDaemonMessageEncodesANullList walks every type the daemon sends to the
// control plane and proves a zero value encodes each always-present list as
// [], never null: the control plane's contract rejects null for a list, and a
// rejected event is a lost event.
func TestNoDaemonMessageEncodesANullList(t *testing.T) {
	for _, value := range []any{
		HelloResult{}, StatusResult{}, DNSInfo{}, RuleTraceEntry{}, FlowFinish{},
		EventsSinceResult{}, BreakpointsResult{}, CapturesResult{}, ProcessesResult{}, DoctorResult{},
	} {
		assertListsEncoded(t, value)
	}
	// The event wrapper too: its flow-finished payload is a FlowFinish.
	encoded, err := json.Marshal(Event{Type: EventFlowFinished, Finish: &FlowFinish{ID: "tcp-1"}})
	if err != nil {
		t.Fatalf("encoding the event: %v", err)
	}
	var event struct {
		Flow map[string]json.RawMessage `json:"flow"`
	}
	if err := json.Unmarshal(encoded, &event); err != nil {
		t.Fatalf("decoding %s: %v", encoded, err)
	}
	for _, key := range []string{"requestHeaders", "responseHeaders", "rules", "ruleTrace"} {
		if string(event.Flow[key]) != "[]" {
			t.Errorf("a flow-finished event encodes %s as %s", key, event.Flow[key])
		}
	}
}

// assertListsEncoded checks every always-encoded slice field of a zero value
// encodes as [].
func assertListsEncoded(t *testing.T, value any) {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encoding %T: %v", value, err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("decoding %T %s: %v", value, encoded, err)
	}
	kind := reflect.TypeOf(value)
	for i := 0; i < kind.NumField(); i++ {
		field := kind.Field(i)
		tag := field.Tag.Get("json")
		if field.Type.Kind() != reflect.Slice || tag == "-" || strings.Contains(tag, ",omitempty") {
			continue
		}
		key := strings.Split(tag, ",")[0]
		if string(members[key]) != "[]" {
			t.Errorf("%T encodes %s as %s, want []", value, key, members[key])
		}
	}
}

func TestOmittedListsStayOmitted(t *testing.T) {
	// withEmptySlices fills only the lists the contract always carries; an
	// omitempty list stays absent rather than becoming an empty member.
	type sample struct {
		Always []string `json:"always"`
		Maybe  []string `json:"maybe,omitempty"`
	}
	got := withEmptySlices(sample{})
	if got.Always == nil {
		t.Fatal("an always-encoded nil list was left nil")
	}
	if got.Maybe != nil {
		t.Fatal("an omitempty list was filled")
	}
	if !reflect.DeepEqual(got.Always, []string{}) {
		t.Fatalf("always = %#v", got.Always)
	}
}
