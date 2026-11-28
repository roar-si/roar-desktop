import {
  Binary,
  ChevronRight,
  EllipsisVertical,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  FolderOpen as RevealIcon,
  Image,
  MessageSquarePlus,
  RefreshCw,
  ScanSearch
} from 'lucide-react'
import { memo, type ReactNode } from 'react'
import type { FileEntry } from '@shared/schemas'
import { cn, formatBytes } from '@/lib/utils'
import { docKey, useWorkspace } from '@/store/workspace'
import { MenuItem, Popover, Spinner, Tooltip } from '../ui'

const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'html', 'htm', 'css', 'scss', 'less', 'py', 'go', 'rs',
  'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rb', 'php', 'swift', 'sh', 'bash', 'zsh', 'ps1',
  'yml', 'yaml', 'toml', 'ini', 'xml', 'sql', 'md', 'mdx', 'vue', 'svelte', 'lua', 'r', 'dart', 'ex', 'exs'
])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'svg'])
const BINARY_EXTS = new Set(['exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'class', 'jar', 'wasm', 'node'])

function iconFor(entry: FileEntry, expanded: boolean): ReactNode {
  if (entry.type === 'dir') return expanded ? <FolderOpen className="size-4 text-icon" /> : <Folder className="size-4 text-icon" />
  if (IMAGE_EXTS.has(entry.ext)) return <Image className="size-4 text-subtle" />
  if (BINARY_EXTS.has(entry.ext)) return <Binary className="size-4 text-subtle" />
  if (CODE_EXTS.has(entry.ext)) return <FileCode className="size-4 text-subtle" />
  return <FileText className="size-4 text-subtle" />
}

function RowMenu({ rootId, entry }: { rootId: string; entry: FileEntry }) {
  const addFileToChat = useWorkspace((state) => state.addFileToChat)
  const analyzeFile = useWorkspace((state) => state.analyzeFile)
  const reveal = useWorkspace((state) => state.reveal)
  const refresh = useWorkspace((state) => state.refresh)
  return (
    <Popover
      align="end"
      trigger={(props, open) => (
        <button
          type="button"
          aria-label="File actions"
          {...props}
          onClick={(event) => {
            event.stopPropagation()
            props.onClick()
          }}
          className={cn(
            'hover-reveal flex size-6 shrink-0 items-center justify-center rounded-control text-muted transition-opacity duration-150 ease-ui hover:bg-active hover:text-fg',
            open ? 'opacity-100' : 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100'
          )}
        >
          <EllipsisVertical className="size-3.5" />
        </button>
      )}
    >
      {(close) => (
        <div className="w-48 p-1.5">
          {entry.type === 'file' ? (
            <>
              <MenuItem
                icon={<MessageSquarePlus className="size-3.5" />}
                onClick={() => {
                  close()
                  void addFileToChat(rootId, entry.path)
                }}
              >
                Add to chat
              </MenuItem>
              <MenuItem
                icon={<ScanSearch className="size-3.5" />}
                onClick={() => {
                  close()
                  void analyzeFile(rootId, entry.path)
                }}
              >
                Analyze (static)
              </MenuItem>
            </>
          ) : (
            <MenuItem
              icon={<RefreshCw className="size-3.5" />}
              onClick={() => {
                close()
                void refresh(rootId, entry.path)
              }}
            >
              Refresh
            </MenuItem>
          )}
          <MenuItem
            icon={<RevealIcon className="size-3.5" />}
            onClick={() => {
              close()
              reveal(rootId, entry.path)
            }}
          >
            Reveal in file manager
          </MenuItem>
        </div>
      )}
    </Popover>
  )
}

function Row({ rootId, entry, depth }: { rootId: string; entry: FileEntry; depth: number }) {
  const expanded = useWorkspace((state) => state.expanded[`${rootId}::${entry.path}`] ?? false)
  const activeKey = useWorkspace((state) => {
    const group = state.groups[state.focusedGroup]
    const tab = group?.tabs[group.active]
    return tab?.kind === 'file' ? tab.key : null
  })
  const toggleDir = useWorkspace((state) => state.toggleDir)
  const openFilePath = useWorkspace((state) => state.openFilePath)
  const isActive = entry.type === 'file' && activeKey === docKey(rootId, entry.path)

  return (
    <>
      <Tooltip label={entry.path}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => (entry.type === 'dir' ? toggleDir(rootId, entry.path) : void openFilePath(rootId, entry.path))}
          onKeyDown={(event) => {
            // Keys pressed on the row's menu button belong to that button.
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              entry.type === 'dir' ? toggleDir(rootId, entry.path) : void openFilePath(rootId, entry.path)
            }
          }}
          aria-expanded={entry.type === 'dir' ? expanded : undefined}
          aria-current={isActive ? 'true' : undefined}
          className={cn(
            'group/row flex h-7 cursor-pointer items-center gap-1.5 rounded-control pr-1 text-ui transition-colors duration-150 ease-ui',
            isActive ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
          )}
          style={{ paddingLeft: `${6 + depth * 12}px` }}
        >
          {entry.type === 'dir' ? (
            <ChevronRight className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150 ease-ui', expanded && 'rotate-90')} />
          ) : (
            <span className="w-3.5 shrink-0" />
          )}
          <span className="shrink-0">{iconFor(entry, expanded)}</span>
          <span className="min-w-0 flex-1 truncate" dir="ltr">
            {entry.name}
          </span>
          {entry.type === 'file' && entry.size > 0 ? (
            <span className="shrink-0 pr-1 font-mono text-micro text-subtle opacity-0 transition-opacity duration-150 ease-ui group-hover/row:opacity-100">{formatBytes(entry.size)}</span>
          ) : null}
          <RowMenu rootId={rootId} entry={entry} />
        </div>
      </Tooltip>
      {entry.type === 'dir' && expanded ? <FileTree rootId={rootId} dir={entry.path} depth={depth + 1} /> : null}
    </>
  )
}

export const FileTree = memo(function FileTree({ rootId, dir, depth }: { rootId: string; dir: string; depth: number }) {
  const entries = useWorkspace((state) => state.listings[`${rootId}::${dir}`])
  const loading = useWorkspace((state) => state.loading[`${rootId}::${dir}`] ?? false)

  if (!entries) {
    return loading ? (
      <div className="flex items-center gap-2 py-1.5 text-secondary text-subtle" style={{ paddingLeft: `${12 + depth * 12}px` }}>
        <Spinner className="size-3.5" /> Loading…
      </div>
    ) : null
  }
  if (entries.length === 0) {
    return (
      <p className="py-1 text-secondary text-subtle italic" style={{ paddingLeft: `${20 + depth * 12}px` }}>
        empty
      </p>
    )
  }
  return (
    <>
      {entries.map((entry) => (
        <Row key={entry.path} rootId={rootId} entry={entry} depth={depth} />
      ))}
    </>
  )
})
