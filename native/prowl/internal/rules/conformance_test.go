package rules

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The conformance corpus is generated from the TypeScript reference engine by
// tests/unit/network-rule-conformance.test.ts, which also fails if the stored
// expectations drift from what the reference computes. This test requires the
// daemon's engine to produce exactly the same result for every case: the same
// trace lines, the same matched rules, the same terminal outcome, and the same
// request and response afterwards.

type corpusRequest struct {
	Method   string       `json:"method"`
	URL      string       `json:"url"`
	Headers  []ipc.Header `json:"headers"`
	BodyText *string      `json:"bodyText"`
}

type corpusResponse struct {
	Status     int          `json:"status"`
	StatusText string       `json:"statusText"`
	Headers    []ipc.Header `json:"headers"`
	BodyText   *string      `json:"bodyText"`
}

type corpusBreakpoint struct {
	URL           *string         `json:"url"`
	SetHeaders    []ipc.Header    `json:"setHeaders"`
	RemoveHeaders []string        `json:"removeHeaders"`
	Body          *string         `json:"body"`
	Mock          *corpusResponse `json:"mock"`
	Terminal      string          `json:"terminal"`
}

type corpusExpected struct {
	Trace       []ipc.RuleTraceEntry `json:"trace"`
	Matched     []string             `json:"matched"`
	Changed     bool                 `json:"changed"`
	Terminal    *string              `json:"terminal"`
	Stopped     bool                 `json:"stopped"`
	Request     corpusRequest        `json:"request"`
	Response    *corpusResponse      `json:"response"`
	Sleeps      []int                `json:"sleeps"`
	Breakpoints []struct {
		Rule  string `json:"rule"`
		Stage string `json:"stage"`
	} `json:"breakpoints"`
}

type corpusCase struct {
	Name       string            `json:"name"`
	Stage      string            `json:"stage"`
	Protocol   string            `json:"protocol"`
	Snapshot   []ipc.Rule        `json:"snapshot"`
	Request    corpusRequest     `json:"request"`
	Response   *corpusResponse   `json:"response"`
	Breakpoint *corpusBreakpoint `json:"breakpoint"`
	Expected   corpusExpected    `json:"expected"`
}

func loadCorpus(t *testing.T) []corpusCase {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "conformance.json"))
	if err != nil {
		t.Fatalf("reading the corpus: %v", err)
	}
	var corpus struct {
		Cases []corpusCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatalf("decoding the corpus: %v", err)
	}
	if len(corpus.Cases) < 50 {
		t.Fatalf("the corpus holds %d cases; it is expected to cover every action and condition", len(corpus.Cases))
	}
	return corpus.Cases
}

