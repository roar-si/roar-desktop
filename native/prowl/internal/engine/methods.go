package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// Methods is the table the daemon answers. It is built from the components this
// build actually has: a method whose subsystem is absent is not offered, so the
// control plane sees a boundary instead of a failure it cannot explain.
func (e *Engine) Methods(tokens *control.TokenSet) []control.Method {
	methods := []control.Method{
		{Name: control.MethodHello, Handle: helloHandler(e, tokens)},
		{Name: "system.status", Handle: e.handleStatus},
		{Name: "system.start", Handle: e.handleStart, Timeout: 60 * time.Second},
		{Name: "system.stop", Handle: e.handleStop, Timeout: 60 * time.Second},
		{Name: "system.doctor", Handle: e.handleDoctor},
	}
	if e.components.Trust != nil {
		methods = append(methods,
			control.Method{Name: "ca.installTrust", Handle: e.handleTrust, Timeout: 60 * time.Second},
			control.Method{Name: "ca.uninstallTrust", Handle: e.handleTrust, Timeout: 60 * time.Second},
		)
	}
	if e.components.Rules != nil {
		methods = append(methods, control.Method{Name: "rules.update", Handle: e.handleRules})
	}
	if e.components.QUICTrust != nil {
		methods = append(methods, control.Method{Name: "quic.trust", Handle: e.handleQUICTrust})
	}
	if e.components.TLSTrust != nil {
		methods = append(methods, control.Method{Name: "tls.trust", Handle: e.handleTLSTrust})
	}
	if e.components.Breakpoints != nil {
		methods = append(methods,
			control.Method{Name: "breakpoints.resume", Handle: e.handleResumeBreakpoint},
			control.Method{Name: "breakpoints.clear", Handle: e.handleClearBreakpoints},
		)
	}
	if e.components.Captures != nil {
		methods = append(methods,
			control.Method{Name: "capture.start", Handle: e.handleCaptureStart, Timeout: 60 * time.Second},
			control.Method{Name: "capture.stop", Handle: e.handleCaptureStop, Timeout: 60 * time.Second},
			control.Method{Name: "capture.list", Handle: e.handleCaptureList},
		)
		// The read side depends on a capture directory the control plane cannot
		// read itself. It is offered only when the sink can serve it, so a
		// build without a reader reports the boundary instead of failing late.
		if reader, ok := e.components.Captures.(CaptureReader); ok {
			methods = append(methods,
				control.Method{Name: "capture.read", Handle: captureReadHandler(reader)},
				control.Method{Name: "capture.export", Handle: captureExportHandler(reader), Timeout: 60 * time.Second},
				control.Method{Name: "capture.remove", Handle: captureRemoveHandler(reader)},
				control.Method{Name: "packets.query", Handle: packetsQueryHandler(reader)},
			)
		}
	}
	if e.components.Processes != nil {
		methods = append(methods, control.Method{Name: "processes.list", Handle: e.handleProcesses})
	}
	if e.components.Bodies != nil {
		methods = append(methods, control.Method{Name: "flows.body", Handle: e.handleFlowBody})
	}
	if e.components.Sender != nil {
		// send.execute waits for a server; its own timeout bounds it, and the
		// method's deadline sits just above the longest one a send may ask for.
		methods = append(methods,
			control.Method{Name: "send.upload", Handle: e.handleSendUpload},
			control.Method{Name: "send.plan", Handle: e.handleSendPlan, Timeout: 60 * time.Second},
			control.Method{Name: "send.authorize", Handle: e.handleSendAuthorize},
			control.Method{Name: "send.execute", Handle: e.handleSendExecute, Timeout: time.Duration(ipc.MaxSendTimeoutMs)*time.Millisecond*2 + 30*time.Second},
		)
	}
	return methods
}

// handleFlowBody returns one chunk of a finished flow's body. Bodies never
// travel inside an event; the control plane reads them here, at most 256 KiB
// at a time, while it ingests the flow.
func (e *Engine) handleFlowBody(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.FlowBodyParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The body parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	data, total, err := e.components.Bodies.Read(request.ID, request.Part, request.Offset, request.Length)
	if err != nil {
		return nil, wire.Errorf(wire.ErrNotFound, "%s", err.Error())
	}
	return ipc.FlowBodyResult{
		Data:   base64.StdEncoding.EncodeToString(data),
		Offset: request.Offset,
		Total:  total,
		Done:   request.Offset+len(data) >= total,
	}, nil
}

// handleSendUpload receives one chunk of a request body larger than send.plan
// carries inline.
func (e *Engine) handleSendUpload(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.SendUploadParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The upload parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return e.components.Sender.Upload(request)
}

// handleSendPlan decides a send and holds the plan.
func (e *Engine) handleSendPlan(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.SendPlanParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The send parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return e.components.Sender.Plan(ctx, request)
}

// handleSendAuthorize mints the one-time token for an approved plan.
func (e *Engine) handleSendAuthorize(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.SendAuthorizeParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The authorization parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return e.components.Sender.Authorize(request)
}

