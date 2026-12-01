// Package ipc defines the payloads Roar's control plane and the prowl daemon
// exchange. Each type here has a counterpart in src/shared/prowl.ts, and the
// two are kept in step deliberately: the daemon validates every parameter
// against these shapes, and the control plane validates every result against
// the TypeScript schemas, so a field that exists on one side and not the other
// is a defect rather than a capability.
//
// Field names are the wire names. That is why several of them are not Go-style:
// renaming one would break the contract for an older peer without a protocol
// version bump, which is exactly the version skew the handshake exists to catch.
package ipc

import (
	"encoding/json"
	"runtime"
)

/* ───────────── Enumerations ───────────── */

// The platform names the contract uses, which are not Go's GOOS values: macOS
// is "macos" on the wire, not "darwin". Every place the daemon describes itself
// goes through PlatformName so the control plane's prowlPlatformSchema never
// sees a name it does not know.
const (
	PlatformWindows = "windows"
	PlatformMacOS   = "macos"
	PlatformLinux   = "linux"
)

// PlatformName maps a GOOS value to the contract's platform name. An
// unrecognised GOOS is returned unchanged: the daemon can be built for a target
// this contract has no name for, and reporting the raw value is the honest
// answer rather than pretending it is one of the three.
func PlatformName(goos string) string {
	switch goos {
	case "windows":
		return PlatformWindows
	case "darwin":
		return PlatformMacOS
	case "linux":
		return PlatformLinux
	default:
		return goos
	}
}

// ThisPlatform is PlatformName for the running binary.
func ThisPlatform() string { return PlatformName(runtime.GOOS) }

// Capability names an interception power the daemon actually has. A capability
// that is absent is a boundary the UI reports, never one it hides.
const (
	CapTun       = "tun"
	CapRoutes    = "routes"
	CapNetstack  = "netstack"
	CapTLS       = "tls"
	CapHTTP1     = "http1"
	CapHTTP2     = "http2"
	CapHTTP3     = "http3"
	CapDNS       = "dns"
	CapUDP       = "udp"
	CapCapture   = "capture"
	CapDevice    = "device"
	CapProcesses = "processes"
	CapNetmon    = "netmon"
	CapProxy     = "proxy"
	CapTrust     = "trust"
)

// EngineState is the daemon's own lifecycle position.
const (
	StateIdle     = "idle"
	StateStarting = "starting"
	StateRunning  = "running"
	StateDegraded = "degraded"
	StateStopping = "stopping"
	StateFailed   = "failed"
)

// FlowSource is how traffic reached the daemon.
const (
	SourceTransparent = "transparent"
	SourceProxy       = "proxy"
	SourceDevice      = "device"
)

// Inspection is how much of a flow the daemon can actually see.
const (
	InspectionDecrypted    = "decrypted"
	InspectionMetadataOnly = "metadata-only"
	InspectionPassthrough  = "passthrough"
)

// Protocol names what the flow turned out to be.
const (
	ProtoHTTP1     = "http/1.1"
	ProtoHTTP2     = "http/2"
	ProtoHTTP3     = "http/3"
	ProtoWebSocket = "websocket"
	ProtoSSE       = "sse"
	ProtoTCP       = "tcp"
	ProtoUDP       = "udp"
	ProtoDNS       = "dns"
	ProtoICMP      = "icmp"
)

// Transport is the layer-4 carrier.
const (
	TransportTCP  = "tcp"
	TransportUDP  = "udp"
	TransportQUIC = "quic"
	TransportICMP = "icmp"
)

// ProcessSource names how a process was attributed, or that it was not.
// ip-helper, etw, libproc, procfs and ebpf are the plan's native mechanisms;
// lsof is the macOS socket table as the daemon actually reads it — the same
// tool the macOS product path uses, chosen because libproc needs cgo — and
// src/shared/prowl.ts mirrors it.
const (
	ProcessIPHelper     = "ip-helper"
	ProcessETW          = "etw"
	ProcessLibproc      = "libproc"
	ProcessProcfs       = "procfs"
	ProcessLsof         = "lsof"
	ProcessEBPF         = "ebpf"
	ProcessUnattributed = "unresolved"
)

// ProcessStatus says whether attribution completed before the daemon had to
// report the flow. A flow is reported either way; an unresolved one is retried
// once before it closes rather than disappearing.
const (
	StatusResolved   = "resolved"
	StatusUnresolved = "unresolved"
)

// DiagnosticLevel is how loudly a diagnostic reads in the UI.
const (
	LevelInfo    = "info"
	LevelWarning = "warning"
	LevelError   = "error"
)

/* ───────────── Handshake ───────────── */

// HelloParams is the first request an authenticated peer sends.
type HelloParams struct {
	Protocol      int    `json:"protocol"`
	ClientVersion string `json:"clientVersion"`
	Token         string `json:"token"`
}

// Privilege describes the account the daemon runs as.
type Privilege struct {
	Elevated bool   `json:"elevated"`
	User     string `json:"user"`
}