func TestConformanceWithTheReferenceEngine(t *testing.T) {
	for _, c := range loadCorpus(t) {
		t.Run(c.Name, func(t *testing.T) {
			engine := New()
			var sleeps []int
			engine.SetSleep(func(_ context.Context, d time.Duration) error {
				sleeps = append(sleeps, int(d/time.Millisecond))
				return nil
			})
			if err := (ipc.RulesUpdateParams{Version: 1, Rules: c.Snapshot}).Validate(); err != nil {
				t.Fatalf("the snapshot fails the wire validation: %v", err)
			}
			if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: c.Snapshot}); err != nil {
				t.Fatalf("installing the snapshot: %v", err)
			}
			target, err := ParseURL(c.Request.URL)
			if err != nil {
				t.Fatalf("parsing %q: %v", c.Request.URL, err)
			}
			exchange := &Context{
				Stage:    c.Stage,
				Protocol: c.Protocol,
				Request: &Request{
					Method:   c.Request.Method,
					URL:      target,
					Headers:  CloneHeaders(c.Request.Headers),
					BodyText: c.Request.BodyText,
				},
			}
			if c.Response != nil {
				exchange.Response = &Response{Status: c.Response.Status, StatusText: c.Response.StatusText, Headers: CloneHeaders(c.Response.Headers), BodyText: c.Response.BodyText}
			}
			var paused []struct{ rule, stage string }
			exchange.OnBreakpoint = func(_ context.Context, rule *Rule, _ *ipc.RuleTraceEntry, ex *Context) error {
				paused = append(paused, struct{ rule, stage string }{rule.Name, ex.Stage})
				script := c.Breakpoint
				if script == nil {
					return nil
				}
				if script.Mock != nil {
					if ex.Response != nil {
						ex.Response.Status = script.Mock.Status
						ex.Response.StatusText = script.Mock.StatusText
						ex.Response.Headers = CloneHeaders(script.Mock.Headers)
						ex.Response.BodyText = script.Mock.BodyText
					} else {
						ex.Response = &Response{Status: script.Mock.Status, StatusText: script.Mock.StatusText, Headers: CloneHeaders(script.Mock.Headers), BodyText: script.Mock.BodyText}
					}
				}
				if script.URL != nil {
					moved, err := ParseURL(*script.URL)
					if err != nil {
						return err
					}
					ex.Request.URL = moved
					ex.Request.Headers = SetHeader(ex.Request.Headers, "host", moved.Host())
				}
				apply := func(headers []ipc.Header) []ipc.Header {
					for _, name := range script.RemoveHeaders {
						headers, _ = RemoveHeader(headers, name)
					}
					for _, header := range script.SetHeaders {
						headers = SetHeader(headers, header.Name, header.Value)
					}
					return headers
				}
				if ex.Stage == StageRequest {
					ex.Request.Headers = apply(ex.Request.Headers)
				} else if ex.Response != nil {
					ex.Response.Headers = apply(ex.Response.Headers)
				}
				if script.Body != nil {
					body := *script.Body
					if ex.Stage == StageRequest {
						ex.Request.BodyText = &body
					} else if ex.Response != nil {
						ex.Response.BodyText = &body
					}
				}
				if script.Terminal != "" {
					ex.Terminal = script.Terminal
				}
				return nil
			}

			result, err := engine.Run(context.Background(), exchange)
			if err != nil {
				t.Fatalf("evaluating: %v", err)
			}
			want := c.Expected
			if !reflect.DeepEqual(normalizeTrace(result.Trace), normalizeTrace(want.Trace)) {
				gotJSON, _ := json.MarshalIndent(result.Trace, "", "  ")
				wantJSON, _ := json.MarshalIndent(want.Trace, "", "  ")
				t.Errorf("trace differs\n got: %s\nwant: %s", gotJSON, wantJSON)
			}
			if !reflect.DeepEqual(nonNil(result.Matched), nonNil(want.Matched)) {
				t.Errorf("matched = %q, want %q", result.Matched, want.Matched)
			}
			if result.Changed != want.Changed {
				t.Errorf("changed = %v, want %v", result.Changed, want.Changed)
			}
			wantTerminal := ""
			if want.Terminal != nil {
				wantTerminal = *want.Terminal
			}
			if result.Terminal != wantTerminal {
				t.Errorf("terminal = %q, want %q", result.Terminal, wantTerminal)
			}
			if result.Stopped != want.Stopped {
				t.Errorf("stopped = %v, want %v", result.Stopped, want.Stopped)
			}
			gotRequest := corpusRequest{Method: exchange.Request.Method, URL: exchange.Request.URL.String(), Headers: exchange.Request.Headers, BodyText: exchange.Request.BodyText}
			if !reflect.DeepEqual(normalizeRequest(gotRequest), normalizeRequest(want.Request)) {
				t.Errorf("request differs\n got: %+v\nwant: %+v", gotRequest, want.Request)
			}
			var gotResponse *corpusResponse
			if exchange.Response != nil {
				gotResponse = &corpusResponse{Status: exchange.Response.Status, StatusText: exchange.Response.StatusText, Headers: exchange.Response.Headers, BodyText: exchange.Response.BodyText}
			}
			if !reflect.DeepEqual(normalizeResponse(gotResponse), normalizeResponse(want.Response)) {
				t.Errorf("response differs\n got: %+v\nwant: %+v", gotResponse, want.Response)
			}
			if !reflect.DeepEqual(nonNilInts(sleeps), nonNilInts(want.Sleeps)) {
				t.Errorf("sleeps = %v, want %v", sleeps, want.Sleeps)
			}
			if len(paused) != len(want.Breakpoints) {
				t.Fatalf("paused %d times, want %d", len(paused), len(want.Breakpoints))
			}
			for i := range paused {
				if paused[i].rule != want.Breakpoints[i].Rule || paused[i].stage != want.Breakpoints[i].Stage {
					t.Errorf("pause %d = %+v, want %+v", i, paused[i], want.Breakpoints[i])
				}
			}
		})
	}
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func nonNilInts(values []int) []int {
	if values == nil {
		return []int{}
	}
	return values
}

func nonNilHeaders(headers []ipc.Header) []ipc.Header {
	if headers == nil {
		return []ipc.Header{}
	}
	return headers
}

func normalizeTrace(trace []ipc.RuleTraceEntry) []ipc.RuleTraceEntry {
	out := make([]ipc.RuleTraceEntry, len(trace))
	for i, entry := range trace {
		entry.Reasons = nonNil(entry.Reasons)
		entry.Actions = nonNil(entry.Actions)
		out[i] = entry
	}
	return out
}

func normalizeRequest(r corpusRequest) corpusRequest {
	r.Headers = nonNilHeaders(r.Headers)
	return r
}

func normalizeResponse(r *corpusResponse) *corpusResponse {
	if r == nil {
		return nil
	}
	copied := *r
	copied.Headers = nonNilHeaders(copied.Headers)
	return &copied
}
