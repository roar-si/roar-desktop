/**
 * Languages the chunker parses with tree-sitter, and which syntax nodes are
 * definitions in each. The grammars come from `@vscode/tree-sitter-wasm`, built
 * together with the runtime so their ABI always matches it. Other text files
 * are chunked by lines and headings.
 */

export type Grammar = 'typescript' | 'tsx' | 'javascript' | 'python' | 'go' | 'rust' | 'java' | 'c-sharp' | 'cpp' | 'ruby' | 'php' | 'bash' | 'powershell' | 'css'

const BY_EXTENSION: Record<string, Grammar> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  py: 'python',
  pyi: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  cs: 'c-sharp',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  ino: 'cpp',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  css: 'css'
}

/** A label for the file's language, stored with it and shown in results. */
const LANGUAGE_NAMES: Record<string, string> = {
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  html: 'html',
  htm: 'html',
  vue: 'vue',
  svelte: 'svelte',
  scss: 'scss',
  less: 'less',
  sql: 'sql',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  dart: 'dart',
  scala: 'scala',
  lua: 'lua',
  r: 'r',
  ex: 'elixir',
  exs: 'elixir',
  hs: 'haskell',
  ml: 'ocaml',
  zig: 'zig',
  sol: 'solidity',
  proto: 'protobuf',
  graphql: 'graphql',
  tf: 'terraform',
  xml: 'xml',
  txt: 'text'
}

export function grammarFor(path: string): Grammar | null {
  const dot = path.lastIndexOf('.')
  if (dot === -1 || dot < path.lastIndexOf('/')) return null
  return BY_EXTENSION[path.slice(dot + 1).toLowerCase()] ?? null
}

export function languageOf(path: string): string | null {
  const grammar = grammarFor(path)
  if (grammar) return grammar === 'c-sharp' ? 'csharp' : grammar
  const dot = path.lastIndexOf('.')
  if (dot === -1 || dot < path.lastIndexOf('/')) return null
  return LANGUAGE_NAMES[path.slice(dot + 1).toLowerCase()] ?? null
}

export type SymbolKind = 'class' | 'interface' | 'struct' | 'enum' | 'trait' | 'type' | 'module' | 'function' | 'method' | 'impl'

/** Definition node types → the kind of symbol they declare. Shared across grammars where the names agree. */
export const DEFINITION_KINDS: Record<string, SymbolKind> = {
  // TypeScript, JavaScript
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  function_declaration: 'function',
  generator_function_declaration: 'function',
  method_definition: 'method',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
  internal_module: 'module',
  module: 'module',
  // Python
  function_definition: 'function',
  class_definition: 'class',
  // Go
  method_declaration: 'method',
  type_spec: 'type',
  // Rust
  function_item: 'function',
  struct_item: 'struct',
  enum_item: 'enum',
  trait_item: 'trait',
  mod_item: 'module',
  impl_item: 'impl',
  // C#, Java
  struct_declaration: 'struct',
  record_declaration: 'class',
  namespace_declaration: 'module',
  constructor_declaration: 'method',
  // C++
  class_specifier: 'class',
  struct_specifier: 'struct',
  enum_specifier: 'enum',
  namespace_definition: 'module',
  // Ruby
  class: 'class',
  method: 'method',
  singleton_method: 'method',
  // PHP
  trait_declaration: 'trait',
  // PowerShell
  function_statement: 'function',
  class_statement: 'class',
  class_method_definition: 'method'
}

/** Variable declarations whose value makes them a function or class (`const f = () => …`). */
export const VALUE_DEFINITIONS: Record<string, SymbolKind> = {
  arrow_function: 'function',
  function_expression: 'function',
  function: 'function',
  generator_function: 'function',
  class: 'class'
}

/**
 * A light, grammar-free definition finder for languages without a parser:
 * `func`, `fun`, `def`, `fn`, `class`, `struct`, … followed by a name. It
 * finds definitions; it does not understand scope.
 */
export const DEFINITION_LINE =
  /^\s*(?:(?:export|public|private|protected|internal|open|override|static|abstract|final|async|inline|pub(?:\([^)]*\))?|data|sealed|case|default)\s+)*(func|fun|def|defp|defmodule|fn|function|class|struct|enum|trait|interface|protocol|extension|object|module|type|record)\s+([A-Za-z_$][\w$]*)/