// HelloResult tells the control plane what it is talking to before it asks for
// anything. A protocol mismatch is answered as an error, so a result is always
// a peer this build can work with.
type HelloResult struct {
	Protocol     int       `json:"protocol"`
	Version      string    `json:"version"`
	Platform     string    `json:"platform"`
	Arch         string    `json:"arch"`
	Host         string    `json:"host"`
	Capabilities []string  `json:"capabilities"`
	Privilege    Privilege `json:"privilege"`
	Executable   string    `json:"executable"`
	StartedAt    int64     `json:"startedAt"`
}

/* ───────────── Status ───────────── */

// Route is one route the daemon installed through the TUN.
type Route struct {
	Network string `json:"network"`
	Via     string `json:"via"`
	Metric  *int   `json:"metric,omitempty"`
}

// ByteCounts is the TUN's traffic since the daemon started.
type ByteCounts struct {
	In  int64 `json:"in"`
	Out int64 `json:"out"`
}

// DropCounts says where packets were discarded under load. A nonzero count is a
// performance boundary the UI shows rather than a silent loss.
type DropCounts struct {
	Tun   int64 `json:"tun"`
	Queue int64 `json:"queue"`
}

// CAInfo is the authority the daemon currently holds a fingerprint for.
type CAInfo struct {
	Fingerprint string `json:"fingerprint"`
	ExpiresAt   int64  `json:"expiresAt"`
}

// Heartbeat is how long the control plane has been silent, and whether the
// daemon has already decided the channel is lost.
type Heartbeat struct {
	LastAt *int64 `json:"lastAt"`
	Lost   bool   `json:"lost"`
}

// StatusResult is the whole of what the daemon is doing right now.
type StatusResult struct {
	State           string     `json:"state"`
	Interface       *string    `json:"interface,omitempty"`
	Addresses       []string   `json:"addresses"`
	Routes          []Route    `json:"routes"`
	BypassInterface *string    `json:"bypassInterface,omitempty"`
	Resolvers       []string   `json:"resolvers"`
	Flows           int64      `json:"flows"`
	Bytes           ByteCounts `json:"bytes"`
	Drops           DropCounts `json:"drops"`
	CA              *CAInfo    `json:"ca,omitempty"`
	// Proxy is where the explicit proxy listener is accepting, when it runs.
	Proxy       *ProxyParams `json:"proxy,omitempty"`
	Diagnostics []string     `json:"diagnostics"`
	Heartbeat   Heartbeat    `json:"heartbeat"`
}

/* ───────────── Certificate leaves ───────────── */

// LeafRequest asks the control plane's authority for one host's leaf.
type LeafRequest struct {
	Host    string   `json:"host"`
	Address string   `json:"address,omitempty"`
	ALPN    []string `json:"alpn,omitempty"`
}

// LeafResult is a signed leaf plus the key it was signed with. One stable key
// is shared by every Roar leaf so a single SPKI pin covers all of them.
type LeafResult struct {
	Certificate string `json:"certificate"`
	Key         string `json:"key"`
	SPKI        string `json:"spki"`
	ExpiresAt   int64  `json:"expiresAt"`
	Serial      string `json:"serial"`
}

/* ───────────── Rules ───────────── */

// HeaderMatch narrows a rule to one header.
type HeaderMatch struct {
	Name  string `json:"name"`
	Value string `json:"value,omitempty"`
}

// RuleMatch is the compiled predicate a rule runs.
type RuleMatch struct {
	Methods []string     `json:"methods"`
	URL     string       `json:"url,omitempty"`
	Hosts   []string     `json:"hosts"`
	Header  *HeaderMatch `json:"header,omitempty"`
	Status  []int        `json:"status"`
	// BodyContains is a pointer because the empty string is a condition of its
	// own in the reference engine: it matches every text body and fails every
	// binary one, which an absent condition does not do.
	BodyContains *string  `json:"bodyContains,omitempty"`
	Protocols    []string `json:"protocols"`
}

// RuleAction is one compiled step a rule takes.
type RuleAction struct {
	Type   string `json:"type"`
	Name   string `json:"name,omitempty"`
	Value  string `json:"value,omitempty"`
	URL    string `json:"url,omitempty"`
	To     string `json:"to,omitempty"`
	Status *int   `json:"status,omitempty"`
	// Headers keeps the order the author wrote them in, which is the order a
	// mock response sends them: a map would reorder them on every run.
	Headers  HeaderMap `json:"headers,omitempty"`
	Body     *string   `json:"body,omitempty"`
	MimeType string    `json:"mimeType,omitempty"`
	MS       *int      `json:"ms,omitempty"`
	Reason   *string   `json:"reason,omitempty"`
}

// Rule is one rule in the snapshot the daemon runs.
type Rule struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Order int    `json:"order"`
	// Enabled is a pointer so an older snapshot without it reads as enabled. A
	// disabled rule stays in the snapshot: the trace explains it as disabled,
	// exactly as the reference engine does.
	Enabled *bool `json:"enabled,omitempty"`
	// CreatedAt breaks ties between rules of equal order, as the reference
	// engine's sort does.
	CreatedAt int64        `json:"createdAt"`
	Stage     string       `json:"stage"`
	Match     RuleMatch    `json:"match"`
	Actions   []RuleAction `json:"actions"`
	Stop      bool         `json:"stop"`
}

// IsEnabled reports whether the rule runs.
func (r Rule) IsEnabled() bool { return r.Enabled == nil || *r.Enabled }