// handleSendExecute runs a plan the daemon holds.
func (e *Engine) handleSendExecute(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.SendExecuteParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The execution parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return e.components.Sender.Execute(ctx, request)
}

// helloHandler answers the handshake. It is the only method a connection may
// call before authenticating, and it authenticates only after the token matches
// in constant time and the protocol versions agree.
func helloHandler(e *Engine, tokens *control.TokenSet) control.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.HelloParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The handshake parameters are not valid.")
		}
		if !tokens.Verify(request.Token) {
			return nil, wire.Errorf(wire.ErrPipeAuth, "The install token does not match. Reinstall Roar, or run `roar-prowl doctor` to repair the service.")
		}
		if request.Protocol != wire.ProtocolVersion {
			return nil, wire.ErrorWithDetail(wire.ErrProtocol,
				fmt.Sprintf("Roar speaks control protocol %d and this daemon speaks %d.", request.Protocol, wire.ProtocolVersion),
				map[string]any{"client": request.Protocol, "daemon": wire.ProtocolVersion})
		}
		control.SetAuthenticated(ctx)
		capabilities := make([]string, len(e.config.Capabilities))
		copy(capabilities, e.config.Capabilities)
		return ipc.HelloResult{
			Protocol:     wire.ProtocolVersion,
			Version:      e.config.Version,
			Platform:     e.config.Platform,
			Arch:         e.config.Arch,
			Host:         e.config.Host,
			Capabilities: capabilities,
			Privilege:    ipc.Privilege{Elevated: e.config.Elevated, User: e.config.User},
			Executable:   e.config.Executable,
			StartedAt:    e.config.StartedAt.UnixMilli(),
		}, nil
	}
}

func (e *Engine) handleStatus(context.Context, json.RawMessage) (any, *wire.Error) {
	return e.Status(), nil
}

func (e *Engine) handleStart(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.StartParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The start parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return e.Start(ctx, request)
}

func (e *Engine) handleStop(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
	return e.Stop(ctx)
}

func (e *Engine) handleDoctor(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.DoctorParams
	if len(params) > 0 {
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The doctor parameters are not valid.")
		}
	}
	result, refusal := e.Doctor(ctx)
	if refusal != nil {
		return nil, refusal
	}
	if request.Fix {
		check := e.Repair(ctx)
		result.Checks = append(result.Checks, check)
		if check.Status == ipc.CheckFailed {
			result.OK = false
		}
	}
	return result, nil
}

func (e *Engine) handleTrust(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	if e.components.Trust == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build cannot change the system trust store.")
	}
	var request ipc.TrustParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The trust parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	var (
		result ipc.TrustResult
		err    error
	)
	if request.Remove {
		result, err = e.components.Trust.Uninstall(ctx, request.Certificate)
	} else {
		result, err = e.components.Trust.Install(ctx, request.Certificate)
	}
	if err != nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "%s", err.Error())
	}
	return result, nil
}

// handleQUICTrust replaces the trusted QUIC clients. The entries name
// processes the app itself started; the daemon only ever uses them to decide
// whether terminating a client's QUIC would be accepted, never to grant
// anything else.
func (e *Engine) handleQUICTrust(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.QUICTrustParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The QUIC trust parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return ipc.QUICTrustResult{Processes: e.components.QUICTrust.SetQUICTrust(request.Processes)}, nil
}

// handleTLSTrust replaces the trusted TLS process trees. The entries name
// processes the app itself started; like quic.trust, they only ever decide
// whether terminating a client's TLS would be accepted, never to grant
// anything else.
func (e *Engine) handleTLSTrust(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.TLSTrustParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The TLS trust parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	return ipc.TLSTrustResult{Processes: e.components.TLSTrust.SetTLSTrust(request.Processes)}, nil
}

func (e *Engine) handleRules(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	if e.components.Rules == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build has no rule engine.")
	}
	var request ipc.RulesUpdateParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The rule snapshot is not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	result, err := e.components.Rules.Update(ctx, request)
	if err != nil {
		return nil, wire.Errorf(wire.ErrInvalidArgument, "%s", err.Error())
	}
	return result, nil
}

func (e *Engine) handleResumeBreakpoint(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	if e.components.Breakpoints == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build has no breakpoints.")
	}
	var request ipc.BreakpointResumeParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The breakpoint parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	result, err := e.components.Breakpoints.Resume(ctx, request)
	if err != nil {
		return nil, wire.Errorf(wire.ErrNotFound, "%s", err.Error())
	}
	return result, nil
}

func (e *Engine) handleClearBreakpoints(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
	if e.components.Breakpoints == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build has no breakpoints.")
	}
	result, err := e.components.Breakpoints.Clear(ctx)
	if err != nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "%s", err.Error())
	}
	return result, nil
}

