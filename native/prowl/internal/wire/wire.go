// Package wire carries the messages Roar's control plane and the prowl daemon
// exchange over their local channel: JSON-RPC 2.0 objects, each prefixed with
// its length so a reader never has to parse a stream to find a boundary.
//
// The transport is authenticated by the operating system (a named pipe ACL on
// Windows, a root-owned socket with peer credentials elsewhere) and by a
// per-install token carried in the handshake. A request never names a path, a
// command or an executable: the method set is closed and every parameter is
// validated by its handler.
package wire

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// ProtocolVersion is bumped whenever a message's meaning changes in a way an
// older peer would misread. Peers negotiate it in system.hello and refuse to
// run a capture they do not both understand.
//
// Version 4 moves network_send's execution into the daemon: send.plan,
// send.authorize, send.upload and send.execute, with approval tokens the
// daemon itself mints and verifies. An older peer would execute a send the
// daemon never checked, so the versions must agree.
const ProtocolVersion = 4

// MaxFrame bounds one message. Bodies travel in chunks of at most
// BodyChunkBytes, so this is far above any single legitimate message and low
// enough that a hostile peer cannot make the daemon allocate without limit.
const MaxFrame = 8 << 20

// BodyChunkBytes is the largest body slice sent in one message.
const BodyChunkBytes = 256 << 10

// JSON-RPC 2.0 reserved codes.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternal       = -32603
	// CodeApplication covers every daemon refusal. Data.Code names it.
	CodeApplication = -32000
)

// Application error codes, as the control plane reports and the UI explains.
const (
	ErrNoPrivilege     = "E_NO_PRIVILEGE"
	ErrTun             = "E_TUN"
	ErrRouteConflict   = "E_ROUTE_CONFLICT"
	ErrVpnDetected     = "E_VPN_DETECTED"
	ErrPipeAuth        = "E_PIPE_AUTH"
	ErrProtocol        = "E_PROTOCOL"
	ErrCaUnavailable   = "E_CA_UNAVAILABLE"
	ErrCapture         = "E_CAPTURE"
	ErrUnavailable     = "E_UNAVAILABLE"
	ErrInvalidArgument = "E_INVALID_ARGUMENT"
	ErrStopped         = "E_STOPPED"
	ErrAlreadyRunning  = "E_ALREADY_RUNNING"
	ErrNotFound        = "E_NOT_FOUND"
	// The send boundary's refusals. Each names what the control plane must do
	// next: choose a credential policy, obtain a person's approval, or accept
	// that the destination cannot be reached.
	ErrSendPolicyRequired   = "E_SEND_POLICY_REQUIRED"
	ErrSendApprovalRequired = "E_SEND_APPROVAL_REQUIRED"
	ErrApprovalInvalid      = "E_APPROVAL_INVALID"
	ErrSendBlocked          = "E_SEND_BLOCKED"
	ErrSendDNS              = "E_SEND_DNS"
	ErrSendUpstream         = "E_SEND_UPSTREAM"
)

// Request is one JSON-RPC call. ID is absent on a notification, which the
// daemon never answers.
type Request struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id,omitempty"`
	Method  string           `json:"method"`
	Params  json.RawMessage  `json:"params,omitempty"`
}

// Response answers a Request. Exactly one of Result and Error is set.
type Response struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id"`
	Result  any              `json:"result,omitempty"`
	Error   *Error           `json:"error,omitempty"`
}

// MarshalJSON encodes exactly one of the two members, as JSON-RPC 2.0 requires:
// a success always carries "result" — null when the method has no value, such
// as the heartbeat — and a failure carries "error" and no "result". The struct
// tags alone cannot say that: omitempty dropped a nil result entirely, and a
// control plane that validates the contract then saw neither member, rejected
// the heartbeat's answer and dropped the channel.
func (r Response) MarshalJSON() ([]byte, error) {
	if r.Error != nil {
		return json.Marshal(struct {
			JSONRPC string           `json:"jsonrpc"`
			ID      *json.RawMessage `json:"id"`
			Error   *Error           `json:"error"`
		}{r.JSONRPC, r.ID, r.Error})
	}
	return json.Marshal(struct {
		JSONRPC string           `json:"jsonrpc"`
		ID      *json.RawMessage `json:"id"`
		Result  any              `json:"result"`
	}{r.JSONRPC, r.ID, r.Result})
}

