package control

import "errors"

// ErrInstanceHeld means another daemon already owns the control endpoint. It is
// a refusal, not a failure: the daemon that answers is the one that must keep
// answering, and a second one that took the endpoint would leave two privileged
// interceptors running with only one reachable from the app.
var ErrInstanceHeld = errors.New("control: another daemon already serves this endpoint")