func (e *Engine) handleCaptureStart(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
	if e.components.Captures == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build cannot write packet captures.")
	}
	var request ipc.CaptureStartParams
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, wire.InvalidParams("The capture parameters are not valid.")
	}
	if err := request.Validate(); err != nil {
		return nil, wire.InvalidParams(err.Error())
	}
	dir, refusal := e.captureDir(request.Dir)
	if refusal != nil {
		return nil, refusal
	}
	request.Dir = dir
	result, err := e.components.Captures.Start(ctx, request)
	if err != nil {
		return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
	}
	return result, nil
}

func (e *Engine) handleCaptureStop(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
	if e.components.Captures == nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "This build cannot write packet captures.")
	}
	result, err := e.components.Captures.Stop(ctx)
	if err != nil {
		return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
	}
	return result, nil
}

func (e *Engine) handleCaptureList(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
	if e.components.Captures == nil {
		return ipc.CapturesResult{Captures: []ipc.CaptureInfo{}}, nil
	}
	result, err := e.components.Captures.List(ctx)
	if err != nil {
		return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
	}
	if result.Captures == nil {
		result.Captures = []ipc.CaptureInfo{}
	}
	return result, nil
}

// captureReadHandler serves one window of a capture's decoded packets.
func captureReadHandler(reader CaptureReader) control.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.CaptureReadParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The capture read parameters are not valid.")
		}
		if err := request.Validate(); err != nil {
			return nil, wire.InvalidParams(err.Error())
		}
		result, err := reader.Read(ctx, request)
		if err != nil {
			return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
		}
		if result.Packets == nil {
			result.Packets = []ipc.CapturePacket{}
		}
		return result, nil
	}
}

// captureExportHandler serves a chunk of a capture's raw pcapng bytes.
func captureExportHandler(reader CaptureReader) control.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.CaptureExportParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The capture export parameters are not valid.")
		}
		if err := request.Validate(); err != nil {
			return nil, wire.InvalidParams(err.Error())
		}
		result, err := reader.Export(ctx, request)
		if err != nil {
			return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
		}
		return result, nil
	}
}

// captureRemoveHandler deletes one finished capture.
func captureRemoveHandler(reader CaptureReader) control.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.CaptureRemoveParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The capture remove parameters are not valid.")
		}
		if err := request.Validate(); err != nil {
			return nil, wire.InvalidParams(err.Error())
		}
		result, err := reader.Remove(ctx, request)
		if err != nil {
			return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
		}
		return result, nil
	}
}

// packetsQueryHandler serves a filtered window of a capture's packets.
func packetsQueryHandler(reader CaptureReader) control.Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.PacketsQueryParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The packet query parameters are not valid.")
		}
		if err := request.Validate(); err != nil {
			return nil, wire.InvalidParams(err.Error())
		}
		result, err := reader.Query(ctx, request)
		if err != nil {
			return nil, wire.Errorf(wire.ErrCapture, "%s", err.Error())
		}
		if result.Packets == nil {
			result.Packets = []ipc.CapturePacket{}
		}
		return result, nil
	}
}

func (e *Engine) handleProcesses(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
	if e.components.Processes == nil {
		return ipc.ProcessesResult{Processes: []ipc.ProcessEntry{}}, nil
	}
	result, err := e.components.Processes.List(ctx)
	if err != nil {
		return nil, wire.Errorf(wire.ErrUnavailable, "%s", err.Error())
	}
	if result.Processes == nil {
		result.Processes = []ipc.ProcessEntry{}
	}
	return result, nil
}

// captureDir resolves where a capture is written. A directory the control
// plane names must live inside the one the installer created, so a
// compromised control plane cannot make the daemon write anywhere; naming none
// means the installer's own.
func (e *Engine) captureDir(requested *string) (*string, *wire.Error) {
	if requested != nil && e.config.CaptureDir != "" && !withinDir(*requested, e.config.CaptureDir) {
		return nil, wire.InvalidParams("The capture directory must be inside the daemon's own directory.")
	}
	if requested == nil && e.config.CaptureDir != "" {
		dir := e.config.CaptureDir
		return &dir, nil
	}
	if requested == nil {
		return nil, wire.InvalidParams("No capture directory is configured for the daemon.")
	}
	return requested, nil
}

// withinDir reports whether path is inside dir, resolving symlinks so a link
// cannot be used to escape the daemon's directory. A path that does not exist
// yet is resolved from its nearest existing parent, which is enough to decide
// containment because the remainder cannot contain a link.
func withinDir(path, dir string) bool {
	dirAbs, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	pathAbs, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		parent := filepath.Dir(absolute)
		parentAbs, parentErr := filepath.EvalSymlinks(parent)
		if parentErr != nil {
			return false
		}
		pathAbs = filepath.Join(parentAbs, filepath.Base(absolute))
	}
	relative, err := filepath.Rel(dirAbs, pathAbs)
	if err != nil {
		return false
	}
	if relative == "." {
		return true
	}
	if filepath.IsAbs(relative) {
		return false
	}
	// A `..` at the head is the only way Rel can spell a path outside dir.
	return !strings.HasPrefix(relative, "..")
}
