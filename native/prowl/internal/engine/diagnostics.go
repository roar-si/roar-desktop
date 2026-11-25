package engine

import "sync"

// diagnostics is the engine's explanation of why it is not running at full
// strength. It is keyed so the same cause reported on every tick does not fill
// the list with copies, and it keeps insertion order so the UI reads the same
// way twice.
type diagnostics struct {
	limit int
	mu    sync.Mutex
	keys  []string
	byKey map[string]string
}

// newDiagnostics builds a bounded diagnostics list.
func newDiagnostics(limit int) *diagnostics {
	return &diagnostics{limit: limit, byKey: make(map[string]string)}
}

// set records a message under a key, replacing any earlier message from the
// same cause.
func (d *diagnostics) set(key, message string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, exists := d.byKey[key]; !exists {
		d.keys = append(d.keys, key)
		if len(d.keys) > d.limit {
			oldest := d.keys[0]
			d.keys = d.keys[1:]
			delete(d.byKey, oldest)
		}
	}
	d.byKey[key] = message
}

// clearKey removes one cause.
func (d *diagnostics) clearKey(key string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, exists := d.byKey[key]; !exists {
		return
	}
	delete(d.byKey, key)
	for i, existing := range d.keys {
		if existing == key {
			d.keys = append(d.keys[:i], d.keys[i+1:]...)
			break
		}
	}
}

// clear removes everything.
func (d *diagnostics) clear() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.keys = nil
	d.byKey = make(map[string]string)
}

// list returns the current messages in the order they first appeared.
func (d *diagnostics) list() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]string, 0, len(d.keys))
	for _, key := range d.keys {
		if message, ok := d.byKey[key]; ok {
			out = append(out, message)
		}
	}
	return out
}