// RulesUpdateParams replaces the daemon's whole rule set atomically. A version
// older than the one already installed is refused so a reconnecting control
// plane cannot roll the engine back.
type RulesUpdateParams struct {
	Version int    `json:"version"`
	Rules   []Rule `json:"rules"`
}

// RulesUpdateResult reports what the daemon installed.
type RulesUpdateResult struct {
	Version  int `json:"version"`
	Accepted int `json:"accepted"`
}

/* ───────────── Flows ───────────── */

// Endpoint is one side of a flow's 5-tuple.
type Endpoint struct {
	Address string `json:"address"`
	Port    int    `json:"port"`
}

// ProcessInfo is a flow's owning process. Status is separate from Source so an
// unresolved flow still says which mechanism was tried.
type ProcessInfo struct {
	PID    int    `json:"pid"`
	Name   string `json:"name"`
	Path   string `json:"path,omitempty"`
	User   string `json:"user,omitempty"`
	// Signer is the publisher whose valid signature the executable carries:
	// the Authenticode subject on Windows, the codesign authority on macOS.
	// Absent for an unsigned file, before the background check has run, and
	// on Linux, whose executables carry no signature.
	Signer string `json:"signer,omitempty"`
	Source string `json:"source"`
	Status string `json:"status"`
}

// QUICInfo carries the connection facts a QUIC flow exposes without decryption.
type QUICInfo struct {
	Version        string `json:"version"`
	DCID           string `json:"dcid"`
	SCID           string `json:"scid"`
	ALPN           string `json:"alpn"`
	ZeroRTT        bool   `json:"zeroRtt"`
	Migrated       bool   `json:"migrated"`
	MigrationCount int    `json:"migrationCount"`
	ConnectionID   string `json:"connectionId"`
}

// DNSInfo carries a DNS exchange's question and answer summary.
type DNSInfo struct {
	QName      string   `json:"qname"`
	QType      string   `json:"qtype"`
	RCode      string   `json:"rcode"`
	Answers    []string `json:"answers"`
	DoH        bool     `json:"doh"`
	ECHPresent bool     `json:"echPresent"`
}

// FlowStart is a flow as the daemon first reports it. The control plane assigns
// the final id, keeps the history and masks values; the daemon names the flow
// so later updates and breakpoints address the same one.
type FlowStart struct {
	ID         string       `json:"id"`
	Source     string       `json:"source"`
	Protocol   string       `json:"protocol"`
	Transport  string       `json:"transport"`
	Scheme     string       `json:"scheme"`
	Method     string       `json:"method"`
	URL        string       `json:"url"`
	Host       string       `json:"host"`
	Port       int          `json:"port"`
	Client     Endpoint     `json:"client"`
	Server     Endpoint     `json:"server"`
	StartedAt  int64        `json:"startedAt"`
	Inspection string       `json:"inspection"`
	Process    *ProcessInfo `json:"process,omitempty"`
	QUIC       *QUICInfo    `json:"quic,omitempty"`
	DNS        *DNSInfo     `json:"dns,omitempty"`
	// RequestHeaders are the headers the client sent, with Roar's own tab and
	// flow headers removed, so the history shows the request while it is in
	// flight — paused at a breakpoint, or waiting for a slow server.
	RequestHeaders []Header `json:"requestHeaders,omitempty"`
	// TabID names the Roar browser tab that sent the request, read from the
	// tab header the daemon strips before forwarding.
	TabID *string `json:"tabId,omitempty"`
	// CaptureID names the live capture file that was recording when the flow
	// started, so the flow and its packets can be found from either side.
	// Empty while nothing is capturing.
	CaptureID string `json:"captureId,omitempty"`
}

// Header is one header field, in order and with duplicates preserved.
type Header struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// TLSInfo is what the daemon learned from the handshake it terminated and the
// one it opened upstream.
type TLSInfo struct {
	Version           *string `json:"version,omitempty"`
	Cipher            *string `json:"cipher,omitempty"`
	ALPN              *string `json:"alpn,omitempty"`
	UpstreamProtocol  *string `json:"upstreamProtocol,omitempty"`
	UpstreamReused    bool    `json:"upstreamReused"`
	UpstreamSubject   *string `json:"upstreamSubject,omitempty"`
	VerificationError *string `json:"verificationError,omitempty"`
}

// RuleTraceEntry is one rule's verdict, kept so the UI can explain a flow
// rather than only show its result.
type RuleTraceEntry struct {
	RuleID  string   `json:"ruleId"`
	Name    string   `json:"name"`
	Matched bool     `json:"matched"`
	Reasons []string `json:"reasons"`
	Actions []string `json:"actions"`
}

// BodyChunk is a bounded copy of a request or response body. Bodies never
// travel by reference: the daemon has no path parameter to name one.
//
// The bytes are as they travelled — still compressed when the message was —
// and the control plane decodes them for reading, the same way it decodes a
// body its own proxy captured, so a history row looks the same whichever path
// recorded it. Replaced marks a body a rule or a breakpoint wrote: it is UTF-8
// text, never compressed, whatever the headers claim.
type BodyChunk struct {
	Data      string `json:"data"`
	Encoding  string `json:"encoding"`
	Size      int64  `json:"size"`
	Truncated bool   `json:"truncated"`
	// ContentType and ContentEncoding are the message's own, so decoding does
	// not depend on which header list the control plane looks them up in.
	ContentType     *string `json:"contentType,omitempty"`
	ContentEncoding *string `json:"contentEncoding,omitempty"`
	Replaced        bool    `json:"replaced"`
	// Stored is how many bytes the daemon holds for the control plane to read
	// with flows.body, when the body was too large to travel inline in Data.
	Stored int64 `json:"stored"`
}

