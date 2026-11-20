import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

/**
 * What a changed file is, for deciding whether a change needs verifying:
 * source code and build configuration do; documentation and assets do not.
 */
export type FileKind = 'code' | 'config' | 'doc' | 'other'

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'mdx',
  'py', 'pyi', 'pyx', 'ipynb', 'rs', 'go', 'java', 'kt', 'kts', 'scala', 'groovy', 'clj', 'cljs',
  'cs', 'fs', 'fsx', 'vb', 'c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx', 'ino', 'm', 'mm', 'swift', 'dart',
  'rb', 'php', 'pl', 'pm', 'lua', 'r', 'jl', 'ex', 'exs', 'erl', 'hrl', 'hs', 'ml', 'mli', 'elm', 'zig', 'nim', 'sol', 'v',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'bat', 'cmd',
  'sql', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'styl', 'graphql', 'gql', 'proto', 'tf', 'hcl', 'cmake', 'gradle', 'xaml', 'razor', 'cshtml'
])
const CONFIG_EXTENSIONS = new Set(['json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'properties', 'lock', 'csproj', 'fsproj', 'vbproj', 'sln', 'slnx', 'props', 'targets', 'env'])
const CONFIG_NAMES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'cmakelists.txt', 'go.mod', 'go.sum', 'gemfile', 'rakefile', 'pipfile', 'procfile', 'justfile',
  '.babelrc', '.eslintrc', '.prettierrc', '.npmrc', '.nvmrc', '.node-version', '.python-version', '.editorconfig', '.swcrc', 'browserslist', '.browserslistrc'
])
const DOC_EXTENSIONS = new Set(['md', 'markdown', 'txt', 'rst', 'adoc', 'asciidoc', 'org', 'rtf', 'pdf', 'doc', 'docx', 'odt', 'tex'])
const DOC_NAMES = new Set(['readme', 'license', 'licence', 'changelog', 'changes', 'authors', 'contributors', 'notice', 'copying', 'codeowners'])

export function classifyFile(path: string): FileKind {
  const name = basename(path).toLowerCase()
  if (CONFIG_NAMES.has(name) || /^requirements[\w.-]*\.txt$/.test(name) || /^dockerfile\./.test(name)) return 'config'
  const extension = extname(name).slice(1)
  if (extension === '') return DOC_NAMES.has(name) ? 'doc' : name.startsWith('.') ? 'config' : 'other'
  if (CODE_EXTENSIONS.has(extension)) return 'code'
  if (CONFIG_EXTENSIONS.has(extension)) return 'config'
  if (DOC_EXTENSIONS.has(extension) || DOC_NAMES.has(parse(name).name)) return 'doc'
  return 'other'
}

/** Code and build configuration: the changes that can break a build or a test. */
export function needsVerification(kind: FileKind): boolean {
  return kind === 'code' || kind === 'config'
}

/* ───────────── Paths ───────────── */

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'

/** A path in a form that compares equal for the same file (drive letter and case on Windows and macOS). */
export function pathKey(path: string): string {
  const normalized = resolve(path)
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

/**
 * Whether a path returned by `relative()` leaves its base: `..`, a path
 * through `../`, or another drive or root. A folder named like `..cache`
 * is inside.
 */
export function leavesBase(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)
}

export function isInside(child: string, parent: string): boolean {
  const rel = relative(pathKey(parent), pathKey(child))
  return rel === '' || !leavesBase(rel)
}

/** A path relative to `root` with forward slashes, or the absolute path when it is outside. */
export function displayPath(path: string, root: string | undefined): string {
  if (!root || !isInside(path, root)) return path
  const rel = relative(root, path)
  return rel === '' ? '.' : rel.split(sep).join('/')
}

/**
 * Folders that are never a project root: the home folder (a dotfiles repository
 * there would make every file "part of a project") and filesystem roots.
 */
export function isTooBroad(dir: string): boolean {
  const key = pathKey(dir)
  return key === pathKey(homedir()) || key === pathKey(parse(key).root)
}

/* ───────────── Project roots ───────────── */

/** Files whose presence makes a folder a project with its own build or tests. */
const ROOT_MARKERS = [
  'package.json', 'deno.json', 'deno.jsonc', 'pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile', 'tox.ini', 'pytest.ini', 'requirements.txt',
  'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'composer.json', 'Gemfile', 'mix.exs', 'Package.swift', 'CMakeLists.txt', 'Makefile', 'makefile', 'GNUmakefile'
]
const ROOT_EXTENSIONS = ['.sln', '.slnx', '.csproj', '.fsproj', '.vbproj']
export const PROJECT_CONFIG = join('.roar', 'verify.json')
/** The same file as it is named in messages, on every platform. */
export const PROJECT_CONFIG_NAME = '.roar/verify.json'

function hasMarker(dir: string): boolean {
  if (existsSync(join(dir, PROJECT_CONFIG))) return true
  if (ROOT_MARKERS.some((marker) => existsSync(join(dir, marker)))) return true
  try {
    return readdirSync(dir).some((name) => ROOT_EXTENSIONS.includes(extname(name).toLowerCase()))
  } catch {
    return false
  }
}

function isGitTop(dir: string): boolean {
  // `.git` is a folder in a clone and a file in a worktree or submodule.
  return existsSync(join(dir, '.git'))
}

export interface ProjectRoot {
  /** The nearest folder with a project manifest, or the repository top when there is none. */
  root: string
  /** The repository that contains it, if any. */
  gitTop?: string
}

/**
 * Finds the project a path belongs to: the nearest folder above it (or the
 * folder itself) that holds a manifest such as package.json, pyproject.toml,
 * Cargo.toml, go.mod or a .NET project, else the top of its git repository.
 * Returns null outside any project. The home folder and filesystem roots are
 * never a project.
 */
export class ProjectLocator {
  private readonly cache = new Map<string, ProjectRoot | null>()

  /** Forgets earlier answers; a manifest the agent created since then is found again. */
  clear(): void {
    this.cache.clear()
  }

  locate(path: string): ProjectRoot | null {
    let dir = resolve(path)
    try {
      if (!statSync(dir).isDirectory()) dir = dirname(dir)
    } catch {
      dir = dirname(dir) // A deleted file still belongs to its folder's project.
    }
    const key = pathKey(dir)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    let found: ProjectRoot | null = null
    let manifest: string | null = null
    for (let current = dir; ; current = dirname(current)) {
      if (isTooBroad(current)) {
        found = manifest ? { root: manifest } : null
        break
      }
      if (!manifest && hasMarker(current)) manifest = current
      if (isGitTop(current)) {
        found = { root: manifest ?? current, gitTop: current }
        break
      }
      const parent = dirname(current)
      if (parent === current) {
        found = manifest ? { root: manifest } : null
        break
      }
    }
    this.cache.set(key, found)
    return found
  }

  /** The repository top above `dir`, if any (without the home-folder rule, which only applies to manifests). */
  gitTop(dir: string): string | undefined {
    for (let current = resolve(dir); ; current = dirname(current)) {
      if (isGitTop(current)) return isTooBroad(current) ? undefined : current
      const parent = dirname(current)
      if (parent === current) return undefined
    }
  }
}
