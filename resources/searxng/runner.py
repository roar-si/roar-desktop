# SPDX-License-Identifier: AGPL-3.0-or-later
"""WSGI runner for the SearXNG instance bundled with Roar.

The service manager in ``src/main/search`` spawns this script with the bundled
CPython runtime.  The script:

* loads the generated ``settings.yml`` from ``SEARXNG_SETTINGS_PATH``;
* verifies the configuration on request (``--check``);
* serves the WSGI application with waitress, a production WSGI server;
* prints one machine-readable readiness line to stdout;
* shuts down cleanly on SIGTERM/SIGINT or when stdin reaches EOF, which the
  Electron parent uses as a crash-safe watchdog: if the parent dies the pipe
  closes and the server exits instead of lingering.

All diagnostics go to stderr.  stdout is reserved for protocol lines so the
parent can parse them without mixing in Flask/SearXNG output.
"""

import argparse
import json
import os
import signal
import sys
import threading
import traceback

READY_PREFIX = "ROAR-SEARXNG-READY "
ERROR_PREFIX = "ROAR-SEARXNG-ERROR "
PROTOCOL = 1

ROOT = os.path.dirname(os.path.abspath(__file__))

_application = None


def bootstrap_paths():
    """Put the bundled application, dependencies and platform shims on sys.path.

    The paths derive from this file's location so the runner works from a
    read-only install directory, with an isolated interpreter (``-P -s``) and
    without relying on ``PYTHONPATH`` inherited from the parent process.
    """

    paths = [os.path.join(ROOT, "app"), os.path.join(ROOT, "site")]
    if os.name == "nt":
        # SearXNG imports ``pwd`` unconditionally; Windows has no such module.
        paths.insert(0, os.path.join(ROOT, "shim"))
    sys.path[:0] = [path for path in paths if os.path.isdir(path)]


def emit(prefix, payload):
    """Write one protocol line to the original stdout and flush it."""

    try:
        sys.__stdout__.write(prefix + json.dumps(payload, separators=(",", ":")) + "\n")
        sys.__stdout__.flush()
    except (OSError, ValueError):
        # The parent is gone or the pipe was closed mid-write.
        pass


def describe(error):
    """Build a compact, serialisable description for a protocol error line."""

    message = str(error).strip() or error.__class__.__name__
    return {"error": error.__class__.__name__, "message": message}


def load_application():
    """Import the SearXNG WSGI application exactly once."""

    global _application  # pylint: disable=global-statement
    if _application is not None:
        return _application
    from searx.webapp import application  # pylint: disable=import-outside-toplevel

    _application = application
    return _application


class LoopbackForwarding:
    """Supply loopback forwarding headers when a request has none.

    SearXNG installs its ``ProxyFix`` middleware unconditionally, and that
    middleware logs an error for requests that arrive without
    ``X-Forwarded-For``/``X-Real-IP``.  Roar talks to the server over loopback
    only; filling the headers in scopes ``request.remote_addr`` to the real
    peer address without changing trust decisions.
    """

    def __init__(self, wsgi_app):
        self.wsgi_app = wsgi_app

    def __call__(self, environ, start_response):
        if not environ.get("HTTP_X_FORWARDED_FOR") and not environ.get("HTTP_X_REAL_IP"):
            peer = environ.get("REMOTE_ADDR") or "127.0.0.1"
            environ["HTTP_X_FORWARDED_FOR"] = peer
            environ["HTTP_X_REAL_IP"] = peer
        return self.wsgi_app(environ, start_response)


def watch_stdin(stop_event):
    """Set ``stop_event`` when the parent closes its end of stdin."""

    def watch():
        try:
            while sys.stdin.buffer.read(1):
                pass
        except (OSError, ValueError, AttributeError):
            pass
        stop_event.set()

    threading.Thread(target=watch, name="roar-searxng-stdin", daemon=True).start()


def serve(host, port, threads):
    """Create a waitress server, publish readiness, and serve until stopped."""

    from waitress import create_server  # pylint: disable=import-outside-toplevel

    application = LoopbackForwarding(load_application())
    server = create_server(application, host=host, port=port, threads=threads)
    stop_event = threading.Event()

    def request_stop(*_args):
        stop_event.set()

    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, request_stop)
            except (OSError, ValueError):
                pass
    watch_stdin(stop_event)

    worker = threading.Thread(target=server.run, name="roar-searxng-server", daemon=True)
    worker.start()
    emit(
        READY_PREFIX,
        {"protocol": PROTOCOL, "port": int(server.effective_port), "pid": os.getpid(), "host": host},
    )
    try:
        stop_event.wait()
    finally:
        try:
            server.close()
        except Exception:  # pylint: disable=broad-except
            pass
        try:
            server.task_dispatcher.shutdown(timeout=5)
        except Exception:  # pylint: disable=broad-except
            pass
        worker.join(timeout=5)


def check_configuration():
    """Load settings and report the effective engine inventory.

    Importing ``searx.webapp`` performs the whole initialization (settings
    schema, engine loading, plugin setup), so this doubles as the smoke test
    used by ``npm run search:prepare`` and by the integration test suite.
    """

    application = load_application()
    from searx import settings  # pylint: disable=import-outside-toplevel
    from searx.engines import engines  # pylint: disable=import-outside-toplevel

    emit(
        "ROAR-SEARXNG-CHECK ",
        {
            "application": application.name,
            "formats": settings["search"].get("formats"),
            "engines": sorted(engines.keys()),
        },
    )


def main(argv):
    parser = argparse.ArgumentParser(description="Roar's bundled SearXNG service")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0, help="0 picks a free port")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--check", action="store_true", help="validate configuration and exit")
    args = parser.parse_args(argv)

    # stdout carries only protocol lines; everything else is diagnostics.
    sys.stdout = sys.stderr
    sys.dont_write_bytecode = True
    if sys.platform == "win32":
        # curl_cffi otherwise registers an extra selector thread for asyncio.
        import asyncio  # pylint: disable=import-outside-toplevel

        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    bootstrap_paths()
    try:
        if args.check:
            check_configuration()
        else:
            serve(args.host, args.port, args.threads)
    except BaseException as error:  # pylint: disable=broad-except
        emit(ERROR_PREFIX, describe(error))
        traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
