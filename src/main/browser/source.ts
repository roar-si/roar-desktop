import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { ElementInfo, SourceLocation } from '@shared/browser'
import { secretPathReason } from '../agent/policy'
import { leavesBase } from '../agent/verify/paths'
import { IGNORED_DIRS } from '../workspace'

/**
 * Connects a page element to the code that renders it. Development builds of
 * React, Vue and Svelte record where each component is defined; those
 * locations are exact and come first. Otherwise the element's own identifiers
 * — its id, test id, accessible label, distinctive class names and visible
 * text — are looked up in the workspace's source files, and each hit names the
 * identifier that matched, so the reader can judge it.
 */

const SOURCE_EXTENSIONS = new Set([
  'html', 'htm', 'jsx', 'tsx', 'js', 'ts', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'mdx',
  'css', 'scss', 'sass', 'less', 'styl',
  'php', 'erb', 'haml', 'slim', 'rb', 'py', 'jinja', 'jinja2', 'j2', 'twig', 'hbs', 'handlebars', 'mustache', 'ejs', 'pug', 'njk', 'liquid',
  'cshtml', 'razor', 'aspx', 'jsp', 'gohtml', 'tmpl', 'templ', 'go', 'rs', 'java', 'kt', 'cs', 'ex', 'exs', 'heex', 'eex', 'leex', 'dart', 'swift', 'elm', 'clj', 'cljs'
])
const MAX_FILES = 8_000
const MAX_FILE_BYTES = 1_000_000
const MAX_HITS_PER_TOKEN = 4
const MAX_RESULTS = 8

/** A class name worth searching for: not a one-letter utility, not a generated hash. */
function distinctiveClass(name: string): boolean {
  if (name.length < 5 || name.length > 60) return false
  if (/^(css|sc|jsx|svelte|emotion|chakra|mui|Mui)-[a-z0-9]{4,}$/i.test(name)) return false
  if (/^[a-z]{1,3}-\d+$/.test(name) || /^(p|m|px|py|mx|my|w|h|text|bg|flex|grid|gap|rounded|border|font|items|justify)-/.test(name)) return false
  if (/[A-Za-z0-9]{6,}__[A-Za-z0-9]{4,}$/.test(name) && /\d/.test(name.slice(-5))) return false
  return /[-_]|[a-z][A-Z]/.test(name)
}

/** What to look for, most specific first, with the attribute it came from. */
export function searchTokens(element: Pick<ElementInfo, 'id' | 'attributes' | 'classes' | 'text'>): Array<{ token: string; from: string }> {
  const tokens: Array<{ token: string; from: string }> = []
  const add = (token: string | undefined, from: string): void => {
    const value = token?.trim()
    if (!value || value.length < 3 || value.length > 120) return
    if (!tokens.some((item) => item.token === value)) tokens.push({ token: value, from })
  }
  for (const attribute of ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa']) add(element.attributes[attribute], attribute)
  add(element.id, 'id')
  add(element.attributes['aria-label'], 'aria-label')
  add(element.attributes['name'], 'name')
  add(element.attributes['placeholder'], 'placeholder')
  for (const name of element.classes.filter(distinctiveClass).slice(0, 3)) add(name, 'class')
  const text = element.text.replace(/\s+/g, ' ').trim()
  if (text.length >= 4) add(text.length > 60 ? text.slice(0, 60).replace(/\s\S*$/, '') : text, 'text')
  add(element.attributes['title'], 'title')
  add(element.attributes['alt'], 'alt')
  return tokens.slice(0, 8)
}

/** A framework location made concrete: absolute and present on disk, inside the workspace. */
export function resolveFrameworkFile(file: string, root: string): string | null {
  let cleaned = file.replace(/^webpack:\/\/\/?(\.\/)?/, '').replace(/^file:\/\//, '').replace(/\?.*$/, '')
  if (/^\/[A-Za-z]:\//.test(cleaned)) cleaned = cleaned.slice(1)
  const candidates = isAbsolute(cleaned) ? [cleaned, join(root, cleaned)] : [join(root, cleaned)]
  for (const candidate of candidates) {
    const rel = relative(root, candidate)
    if (rel === '' || leavesBase(rel)) continue
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Source locations for an element inside `root`. Framework locations that
 * resolve to a file in the workspace come first; then workspace matches of the
 * element's identifiers, the most specific identifier first.
 */
export async function findSource(element: ElementInfo, root: string, signal?: AbortSignal): Promise<SourceLocation[]> {
  const results: SourceLocation[] = []
  for (const location of element.source ?? []) {
    if (location.via === 'workspace') continue
    const file = resolveFrameworkFile(location.file, root)
    if (file && !results.some((item) => item.file === file && item.line === location.line)) results.push({ ...location, file })
  }
  if (results.length >= 3) return results.slice(0, MAX_RESULTS)

  const tokens = searchTokens(element)
  if (tokens.length === 0) return results
  const hits = new Map<string, SourceLocation[]>()
  let scanned = 0
  const lowered = tokens.map((item) => ({ ...item, needle: item.token.toLowerCase() }))

  const walk = async (dir: string): Promise<void> => {
    if (scanned >= MAX_FILES || signal?.aborted) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (scanned >= MAX_FILES || signal?.aborted) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.')) await walk(full)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name).slice(1).toLowerCase()) || secretPathReason(full)) continue
      const info = await stat(full).catch(() => null)
      if (!info || info.size > MAX_FILE_BYTES) continue
      scanned++
      const text = await readFile(full, 'utf8').catch(() => '')
      const lower = text.toLowerCase()
      for (const item of lowered) {
        const found = hits.get(item.token) ?? []
        if (found.length >= MAX_HITS_PER_TOKEN) continue
        let index = lower.indexOf(item.needle)
        while (index !== -1 && found.length < MAX_HITS_PER_TOKEN) {
          const line = text.slice(0, index).split('\n').length
          found.push({ file: full, line, via: 'workspace', match: `${item.from} "${item.token}"` })
          index = lower.indexOf(item.needle, index + item.needle.length)
          // One hit per file per token is enough to find the place.
          break
        }
        hits.set(item.token, found)
      }
    }
  }
  await walk(root)

  // Most specific identifier first; within one, markup files before styles.
  const markupFirst = (location: SourceLocation): number => (/\.(css|scss|sass|less|styl)$/i.test(location.file) ? 1 : 0)
  for (const item of tokens) {
    for (const location of (hits.get(item.token) ?? []).sort((a, b) => markupFirst(a) - markupFirst(b))) {
      if (results.length >= MAX_RESULTS) break
      if (!results.some((existing) => existing.file === location.file && existing.line === location.line)) results.push(location)
    }
  }
  return results
}

/** `file:line` relative to the workspace, for messages. */
export function describeLocation(location: SourceLocation, root: string): string {
  const rel = relative(root, location.file)
  const shown = rel && !leavesBase(rel) ? rel.split(sep).join('/') : location.file
  return `${shown}${location.line ? `:${location.line}` : ''}${location.via === 'workspace' ? ` (matched ${location.match ?? 'text'})` : ` (${location.via} component)`}`
}
