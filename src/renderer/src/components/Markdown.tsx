import { Check, Copy, FileDiff, Play, TextWrap } from 'lucide-react'
import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { prepareMarkdown, textOf } from '@/lib/markdown'
import { api, cn, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useWorkspace } from '@/store/workspace'
import { Tooltip } from './ui'

export function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const copy = (text: string): void => {
    api.app
      .copyText(text)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      })
      .catch((error) => {
        logError('copyText', error)
        useApp.getState().toast('error', 'Could not copy to the clipboard.')
      })
  }
  return [copied, copy]
}

const PREVIEWABLE = new Set(['html', 'svg', 'xml'])

/** True while the surrounding message is still being written; previews wait for the full code. */
const StreamingContext = createContext(false)
/** The session the surrounding message belongs to, so Apply can anchor its review to that composer. */
const ConversationContext = createContext<string | null>(null)

function previewDocument(language: string, code: string): string | null {
  const trimmed = code.trim()
  if (language === 'html' && /<(?:!doctype|html|body|div|main|section|canvas|svg|style|script|h1|p)\b/i.test(trimmed)) {
    return trimmed
  }
  if ((language === 'svg' || language === 'xml') && /^(?:<\?xml[^>]*>\s*)?<svg\b/i.test(trimmed)) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#fff}svg{max-width:92vw;max-height:92vh}</style></head><body>${trimmed}</body></html>`
  }
  return null
}

/** Reads a target file path from a fenced block's info string (```ts path=src/x.ts). */
function detectFilePath(meta: string): string | null {
  if (!meta) return null
  const tagged = /(?:path|file|filename|title)\s*=\s*["']?([^"'\s]+)/i.exec(meta)
  if (tagged) return tagged[1] ?? null
  const token = meta.trim().split(/\s+/)[0] ?? ''
  if (token && !token.includes('=') && (token.includes('/') || /\.[a-z0-9]+$/i.test(token))) return token
  return null
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, copy] = useCopy()
  const [wrap, setWrap] = useState(false)
  const openPreview = useApp((state) => state.openPreview)
  const streaming = useContext(StreamingContext)
  const conversationId = useContext(ConversationContext)
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const proposeEdit = useWorkspace((state) => state.proposeEdit)

  const codeElement = Array.isArray(children) ? children[0] : children
  const elementProps =
    typeof codeElement === 'object' && codeElement !== null && 'props' in codeElement
      ? (codeElement as { props: { className?: string; 'data-meta'?: string } }).props
      : {}
  const className = String(elementProps.className ?? '')
  const language = /language-([\w+#.-]+)/.exec(className)?.[1]?.toLowerCase() ?? ''
  const code = textOf(children).replace(/\n$/, '')
  const preview = !streaming && PREVIEWABLE.has(language) ? previewDocument(language, code) : null
  const filePath = !streaming ? detectFilePath(String(elementProps['data-meta'] ?? '')) : null

  return (
    <div className="group/code relative my-4 overflow-hidden rounded-card border border-line bg-code-surface" dir="ltr">
      <div
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 z-10 flex h-9 items-center gap-1 bg-gradient-to-b from-code-surface via-code-surface/95 to-transparent px-2 opacity-0 transition-opacity duration-150 group-hover/code:pointer-events-auto group-hover/code:opacity-100 group-focus-within/code:pointer-events-auto group-focus-within/code:opacity-100',
          copied && 'opacity-100'
        )}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-meta tracking-wide text-subtle">
          {filePath ?? language ?? 'text'}
        </span>
        {filePath && activeRootId ? (
          <Tooltip label={`Review and apply to ${filePath}`}>
            <button
              type="button"
              onClick={() => void proposeEdit(filePath, code, undefined, conversationId)}
              className="flex h-6 items-center gap-1.5 rounded-control px-2 text-meta font-normal text-muted hover:bg-hover hover:text-fg"
            >
              <FileDiff className="size-3" /> Apply
            </button>
          </Tooltip>
        ) : null}
        {preview ? (
          <button
            type="button"
            onClick={() => void openPreview(language === 'html' ? 'HTML preview' : 'SVG preview', preview)}
            className="flex h-6 items-center gap-1.5 rounded-control px-2 text-meta font-normal text-muted hover:bg-hover hover:text-fg"
          >
            <Play className="size-3" /> Preview
          </button>
        ) : null}
        <Tooltip label="Toggle line wrap">
          <button
            type="button"
            aria-label="Toggle line wrap"
            onClick={() => setWrap((value) => !value)}
            className={cn('flex size-6 items-center justify-center rounded-control hover:bg-hover', wrap ? 'text-fg' : 'text-subtle')}
          >
            <TextWrap className="size-3.5" />
          </button>
        </Tooltip>
        <button
          type="button"
          onClick={() => copy(code)}
          className="flex h-6 items-center gap-1.5 rounded-control bg-control px-2 text-meta text-muted hover:bg-active hover:text-fg"
        >
          <span key={copied ? 'copied' : 'copy'} className="flex animate-icon-in">
            {copied ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
          </span>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className={cn('selectable', wrap && 'break-words whitespace-pre-wrap')}>{children}</pre>
    </div>
  )
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ href, children }) => {
    const link = (
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault()
          if (href) void api.app.openExternal(href)
        }}
      >
        {children}
      </a>
    )
    return href ? <Tooltip label={href}>{link}</Tooltip> : link
  },
  // Remote images are never fetched: an image URL in model output can carry
  // conversation data to a third party. Embedded (data:) images still render.
  img: ({ src, alt }) => {
    const source = typeof src === 'string' ? src : ''
    if (source.startsWith('data:image/')) return <img src={source} alt={alt ?? ''} />
    return (
      <a
        href={source}
        onClick={(event) => {
          event.preventDefault()
          if (source) void api.app.openExternal(source)
        }}
      >
        {alt && alt.length > 0 ? alt : 'image'} ↗
      </a>
    )
  },
  table: ({ children }) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  )
}

