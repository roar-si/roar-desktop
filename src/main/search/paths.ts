import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Locations of the assembled SearXNG bundle and its mutable per-user state. */
export interface SearchPaths {
  /** `resources/searxng` — the bundle root shipped with the app. */
  bundle: string
  /** Bundled SearXNG source tree. */
  app: string
  /** Bundled CPython runtime. */
  python: string
  /** Bundled interpreter executable. */
  interpreter: string
  /** Installed Python dependencies. */
  site: string
  /** The `runner.py` entry point. */
  runner: string
  /** Windows-only `pwd` shim. */
  shim: string
  /** Mutable state directory, under the user-data folder. */
  data: string
  /** Generated `settings.yml`. */
  settings: string
  /** `limiter.toml`, copied from the bundle on first use. */
  limiter: string
  /** Private temporary directory for the service's SQLite caches. */
  tmp: string
  /** Persisted secret key for the service's HMACs and caches. */
  secret: string
}

export interface BundleLocation {
  appPath: string
  resourcesPath: string
  isPackaged: boolean
  env: NodeJS.ProcessEnv
}

/**
 * Finds the bundle root: the packaged `resources/searxng` directory, the
 * repository's `resources/searxng` during development, or an explicit
 * `ROAR_SEARXNG_HOME` override used by tests and portable installs.
 */
export function resolveBundleRoot(location: BundleLocation): string {
  const override = location.env['ROAR_SEARXNG_HOME']
  if (override) return override
  return location.isPackaged
    ? join(location.resourcesPath, 'searxng')
    : join(location.appPath, 'resources', 'searxng')
}

/** Maps a bundle root and the user-data directory onto the paths the service uses. */
export function searchPaths(bundleRoot: string, userData: string): SearchPaths {
  const python = join(bundleRoot, 'python')
  const data = join(userData, 'search')
  return {
    bundle: bundleRoot,
    app: join(bundleRoot, 'app'),
    python,
    interpreter: process.platform === 'win32' ? join(python, 'python.exe') : join(python, 'bin', 'python3'),
    site: join(bundleRoot, 'site'),
    runner: join(bundleRoot, 'runner.py'),
    shim: join(bundleRoot, 'shim'),
    data,
    settings: join(data, 'settings.yml'),
    limiter: join(data, 'limiter.toml'),
    tmp: join(data, 'tmp'),
    secret: join(data, 'secret.key')
  }
}

/** True when every executable piece of the bundle is present. */
export function bundleIsInstalled(paths: SearchPaths): boolean {
  return [paths.interpreter, paths.runner, paths.app, paths.site].every((path) => existsSync(path))
}