// Notification is an event the daemon pushes to the control plane.
type Notification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

// Error is a JSON-RPC error. Data carries the daemon's typed code and whatever
// detail the person or the agent needs to act on it.
type Error struct {
	Code    int      `json:"code"`
	Message string   `json:"message"`
	Data    *Details `json:"data,omitempty"`
}

// Details is an error's machine-readable part.
type Details struct {
	// Code is one of the Err* constants above.
	Code string `json:"code"`
	// Detail is method-specific: which route conflicted, which host failed,
	// what the person can change.
	Detail map[string]any `json:"detail,omitempty"`
}

func (e *Error) Error() string {
	if e.Data != nil && e.Data.Code != "" {
		return fmt.Sprintf("%s: %s", e.Data.Code, e.Message)
	}
	return e.Message
}

// Errorf builds an application error.
func Errorf(code, format string, args ...any) *Error {
	return &Error{Code: CodeApplication, Message: fmt.Sprintf(format, args...), Data: &Details{Code: code}}
}

// ErrorWithDetail builds an application error that carries structured detail.
func ErrorWithDetail(code, message string, detail map[string]any) *Error {
	return &Error{Code: CodeApplication, Message: message, Data: &Details{Code: code, Detail: detail}}
}

// InvalidParams reports a parameter the handler would not accept.
func InvalidParams(message string) *Error {
	return &Error{Code: CodeInvalidParams, Message: message, Data: &Details{Code: ErrInvalidArgument}}
}

// UnknownMethod reports a method outside the closed table. It uses JSON-RPC's
// own code so a generic client behaves correctly, and carries the daemon's
// typed code so the control plane can report it the same way as any other
// refusal.
func UnknownMethod(method string) *Error {
	return &Error{
		Code:    CodeMethodNotFound,
		Message: "The daemon does not offer that method.",
		Data:    &Details{Code: ErrInvalidArgument, Detail: map[string]any{"method": method}},
	}
}

// NewResult builds a successful response for id.
func NewResult(id *json.RawMessage, result any) Response {
	return Response{JSONRPC: "2.0", ID: id, Result: result}
}

// NewError builds a failed response for id.
func NewError(id *json.RawMessage, err *Error) Response {
	return Response{JSONRPC: "2.0", ID: id, Error: err}
}

// NewNotification builds an event.
func NewNotification(method string, params any) Notification {
	return Notification{JSONRPC: "2.0", Method: method, Params: params}
}

// ErrFrameTooLarge is returned by ReadFrame when a peer announces a frame above
// MaxFrame. The stream is unusable afterwards and the caller must close it.
var ErrFrameTooLarge = errors.New("wire: frame exceeds the maximum size")

// ReadFrame reads one length-prefixed message. The returned slice is freshly
// allocated and belongs to the caller.
func ReadFrame(r io.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(header[:])
	if size == 0 {
		return nil, errors.New("wire: empty frame")
	}
	if size > MaxFrame {
		return nil, ErrFrameTooLarge
	}
	frame := make([]byte, size)
	if _, err := io.ReadFull(r, frame); err != nil {
		return nil, err
	}
	return frame, nil
}

// WriteFrame writes one length-prefixed message.
func WriteFrame(w io.Writer, payload []byte) error {
	if len(payload) == 0 || len(payload) > MaxFrame {
		return ErrFrameTooLarge
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

// Encode marshals a message for the wire.
func Encode(message any) ([]byte, error) {
	payload, err := json.Marshal(message)
	if err != nil {
		return nil, fmt.Errorf("wire: encoding a message: %w", err)
	}
	if len(payload) > MaxFrame {
		return nil, ErrFrameTooLarge
	}
	return payload, nil
}

// DecodeRequest parses a frame as a request. A frame that is not valid
// JSON-RPC produces a reserved-code error the caller can answer before closing.
func DecodeRequest(frame []byte) (Request, *Error) {
	var request Request
	if err := json.Unmarshal(frame, &request); err != nil {
		return Request{}, &Error{Code: CodeParseError, Message: "The message is not valid JSON."}
	}
	if request.JSONRPC != "2.0" {
		return request, &Error{Code: CodeInvalidRequest, Message: "The message must identify itself as JSON-RPC 2.0."}
	}
	if request.Method == "" {
		return request, &Error{Code: CodeInvalidRequest, Message: "The message names no method."}
	}
	return request, nil
}