interface MdNode {
  type: string
  meta?: string | null
  data?: { hProperties?: Record<string, unknown> }
  children?: MdNode[]
}

/**
 * Carries a fenced block's info string (the text after the language, e.g.
 * `path=src/x.ts`) onto the rendered <code> as a `data-meta` attribute, which
 * react-markdown otherwise drops. CodeBlock reads it to offer "Apply to file".
 */
function remarkCodeMeta() {
  const walk = (node: MdNode): void => {
    if (node.type === 'code' && node.meta) {
      node.data = node.data ?? {}
      node.data.hProperties = { ...(node.data.hProperties ?? {}), 'data-meta': node.meta }
    }
    if (node.children) for (const child of node.children) walk(child)
  }
  return (tree: MdNode): void => walk(tree)
}

const remarkPlugins = [remarkGfm, remarkMath, remarkCodeMeta]
const rehypePlugins = [
  [rehypeKatex, { throwOnError: false, strict: false }],
  [rehypeHighlight, { detect: false, ignoreMissing: true }]
] as const

export const Markdown = memo(function Markdown({
  content,
  className,
  streaming = false,
  conversationId
}: {
  content: string
  className?: string
  streaming?: boolean
  /** The session this text belongs to; code-block Apply actions anchor their review to it. */
  conversationId?: string
}) {
  const prepared = useMemo(() => prepareMarkdown(content), [content])
  return (
    <ConversationContext.Provider value={conversationId ?? null}>
      <StreamingContext.Provider value={streaming}>
        <div className={cn('md', streaming && 'md-streaming', className)} dir="auto">
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins as unknown as NonNullable<Parameters<typeof ReactMarkdown>[0]['rehypePlugins']>}
            components={components}
          >
            {prepared}
          </ReactMarkdown>
        </div>
      </StreamingContext.Provider>
    </ConversationContext.Provider>
  )
})
