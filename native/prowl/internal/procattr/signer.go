package procattr

import "sync"

// maxSigners bounds the per-path signer cache; a machine runs far fewer
// distinct executables than this.
const maxSigners = 4096

// signerQueue bounds the paths waiting for a signature check. A check is
// slow — a file read and a trust verification — so it never runs on the
// attribution path: a path not yet checked is queued, and flows after the
// check carry the signer.
const signerQueue = 256

// Signers names the publisher of an executable by path, checking each path
// once in the background. Signer never blocks.
type Signers struct {
	look func(path string) string

	mu      sync.Mutex
	known   map[string]string
	pending map[string]struct{}
	queue   chan string
	once    sync.Once
}

// NewSigners builds a cache over look, which returns "" for an unsigned or
// untrusted file.
func NewSigners(look func(path string) string) *Signers {
	return &Signers{look: look, known: map[string]string{}, pending: map[string]struct{}{}, queue: make(chan string, signerQueue)}
}

// Signer returns the path's signer when it has been checked, and otherwise
// queues the check and returns "". A full queue drops the request; the path is
// asked about again by the next flow.
func (s *Signers) Signer(path string) string {
	if s == nil || path == "" {
		return ""
	}
	s.mu.Lock()
	if signer, ok := s.known[path]; ok {
		s.mu.Unlock()
		return signer
	}
	if _, waiting := s.pending[path]; waiting {
		s.mu.Unlock()
		return ""
	}
	s.pending[path] = struct{}{}
	s.mu.Unlock()
	s.once.Do(func() { go s.work() })
	select {
	case s.queue <- path:
	default:
		s.mu.Lock()
		delete(s.pending, path)
		s.mu.Unlock()
	}
	return ""
}

func (s *Signers) work() {
	for path := range s.queue {
		signer := s.look(path)
		s.mu.Lock()
		delete(s.pending, path)
		if len(s.known) >= maxSigners {
			for held := range s.known {
				delete(s.known, held)
				break
			}
		}
		s.known[path] = signer
		s.mu.Unlock()
	}
}
