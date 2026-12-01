// Command roar-bridge is Roar's native-messaging host. Chrome starts it when
// the Roar extension opens its native messaging port; the host relays bytes,
// unchanged, between that port and the bridge Roar listens on.
//
// Chrome passes the connecting extension's origin as the first argument; on
// Windows it also appends `--parent-window=<handle>`. The host accepts only
// origins its manifest allows, finds Roar through the discovery file Roar
// publishes, handshakes with Roar, and then pumps native-messaging frames both
// ways until either side ends.
//
// Everything the extension and Roar say is JSON; the host never parses it.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"runtime"
	"strings"
	"time"

	"roar.app/bridge/internal/discovery"
	"roar.app/bridge/internal/origin"
	"roar.app/bridge/internal/relay"
	"roar.app/bridge/internal/wire"
)

// version is stamped at build time (`-X main.version=…`), like the daemon's.
var version = "dev"

// connectTimeout bounds how long the host waits for Roar to appear. Chrome
// may start the host just as Roar is coming up; a short, bounded wait covers
// that race without holding a process around for a Roar that is not running.
const connectTimeout = 4 * time.Second

func main() {
	os.Exit(run())
}

func run() int {
	originArg := ""
	for _, arg := range os.Args[1:] {
		// The origin is not a flag; Chrome's trailing --parent-window= must not
		// displace it, or every launch is refused as an unknown origin.
		if !strings.HasPrefix(arg, "-") {
			originArg = arg
			break
		}
	}
	executable, err := os.Executable()
	if err != nil {
		return fail(err)
	}
	manifest, err := origin.Load(executable)
	if err != nil {
		return fail(fmt.Errorf("this copy of the Roar bridge is not installed correctly (%v)", err))
	}
	if !origin.Allowed(manifest, originArg) {
		return fail(origin.ErrRefused)
	}
	if err := relayBridge(originArg); err != nil {
		return fail(err)
	}
	return 0
}

// relayBridge finds Roar, connects, handshakes, and moves bytes until an end.
func relayBridge(origin string) error {
	home, _ := os.UserHomeDir()
	env := envMap()
	config, err := discovery.Load(discovery.Path(home, os.Getenv("APPDATA"), env, runtime.GOOS), env)
	if err != nil {
		return errors.New("Roar is not running or has not set up the bridge yet. Start Roar, then connect again from its browser pane.")
	}

	// Dial, with the whole window as the budget: Roar may still be starting.
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	deadline := time.Now().Add(connectTimeout)
	var conn net.Conn
	for {
		conn, err = relay.Dial(ctx, config.Endpoint)
		if err == nil {
			break
		}
		if ctx.Err() != nil || !time.Now().Before(deadline) {
			return fmt.Errorf("could not reach Roar's bridge: %w", err)
		}
		time.Sleep(250 * time.Millisecond)
	}
	defer conn.Close()

	if _, err := relay.Handshake(conn, relay.Hello{
		Type:        "host-hello",
		Protocol:    relay.ProtocolVersion,
		HostVersion: version,
		Origin:      origin,
		Token:       config.Token,
		PID:         os.Getpid(),
	}); err != nil {
		return err
	}
	return relay.Relay(conn, os.Stdin, os.Stdout)
}

// fail reports a setup problem to the extension in the framing the extension
// already speaks, so it can show why, and exits non-zero for Chrome's log.
func fail(err error) int {
	if message, marshalErr := json.Marshal(map[string]string{"type": "bridge.error", "error": err.Error()}); marshalErr == nil {
		_ = wire.WriteMessage(os.Stdout, message)
	}
	fmt.Fprintln(os.Stderr, "roar-bridge:", err.Error())
	return 1
}

// envMap copies the environment so the packages that read it stay testable.
func envMap() map[string]string {
	env := make(map[string]string)
	for _, entry := range os.Environ() {
		if key, value, found := strings.Cut(entry, "="); found {
			env[key] = value
		}
	}
	return env
}
