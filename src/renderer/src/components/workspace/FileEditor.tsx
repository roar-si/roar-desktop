import { Binary, Image as ImageIcon, MessageSquarePlus, RotateCcw, Save, ScanSearch } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { sameContent } from '@/lib/diff'
import { cn, formatBytes } from '@/lib/utils'
import { useWorkspace } from '@/store/workspace'
import { Button, IconButton } from '../ui'

export function FileEditor() {
  const openFile = useWorkspace((state) => state.openFile)
  const revealLine = useWorkspace((state) => state.revealLine)
  const buffer = useWorkspace((state) => state.buffer)
  const saving = useWorkspace((state) => state.saving)
  const setBuffer = useWorkspace((state) => state.setBuffer)
  const save = useWorkspace((state) => state.save)
  const revert = useWorkspace((state) => state.revert)
  const addFileToChat = useWorkspace((state) => state.addFileToChat)
  const analyzeFile = useWorkspace((state) => state.analyzeFile)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // A newly opened file starts at its top, unless it was opened at a line (the effect below).
  useEffect(() => {
    const area = textareaRef.current
    if (area && useWorkspace.getState().revealLine === null) area.scrollTop = 0
  }, [openFile?.path])

  // A search result's line is scrolled into view and selected, once. Clearing the request
  // re-runs only this effect, which then does nothing, so the position stays where it is.
  useEffect(() => {
    if (revealLine === null) return
    const area = textareaRef.current
    if (!area) {
      useWorkspace.setState({ revealLine: null })
      return
    }
    const lines = area.value.split('\n')
    const line = Math.min(Math.max(revealLine, 1), lines.length)
    const start = lines.slice(0, line - 1).reduce((sum, text) => sum + text.length + 1, 0)
    const height = Number.parseFloat(getComputedStyle(area).lineHeight) || 20
    area.focus()
    area.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0))
    area.scrollTop = Math.max(0, (line - 4) * height)
    useWorkspace.setState({ revealLine: null })
  }, [openFile?.path, revealLine])

  if (!openFile) return null
  const dirty = openFile.text && !openFile.truncated && !sameContent(openFile.saved, buffer)
  const lineCount = buffer.length === 0 ? 0 : buffer.split('\n').length
  const editable = openFile.text && !openFile.truncated

  return (
    <div className="flex min-h-0 flex-1 flex-col" dir="ltr">
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        <span className="min-w-0 flex-1 truncate pl-1 font-mono text-[12px]" title={openFile.path}>
          {openFile.path}
          {dirty ? <span className="ml-1.5 text-accent">●</span> : null}
        </span>
        <IconButton
          label="Add to chat"
          size="sm"
          onClick={() => void addFileToChat(openFile.rootId, openFile.path)}
        >
          <MessageSquarePlus className="size-3.5" />
        </IconButton>
        <IconButton label="Analyze (static)" size="sm" onClick={() => void analyzeFile(openFile.rootId, openFile.path)}>
          <ScanSearch className="size-3.5" />
        </IconButton>
        <IconButton label="Revert changes" size="sm" disabled={!dirty} onClick={revert}>
          <RotateCcw className="size-3.5" />
        </IconButton>
        <Button size="sm" variant={dirty ? 'primary' : 'secondary'} icon={<Save className="size-3.5" />} disabled={!dirty || saving} loading={saving} onClick={save}>
          Save
        </Button>
      </div>

      {editable ? (
        <textarea
          ref={textareaRef}
          value={buffer}
          onChange={(event) => setBuffer(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              event.preventDefault()
              const target = event.currentTarget
              const { selectionStart, selectionEnd, value } = target
              const next = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`
              setBuffer(next)
              requestAnimationFrame(() => target.setSelectionRange(selectionStart + 2, selectionStart + 2))
            } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              save()
            }
          }}
          spellCheck={false}
          wrap="off"
          data-testid="file-editor"
          className="selectable min-h-0 flex-1 resize-none bg-bg p-3 font-mono text-[12.5px] leading-[1.6] text-fg outline-none"
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <span className="flex size-12 items-center justify-center rounded-xl bg-hover text-subtle">
            {openFile.truncated ? <ImageIcon className="size-6" /> : <Binary className="size-6" />}
          </span>
          <div>
            <p className="text-[13px] font-medium">
              {openFile.truncated ? 'This file is too large to edit here' : 'This is a binary file'}
            </p>
            <p className="mt-1 text-[12px] text-muted">
              {formatBytes(openFile.size)}
              {openFile.truncated ? ' · open it in an external editor to change it' : ' · it cannot be edited as text'}
            </p>
          </div>
          <Button size="sm" icon={<ScanSearch className="size-3.5" />} onClick={() => void analyzeFile(openFile.rootId, openFile.path)}>
            Analyze statically
          </Button>
        </div>
      )}

      <div className={cn('flex items-center justify-between border-t border-line px-3 py-1 text-[11px] text-subtle')}>
        <span>{openFile.text ? `${lineCount} lines` : 'binary'}</span>
        <span>{formatBytes(openFile.size)}</span>
      </div>
    </div>
  )
}