// Message is one WebSocket message or Server-Sent Event the daemon tapped.
type Message struct {
	Seq       int    `json:"seq"`
	At        int64  `json:"at"`
	Direction string `json:"direction"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	Bytes     int64  `json:"bytes"`
	Truncated bool   `json:"truncated"`
}

// Message directions and kinds, matching NetworkMessage.
const (
	DirectionUp   = "up"
	DirectionDown = "down"

	MessageText   = "text"
	MessageBinary = "binary"
	MessageEvent  = "event"
	MessageOpen   = "open"
	MessageClose  = "close"
	MessageNotice = "notice"
)

// Bodies is the pair kept for one flow.
type Bodies struct {
	Request  *BodyChunk `json:"request,omitempty"`
	Response *BodyChunk `json:"response,omitempty"`
}

// FlowFinish is the rest of a flow.
type FlowFinish struct {
	ID                string           `json:"id"`
	EndedAt           int64            `json:"endedAt"`
	Status            *int             `json:"status,omitempty"`
	StatusText        *string          `json:"statusText,omitempty"`
	RequestHeaders    []Header         `json:"requestHeaders"`
	ResponseHeaders   []Header         `json:"responseHeaders"`
	RequestBytes      int64            `json:"requestBytes"`
	ResponseBytes     int64            `json:"responseBytes"`
	MimeType          *string          `json:"mimeType,omitempty"`
	TLS               *TLSInfo         `json:"tls,omitempty"`
	Server            *Endpoint        `json:"server,omitempty"`
	UpstreamLocalPort *int             `json:"upstreamLocalPort,omitempty"`
	Rules             []string         `json:"rules"`
	RuleTrace         []RuleTraceEntry `json:"ruleTrace"`
	Error             *string          `json:"error,omitempty"`
	Mocked            bool             `json:"mocked"`
	WebSocket         bool             `json:"websocket"`
	SSE               bool             `json:"sse"`
	Rewritten         bool             `json:"rewritten"`
	Bodies            Bodies           `json:"bodies"`
	// Messages are the WebSocket messages or SSE events, bounded.
	Messages []Message `json:"messages"`
	// FinalURL is where the request was actually sent, when a rule or a
	// breakpoint moved it. The control plane records the move and its
	// credential consequences; the daemon only reports it.
	FinalURL *string `json:"finalUrl,omitempty"`
	// Inspection is what the daemon ended up able to see, when it differs
	// from what it reported at the start — a TLS flow whose client refused
	// the leaf ends as passthrough.
	Inspection *string `json:"inspection,omitempty"`
	// Protocol is the application protocol the exchange ended up speaking,
	// when it differs from the start: a TLS flow is reported as http/1.1 until
	// ALPN says h2.
	Protocol *string `json:"protocol,omitempty"`
	// QUIC is a QUIC flow's connection facts at its end: byte counts and
	// migration are only final then.
	QUIC *QUICInfo `json:"quic,omitempty"`
	// DNS is a DNS exchange's answer, or a DNS-over-HTTPS exchange's.
	DNS *DNSInfo `json:"dns,omitempty"`
	// Datagrams counts a UDP relay's datagrams in each direction.
	Datagrams *DatagramCounts `json:"datagrams,omitempty"`
	// Client is a QUIC flow's client endpoint at its end, when the client
	// migrated while the exchange ran.
	Client *Endpoint `json:"client,omitempty"`
}

// DatagramCounts are a UDP flow's datagram records: how many moved in each
// direction, how many the bounded queues dropped, and whether the first
// client datagram was a DTLS record (relayed blind).
type DatagramCounts struct {
	Sent     int64 `json:"sent"`
	Received int64 `json:"received"`
	Dropped  int64 `json:"dropped"`
	DTLS     bool  `json:"dtls"`
}

// BreakpointDetail is what a held exchange looks like, so the person or the
// agent can decide what it should carry from here. Values are unmasked: the
// control plane masks them for display.
type BreakpointDetail struct {
	FlowID        string   `json:"flowId"`
	Method        string   `json:"method"`
	URL           string   `json:"url"`
	Status        *int     `json:"status,omitempty"`
	Headers       []Header `json:"headers"`
	Body          *string  `json:"body"`
	BodyTruncated bool     `json:"bodyTruncated"`
	Reason        string   `json:"reason"`
	ExpiresAt     int64    `json:"expiresAt"`
}

func (d BreakpointDetail) MarshalJSON() ([]byte, error) {
	type plain BreakpointDetail
	return json.Marshal(plain(withEmptySlices(d)))
}

/* ───────────── Events ───────────── */

// Event is the discriminated union the daemon pushes. Only the fields relevant
// to Type are set; the control plane validates them against prowlEventSchema.
type Event struct {
	Type    string        `json:"type"`
	Seq     int64         `json:"seq"`
	Flow    *FlowStart    `json:"flow,omitempty"`
	Finish  *FlowFinish   `json:"-"`
	ID      string        `json:"id,omitempty"`
	Process *ProcessInfo  `json:"process,omitempty"`
	Status  *StatusResult `json:"status,omitempty"`
	Level   string        `json:"level,omitempty"`
	Message string        `json:"message,omitempty"`
	Reason  string        `json:"reason,omitempty"`
	Stage   string        `json:"stage,omitempty"`
	State   string        `json:"state,omitempty"`
	Path    *string       `json:"path,omitempty"`
	// Breakpoint describes a held exchange, for a breakpoint event.
	Breakpoint *BreakpointDetail `json:"breakpoint,omitempty"`
	// Messages are a flow's WebSocket messages so far, for a flow-updated
	// event while the socket is open.
	Messages []Message `json:"messages,omitempty"`
	// QUIC is a QUIC flow's current connection facts, for a flow-updated
	// event when the client migrated; Client is its new endpoint.
	QUIC   *QUICInfo `json:"quic,omitempty"`
	Client *Endpoint `json:"client,omitempty"`
	// Kind classifies a diagnostic (DiagnosticKind*), and Host names the host
	// it concerns, so the control plane can offer the fix — a passthrough
	// rule for a pinned or mutually authenticated host.
	Kind string `json:"kind,omitempty"`
	Host string `json:"host,omitempty"`
}

// Diagnostic kinds the daemon reports with a host the person can act on.
const (
	DiagnosticPinning     = "pinning"
	DiagnosticTLSUpstream = "tls-upstream"
	DiagnosticMTLS        = "mtls"
	DiagnosticECH         = "ech"
	DiagnosticQUIC        = "quic"
	DiagnosticDNS         = "dns"
	DiagnosticLeaf        = "trust"
	DiagnosticRuleOrigin  = "security"
	DiagnosticCapture     = "capture"
)

// MarshalJSON folds the finish payload into the wire's single `flow` field for
// flow-finished events, so one struct serves both event shapes without the
// control plane seeing a field its schema does not declare.
func (e Event) MarshalJSON() ([]byte, error) {
	type alias struct {
		Type       string            `json:"type"`
		Seq        int64             `json:"seq"`
		Flow       any               `json:"flow,omitempty"`
		ID         string            `json:"id,omitempty"`
		Process    *ProcessInfo      `json:"process,omitempty"`
		Status     *StatusResult     `json:"status,omitempty"`
		Level      string            `json:"level,omitempty"`
		Message    string            `json:"message,omitempty"`
		Reason     string            `json:"reason,omitempty"`
		Stage      string            `json:"stage,omitempty"`
		State      string            `json:"state,omitempty"`
		Path       *string           `json:"path,omitempty"`
		Breakpoint *BreakpointDetail `json:"breakpoint,omitempty"`
		Messages   []Message         `json:"messages,omitempty"`
		QUIC       *QUICInfo         `json:"quic,omitempty"`
		Client     *Endpoint         `json:"client,omitempty"`
		Kind       string            `json:"kind,omitempty"`
		Host       string            `json:"host,omitempty"`
	}
	out := alias{
		Breakpoint: e.Breakpoint,
		Messages:   e.Messages,
		QUIC:       e.QUIC,
		Client:     e.Client,
		Kind:       e.Kind,
		Host:       e.Host,
		Type:       e.Type,
		Seq:        e.Seq,
		ID:         e.ID,
		Process:    e.Process,
		Status:     e.Status,
		Level:      e.Level,
		Message:    e.Message,
		Reason:     e.Reason,
		Stage:      e.Stage,
		State:      e.State,
		Path:       e.Path,
	}
	if e.Type == EventFlowFinished && e.Finish != nil {
		out.Flow = e.Finish
	} else if e.Flow != nil {
		out.Flow = e.Flow
	}
	return json.Marshal(out)
}

// Event type names, matching the TypeScript discriminated union's `type`.
const (
	EventFlowStarted    = "flow-started"
	EventFlowFinished   = "flow-finished"
	EventFlowUpdated    = "flow-updated"
	EventState          = "state"
	EventDiagnostic     = "diagnostic"
	EventRoutesChanged  = "routes-changed"
	EventNetworkChanged = "network-changed"
	EventBreakpoint     = "breakpoint"
	// EventBreakpointReleased reports that a held exchange stopped waiting
	// without the control plane's decision: its client went away, it timed
	// out, or interception stopped.
	EventBreakpointReleased = "breakpoint-released"
	EventCapture            = "capture"
)

/* ───────────── Event replay ───────────── */

// EventsSinceParams asks for everything after the last sequence number the
// control plane saw. Zero means everything still buffered.
type EventsSinceParams struct {
	Seq int64 `json:"seq"`
}

// EventsSinceResult is a replay. Truncated means the requested sequence had
// already fallen out of the buffer, so the control plane must treat the gap as
// incomplete rather than pretending it saw everything.
type EventsSinceResult struct {
	Events    []json.RawMessage `json:"events"`
	Oldest    int64             `json:"oldest"`
	Latest    int64             `json:"latest"`
	Truncated bool              `json:"truncated"`
}

/* ───────────── Start / trust / breakpoints ───────────── */

// StartParams turns on interception. Every field has a meaning the person chose
// in Settings; none of them is inferred here.
type StartParams struct {
	Transparent bool    `json:"transparent"`
	Capture     bool    `json:"capture"`
	CaptureLan  bool    `json:"captureLan"`
	CaptureDir  *string `json:"captureDir,omitempty"`
	QUIC        bool    `json:"quic"`
	DNS         bool    `json:"dns"`
	BodyLimit   int     `json:"bodyLimit"`
	// UpstreamHTTP3 is auto, always or never: whether a request that did not
	// arrive over HTTP/3 may use HTTP/3 to an origin that advertised it, and
	// whether one that did may. Empty is auto.
	UpstreamHTTP3 string `json:"upstreamHttp3,omitempty"`
	// QUICTrust names the client processes that trust Roar's leaf for QUIC
	// (managed Chrome, the app's own browser): only their QUIC is terminated;
	// every other client's QUIC is relayed blind with its metadata, never
	// blocked and never forced to fall back. quic.trust replaces it later.
	QUICTrust []TrustedProcess `json:"quicTrust,omitempty"`
	// TLSTrust names the process trees whose TLS may be terminated when
	// DecryptScope is "trusted": the same shape as QUICTrust. tls.trust
	// replaces it later.
	TLSTrust []TrustedProcess `json:"tlsTrust,omitempty"`
	// ProtectedHosts are always relayed without decryption, whatever the
	// rules say: Roar's own AI providers and service endpoints.
	ProtectedHosts []string `json:"protectedHosts,omitempty"`
	// DecryptScope limits TLS termination: "trusted" terminates only for the
	// trees TLSTrust names; empty or "all" terminates for every client that
	// accepts the leaf.
	DecryptScope string `json:"decryptScope,omitempty"`
	// Decrypt terminates TLS with leaves from the control plane's authority.
	// Off, every TLS connection is relayed blind and recorded as passthrough —
	// the person chose not to decrypt HTTPS.
	Decrypt bool `json:"decrypt"`
	// Proxy runs the explicit HTTP proxy listener, for proxy mode or beside
	// the tunnel. Nil runs none.
	Proxy *ProxyParams `json:"proxy,omitempty"`
}

// TrustedProcess is a process tree whose QUIC the daemon may terminate: the
// root process and its descendants that run the same executable (a browser's
// network service). A descendant running another program — a tool the app
// started — is not trusted, since it never received Roar's pin.
type TrustedProcess struct {
	PID  int    `json:"pid"`
	Path string `json:"path"`
}

// QUICTrustParams replaces the set of trusted QUIC clients.
type QUICTrustParams struct {
	Processes []TrustedProcess `json:"processes"`
}

// QUICTrustResult reports how many trust entries the daemon holds.
type QUICTrustResult struct {
	Processes int `json:"processes"`
}

// TLSTrustParams replaces the process trees whose TLS may be terminated in
// the "trusted" decrypt scope.
type TLSTrustParams struct {
	Processes []TrustedProcess `json:"processes"`
}

// TLSTrustResult reports how many trusted tree entries the stack holds.
type TLSTrustResult struct {
	Processes int `json:"processes"`
}

// ProxyParams places the explicit proxy listener. It only ever listens on
// loopback: a proxy on a reachable address would be an open relay with the
// daemon's privileges.
type ProxyParams struct {
	Host string `json:"host"`
	// Port 0 asks the operating system for a free port; the status reports it.
	Port int `json:"port"`
}

// TrustParams installs or removes the authority in the OS trust store. The
// daemon never generates a CA; it only places the one it is given.
type TrustParams struct {
	Certificate string `json:"certificate"`
	Remove      bool   `json:"remove"`
}

// TrustResult reports where the authority ended up.
type TrustResult struct {
	Installed   bool   `json:"installed"`
	Store       string `json:"store"`
	Fingerprint string `json:"fingerprint"`
}

// BreakpointResumeParams releases a held exchange with whatever the person or
// the agent decided.
//
// It mirrors the control plane's breakpoint decision: a patch, not a
// replacement, so a masked header shown to the person never overwrites the
// value it hid. Exactly one outcome applies — continue with the patch, answer
// with a mock, drop the exchange, or end it because the hold expired or was
// refused (Expired, Reject).
type BreakpointResumeParams struct {
	ID            string          `json:"id"`
	Stage         string          `json:"stage"`
	URL           *string         `json:"url,omitempty"`
	Headers       []Header        `json:"headers,omitempty"`
	RemoveHeaders []string        `json:"removeHeaders,omitempty"`
	Body          *string         `json:"body,omitempty"`
	Mock          *BreakpointMock `json:"mock,omitempty"`
	Drop          bool            `json:"drop"`
	// Expired ends the exchange the way an unanswered breakpoint does.
	Expired bool `json:"expired"`
	// Reject answers the exchange with a 503 carrying this message: the control
	// plane could not hold it (too many paused flows).
	Reject *string `json:"reject,omitempty"`
}

// BreakpointMock answers a held exchange instead of forwarding it.
type BreakpointMock struct {
	Status   int       `json:"status"`
	Headers  HeaderMap `json:"headers,omitempty"`
	Body     *string   `json:"body,omitempty"`
	MimeType string    `json:"mimeType,omitempty"`
}

// BreakpointInfo is a flow currently held at a breakpoint.
type BreakpointInfo struct {
	ID    string `json:"id"`
	Stage string `json:"stage"`
	Since int64  `json:"since"`
}

// BreakpointsResult lists what is held.
type BreakpointsResult struct {
	Breakpoints []BreakpointInfo `json:"breakpoints"`
}

/* ───────────── Flow bodies ───────────── */

// FlowBodyParams reads one chunk of a finished flow's body.
type FlowBodyParams struct {
	ID     string `json:"id"`
	Part   string `json:"part"`
	Offset int    `json:"offset"`
	Length int    `json:"length"`
}

// FlowBodyResult is one chunk, base64. Done means the chunk ends the body, and
// the daemon has released it.
type FlowBodyResult struct {
	Data   string `json:"data"`
	Offset int    `json:"offset"`
	Total  int    `json:"total"`
	Done   bool   `json:"done"`
}

/* ───────────── Capture ───────────── */

// CaptureInfo describes one capture file the daemon wrote.
type CaptureInfo struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   *int64 `json:"endedAt,omitempty"`
	Bytes     int64  `json:"bytes"`
	Packets   int64  `json:"packets"`
	Drops     int64  `json:"drops"`
	Active    bool   `json:"active"`
	// Recovered marks a file the daemon did not close: it stopped while the
	// capture was running. Its packets and times were read back from the
	// file, its tail may be cut short, and how many packets were dropped
	// before the stop is unknown, so Drops is zero for it.
	Recovered bool `json:"recovered,omitempty"`
}

// CapturesResult lists captures, newest first.
type CapturesResult struct {
	Captures []CaptureInfo `json:"captures"`
}

// CaptureReadParams names a capture file and the window of packets to read.
// Offset is a packet index, not a byte offset: a capture's packets are decoded
// server-side so the control plane never reads an unbounded file into memory.
type CaptureReadParams struct {
	ID string `json:"id"`
	// Offset is a packet index and Limit a packet count; Raw asks each packet
	// in the window to carry its first bytes, bounded by MaxCaptureRawBytes.
	Offset int  `json:"offset"`
	Limit  int  `json:"limit"`
	Raw    bool `json:"raw,omitempty"`
}

// CaptureDNS is a DNS exchange as decoded from one packet: the first question
// and a bounded answer summary. A message that cannot be decoded is left out
// rather than reported with fields that might be wrong.
type CaptureDNS struct {
	QName   string   `json:"qname"`
	QType   string   `json:"qtype"`
	RCode   string   `json:"rcode"`
	Answers []string `json:"answers"`
}

// CaptureQUIC is a QUIC long header's connection facts. It is metadata only:
// the packet is still encrypted.
type CaptureQUIC struct {
	Version string `json:"version"`
	DCID    string `json:"dcid"`
	SCID    string `json:"scid"`
}

// CapturePacket is one decoded packet from a capture file.
type CapturePacket struct {
	// Index is the packet's position in the capture, counting from zero.
	Index int64 `json:"index"`
	// At is the packet's wall-clock time in milliseconds. Nanoseconds would
	// exceed the exact integer range of a JSON number in the control plane.
	At         int64  `json:"at"`
	Direction  string `json:"direction"`
	Length     int    `json:"length"`
	Transport  string `json:"transport"`
	Protocol   string `json:"protocol"`
	Source     string `json:"source"`
	SourcePort int    `json:"sourcePort"`
	// Destination and DestinationPort are the original destination the host
	// addressed, not the daemon's upstream socket.
	Destination     string       `json:"destination"`
	DestinationPort int          `json:"destinationPort"`
	DNS             *CaptureDNS  `json:"dns,omitempty"`
	QUIC            *CaptureQUIC `json:"quic,omitempty"`
	// FlowID, PID and Flags carry what the capture's own EPB comment recorded
	// when the packet was written: the flow the tunnel's packet belonged to,
	// the process the flow was attributed to, and a TCP segment's flags. A
	// packet the daemon could not join to a flow leaves FlowID empty and PID
	// zero rather than guessing.
	FlowID string `json:"flowId,omitempty"`
	PID    int    `json:"pid,omitempty"`
	Flags  []string `json:"flags,omitempty"`
	// Origin says which packet source captured this packet: tunnel (the
	// daemon's interception), upstream (the socket tee, for the daemon's own
	// connections to origins) or device (the platform's packet source).
	Origin string `json:"origin,omitempty"`
	// LocalPort is the daemon socket's own port on an upstream packet, which
	// joins it to the flow-finished event's upstream local port.
	LocalPort int `json:"localPort,omitempty"`
	// Raw is the packet's first bytes, base64, when a read or query asked for
	// them. It is bounded by MaxCaptureRawBytes and exists so the app can
	// show a hex/ASCII view of the exact evidence without exporting the file.
	Raw string `json:"raw,omitempty"`
}

// CaptureFlow is one flow a capture recorded in its flows sidecar. It is the
// file's own record of what it captured, so a capture read remains meaningful
// after the flows that produced it have left the flow history. Type says what
// the line recorded — a start, an attribution update or a finish — and is
// empty on a read result, where the lines have been merged.
type CaptureFlow struct {
	Type       string `json:"type,omitempty"`
	ID         string `json:"id"`
	Protocol   string `json:"protocol"`
	Transport  string `json:"transport,omitempty"`
	Client     string `json:"client,omitempty"`
	Server     string `json:"server,omitempty"`
	Host       string `json:"host,omitempty"`
	PID        int    `json:"pid,omitempty"`
	Process    string `json:"process,omitempty"`
	StartedAt  int64  `json:"startedAt"`
	EndedAt    int64  `json:"endedAt,omitempty"`
	SentBytes  int64  `json:"sentBytes,omitempty"`
	RecvBytes  int64  `json:"receivedBytes,omitempty"`
	Inspection string `json:"inspection,omitempty"`
}

// CaptureReadResult is one window of a capture. Done means the window reached
// the end of the file's readable blocks. Flows is the file's own flow record,
// read once from its sidecar; a capture without one reports an empty list.
type CaptureReadResult struct {
	Packets    []CapturePacket `json:"packets"`
	NextOffset int             `json:"nextOffset"`
	Done       bool            `json:"done"`
	Flows      []CaptureFlow   `json:"flows"`
}

// PacketsQueryParams filters a capture's packets. Every filter is optional;
// an empty filter returns every packet. Offset and Limit apply after filtering.
type PacketsQueryParams struct {
	CaptureID string `json:"captureId"`
	Protocol  string `json:"protocol,omitempty"`
	Transport string `json:"transport,omitempty"`
	// Address matches either side of the 5-tuple exactly.
	Address   string `json:"address,omitempty"`
	Port      int    `json:"port,omitempty"`
	Direction string `json:"direction,omitempty"`
	// SinceMs and UntilMs bound the packet's wall-clock time in milliseconds.
	SinceMs   int64  `json:"sinceMs,omitempty"`
	UntilMs   int64  `json:"untilMs,omitempty"`
	MinLength int    `json:"minLength,omitempty"`
	// FlowID matches the flow id the packet's EPB comment recorded.
	FlowID string `json:"flowId,omitempty"`
	// Raw asks each matching packet to carry its first bytes, bounded by
	// MaxCaptureRawBytes, so the control plane can show the exact evidence.
	Raw    bool `json:"raw,omitempty"`
	Offset int  `json:"offset"`
	Limit  int  `json:"limit"`
}

// PacketsQueryResult is one window of a filtered query. Scanned is how many
// packets the daemon decoded to answer it, so a person can tell a slow filter
// from an empty one.
type PacketsQueryResult struct {
	Packets    []CapturePacket `json:"packets"`
	NextOffset int             `json:"nextOffset"`
	Done       bool            `json:"done"`
	Scanned    int64           `json:"scanned"`
}

// CaptureExportParams reads a window of a capture's raw pcapng bytes. The
// control plane cannot read the service-only capture directory itself, so the
// daemon hands the file over in bounded chunks.
type CaptureExportParams struct {
	ID     string `json:"id"`
	Offset int64  `json:"offset"`
	Length int64  `json:"length"`
}

// CaptureExportResult is one chunk of raw file bytes, base64. Total is the
// file's size.
type CaptureExportResult struct {
	Data   string `json:"data"`
	Offset int64  `json:"offset"`
	Total  int64  `json:"total"`
	Done   bool   `json:"done"`
}

// CaptureRemoveParams deletes one capture file and its sidecar. A capture that
// is still being written is refused.
type CaptureRemoveParams struct {
	ID string `json:"id"`
}

// CaptureRemoveResult says whether a file was deleted.
type CaptureRemoveResult struct {
	Removed bool `json:"removed"`
}

/* ───────────── Processes ───────────── */

// ProcessEntry is one process the daemon can attribute traffic to.
type ProcessEntry struct {
	PID    int    `json:"pid"`
	Name   string `json:"name"`
	Path   string `json:"path,omitempty"`
	User   string `json:"user,omitempty"`
	Source string `json:"source"`
}

// ProcessesResult lists processes the daemon currently knows about.
type ProcessesResult struct {
	Processes []ProcessEntry `json:"processes"`
}

/* ───────────── Doctor ───────────── */

// DoctorCheck is one self-check the daemon ran, and what it found.
type DoctorCheck struct {
	ID      string `json:"id"`
	Status  string `json:"status"` // ok | warning | failed
	Message string `json:"message"`
	Fix     string `json:"fix,omitempty"`
}

// DoctorResult is the daemon's own health report, with a fix for anything
// broken so a person can act on it rather than only learn about it.
type DoctorResult struct {
	OK     bool          `json:"ok"`
	Checks []DoctorCheck `json:"checks"`
}

// DoctorParams asks for a health report. Fix asks the daemon to remove the
// route state a crashed run left behind; it is refused while interception is
// running, whose routes are live and not leftovers.
type DoctorParams struct {
	Fix bool `json:"fix"`
}

// Doctor check statuses.
const (
	CheckOK      = "ok"
	CheckWarning = "warning"
	CheckFailed  = "failed"
)
