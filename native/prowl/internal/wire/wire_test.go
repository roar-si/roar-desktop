package wire

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	var buffer bytes.Buffer
	payload := []byte(`{"jsonrpc":"2.0","method":"system.hello"}`)
	if err := WriteFrame(&buffer, payload); err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}
	read, err := ReadFrame(&buffer)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}
	if !bytes.Equal(read, payload) {
		t.Fatalf("ReadFrame returned %q, want %q", read, payload)
	}
}

func TestFrameRejectsOversize(t *testing.T) {
	var buffer bytes.Buffer
	buffer.Write([]byte{0x00, 0x80, 0x00, 0x01}) // MaxFrame + 1
	if _, err := ReadFrame(&buffer); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("ReadFrame error = %v, want ErrFrameTooLarge", err)
	}
}

func TestFrameRejectsEmpty(t *testing.T) {
	var buffer bytes.Buffer
	buffer.Write([]byte{0x00, 0x00, 0x00, 0x00})
	if _, err := ReadFrame(&buffer); err == nil {
		t.Fatal("ReadFrame accepted an empty frame")
	}
}

func TestWriteFrameRejectsOversize(t *testing.T) {
	var buffer bytes.Buffer
	if err := WriteFrame(&buffer, make([]byte, MaxFrame+1)); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("WriteFrame error = %v, want ErrFrameTooLarge", err)
	}
}

func TestDecodeRequest(t *testing.T) {
	id := json.RawMessage(`7`)
	payload, err := Encode(Request{JSONRPC: "2.0", ID: &id, Method: "system.status"})
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	request, rpcError := DecodeRequest(payload)
	if rpcError != nil {
		t.Fatalf("DecodeRequest: %v", rpcError)
	}
	if request.Method != "system.status" {
		t.Fatalf("Method = %q", request.Method)
	}
	if request.ID == nil || string(*request.ID) != "7" {
		t.Fatalf("ID = %v", request.ID)
	}
}

func TestDecodeRequestNotificationsHaveNoID(t *testing.T) {
	request, rpcError := DecodeRequest([]byte(`{"jsonrpc":"2.0","method":"system.heartbeat"}`))
	if rpcError != nil {
		t.Fatalf("DecodeRequest: %v", rpcError)
	}
	if request.ID != nil {
		t.Fatalf("ID = %v, want nil for a notification", request.ID)
	}
}

func TestDecodeRequestRejectsGarbage(t *testing.T) {
	_, rpcError := DecodeRequest([]byte(`{`))
	if rpcError == nil || rpcError.Code != CodeParseError {
		t.Fatalf("DecodeRequest error = %v, want CodeParseError", rpcError)
	}
}

func TestDecodeRequestRejectsWrongVersion(t *testing.T) {
	_, rpcError := DecodeRequest([]byte(`{"jsonrpc":"1.0","method":"x"}`))
	if rpcError == nil || rpcError.Code != CodeInvalidRequest {
		t.Fatalf("DecodeRequest error = %v, want CodeInvalidRequest", rpcError)
	}
}

func TestDecodeRequestRejectsMissingMethod(t *testing.T) {
	_, rpcError := DecodeRequest([]byte(`{"jsonrpc":"2.0"}`))
	if rpcError == nil || rpcError.Code != CodeInvalidRequest {
		t.Fatalf("DecodeRequest error = %v, want CodeInvalidRequest", rpcError)
	}
}

func TestApplicationErrorCarriesCode(t *testing.T) {
	err := Errorf(ErrTun, "The tunnel could not be opened.")
	if err.Code != CodeApplication {
		t.Fatalf("Code = %d, want CodeApplication", err.Code)
	}
	if err.Data == nil || err.Data.Code != ErrTun {
		t.Fatalf("Data = %+v, want Code %s", err.Data, ErrTun)
	}
	if !strings.Contains(err.Error(), ErrTun) {
		t.Fatalf("Error() = %q, want it to name the code", err.Error())
	}
}

func TestErrorWithDetail(t *testing.T) {
	err := ErrorWithDetail(ErrRouteConflict, "A route is already in place.", map[string]any{"route": "0.0.0.0/1"})
	if err.Data == nil || err.Data.Detail["route"] != "0.0.0.0/1" {
		t.Fatalf("Data = %+v", err.Data)
	}
}

func TestResponseEncoding(t *testing.T) {
	id := json.RawMessage(`"abc"`)
	payload, err := Encode(NewResult(&id, map[string]string{"state": "running"}))
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	var decoded Response
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if decoded.ID == nil || string(*decoded.ID) != `"abc"` {
		t.Fatalf("ID = %v", decoded.ID)
	}
	if decoded.Error != nil {
		t.Fatalf("Error = %+v, want nil", decoded.Error)
	}
	if decoded.Result == nil {
		t.Fatal("Result is nil")
	}
}

func TestASuccessWithNoValueStillCarriesResult(t *testing.T) {
	// The heartbeat answers with no value. JSON-RPC 2.0 requires the result
	// member on every success, and the control plane validates it as null.
	id := json.RawMessage("7")
	encoded, err := json.Marshal(NewResult(&id, nil))
	if err != nil {
		t.Fatalf("encoding: %v", err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("decoding %s: %v", encoded, err)
	}
	result, ok := members["result"]
	if !ok || string(result) != "null" {
		t.Fatalf("a success with no value = %s; it must carry \"result\": null", encoded)
	}
	if _, ok := members["error"]; ok {
		t.Fatalf("a success carries an error member: %s", encoded)
	}
}

func TestAFailureCarriesNoResult(t *testing.T) {
	id := json.RawMessage("8")
	encoded, err := json.Marshal(NewError(&id, Errorf(ErrUnavailable, "no")))
	if err != nil {
		t.Fatalf("encoding: %v", err)
	}
	var members map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &members); err != nil {
		t.Fatalf("decoding %s: %v", encoded, err)
	}
	if _, ok := members["result"]; ok {
		t.Fatalf("a failure carries a result member: %s", encoded)
	}
	if _, ok := members["error"]; !ok {
		t.Fatalf("a failure carries no error member: %s", encoded)
	}
}
