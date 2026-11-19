# Third-party software bundled with Roar

Roar ships a local web-search service so that search results work without an
external SearXNG server. This directory contains the assembled bundle:
`app/` (service source), `python/` (runtime), `site/` (dependencies) and the
`runner.py` entry point. The `manifest.json` written by the build records the
exact versions and checksums.

## SearXNG

- Upstream: <https://github.com/searxng/searxng>
- Version: `2026.11.19+368baa340` (commit `368baa340d87428a4a30077b2b0531032906b811`)
- License: GNU Affero General Public License v3.0 (`app/LICENSE`)
- Distribution: unmodified upstream source, except that the build adds
  `searx/version_frozen.py` (upstream's own packaging mechanism for installs
  outside a git checkout) and prunes development-only directories.

Because SearXNG is licensed under the AGPL, the complete corresponding source
of the bundled version is included in `app/` and is also available from the
upstream repository at the commit above. Roar runs SearXNG as a separate
process on the loopback interface; no SearXNG code is linked into Roar's own
binary.

## CPython

- Upstream build: <https://github.com/astral-sh/python-build-standalone>
- Version: CPython 3.12.16 (`20261110` release, `install_only_stripped` variant)
- License: Python Software Foundation License (`python/LICENSE.txt`)

## Python packages

The dependency set is pinned with hashes in `requirements.lock` and installed
verbatim into `site/`. Each package keeps its own license metadata in its
`*.dist-info` directory. Direct runtime dependencies include Flask, Werkzeug,
Jinja2, lxml, msgspec, curl-cffi, PyYAML, valkey, waitress, whitenoise and
Babel.
