package ipc

import (
	"encoding/json"
	"reflect"
	"strings"
)

// The control plane validates every message against its zod contract, where a
// list is `z.array(...)` — often with `.default([])`, which fills in a missing
// member but rejects an explicit null. Go encodes a nil slice as null, so a
// producer that left a list unset (a passthrough flow has no headers, an idle
// daemon no routes) produced a message the control plane discarded as invalid:
// every flow-finished event of a raw relay was lost that way. The types the
// daemon sends therefore encode a nil list as [] — the one spelling both sides
// agree on — whoever built them, now and in later phases.

// withEmptySlices returns v with every nil slice field that is always encoded
// (no omitempty) replaced by an empty one. v must be a struct.
func withEmptySlices[T any](v T) T {
	value := reflect.ValueOf(&v).Elem()
	kind := value.Type()
	for i := 0; i < value.NumField(); i++ {
		field := value.Field(i)
		if field.Kind() != reflect.Slice || !field.IsNil() || !field.CanSet() {
			continue
		}
		tag := kind.Field(i).Tag.Get("json")
		if tag == "-" || strings.Contains(tag, ",omitempty") {
			continue
		}
		field.Set(reflect.MakeSlice(field.Type(), 0, 0))
	}
	return v
}

func (r HelloResult) MarshalJSON() ([]byte, error) {
	type plain HelloResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (r StatusResult) MarshalJSON() ([]byte, error) {
	type plain StatusResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (d DNSInfo) MarshalJSON() ([]byte, error) {
	type plain DNSInfo
	return json.Marshal(plain(withEmptySlices(d)))
}

func (e RuleTraceEntry) MarshalJSON() ([]byte, error) {
	type plain RuleTraceEntry
	return json.Marshal(plain(withEmptySlices(e)))
}

func (f FlowFinish) MarshalJSON() ([]byte, error) {
	type plain FlowFinish
	return json.Marshal(plain(withEmptySlices(f)))
}

func (r EventsSinceResult) MarshalJSON() ([]byte, error) {
	type plain EventsSinceResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (r BreakpointsResult) MarshalJSON() ([]byte, error) {
	type plain BreakpointsResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (r CapturesResult) MarshalJSON() ([]byte, error) {
	type plain CapturesResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (r ProcessesResult) MarshalJSON() ([]byte, error) {
	type plain ProcessesResult
	return json.Marshal(plain(withEmptySlices(r)))
}

func (r DoctorResult) MarshalJSON() ([]byte, error) {
	type plain DoctorResult
	return json.Marshal(plain(withEmptySlices(r)))
}
