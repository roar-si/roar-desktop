package trust

import (
	"context"
	"errors"
)

// ErrUnsupported means this machine has no system store the package can use.
var ErrUnsupported = errors.New("trust: this machine has no supported system trust store")

// unsupportedStore answers every placement with the reason, so the person is
// told what is missing rather than given a silent no-op.
type unsupportedStore struct{ reason string }

func (s unsupportedStore) name() string { return "unsupported" }

func (s unsupportedStore) add(context.Context, Certificate) (string, error) {
	return "", errors.Join(ErrUnsupported, errors.New(s.reason))
}

func (s unsupportedStore) remove(context.Context, Entry) error {
	return errors.Join(ErrUnsupported, errors.New(s.reason))
}

func (s unsupportedStore) contains(context.Context, Entry) (bool, error) { return false, nil }
