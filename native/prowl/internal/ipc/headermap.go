package ipc

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
)

// HeaderMap is a JSON object of header names to values that keeps the order
// the object was written in.
//
// The control plane authors these objects in JavaScript, where a mock's
// headers are sent in the order Object.entries reports them. That order is not
// simply the written order: integer-like keys come first, ascending, then the
// rest as written. Decoding into a Go map would lose the order entirely and a
// mock would answer with its headers shuffled on every run; HeaderMap
// reproduces the JavaScript order exactly, so the daemon and the reference
// engine send the same response.
type HeaderMap []Header

// UnmarshalJSON reads a JSON object, preserving JavaScript's property order.
// A repeated key keeps its first position and its last value, as a JavaScript
// object does.
func (m *HeaderMap) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		*m = nil
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return errors.New("headers must be a JSON object")
	}
	var out HeaderMap
	index := map[string]int{}
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return err
		}
		key, ok := keyToken.(string)
		if !ok {
			return errors.New("a header name must be a string")
		}
		var value string
		if err := decoder.Decode(&value); err != nil {
			return fmt.Errorf("the value of header %q must be a string", key)
		}
		if at, seen := index[key]; seen {
			out[at].Value = value
			continue
		}
		index[key] = len(out)
		out = append(out, Header{Name: key, Value: value})
	}
	if _, err := decoder.Token(); err != nil {
		return err
	}
	*m = javascriptOrder(out)
	return nil
}

// MarshalJSON writes the headers as a JSON object in their order.
func (m HeaderMap) MarshalJSON() ([]byte, error) {
	var buffer bytes.Buffer
	buffer.WriteByte('{')
	for i, header := range m {
		if i > 0 {
			buffer.WriteByte(',')
		}
		name, err := json.Marshal(header.Name)
		if err != nil {
			return nil, err
		}
		value, err := json.Marshal(header.Value)
		if err != nil {
			return nil, err
		}
		buffer.Write(name)
		buffer.WriteByte(':')
		buffer.Write(value)
	}
	buffer.WriteByte('}')
	return buffer.Bytes(), nil
}

// javascriptOrder sorts array-index keys (canonical decimal integers below
// 2^32 - 1) ahead of the others, ascending, and keeps the rest in insertion
// order — the ordering ECMAScript defines for ordinary objects' own keys.
func javascriptOrder(headers HeaderMap) HeaderMap {
	var indices, rest HeaderMap
	for _, header := range headers {
		if isArrayIndex(header.Name) {
			indices = append(indices, header)
		} else {
			rest = append(rest, header)
		}
	}
	if len(indices) == 0 {
		return headers
	}
	sort.SliceStable(indices, func(i, j int) bool {
		left, _ := strconv.ParseUint(indices[i].Name, 10, 64)
		right, _ := strconv.ParseUint(indices[j].Name, 10, 64)
		return left < right
	})
	return append(indices, rest...)
}

func isArrayIndex(key string) bool {
	if key == "" || (len(key) > 1 && key[0] == '0') {
		return false
	}
	for _, r := range key {
		if r < '0' || r > '9' {
			return false
		}
	}
	value, err := strconv.ParseUint(key, 10, 64)
	return err == nil && value < 4294967295
}
