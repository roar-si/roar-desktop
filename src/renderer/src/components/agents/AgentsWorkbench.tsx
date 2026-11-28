import { Columns2, FolderTree, GripVertical, Maximize2, Minimize2, PanelRight, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { MAX_TILES } from '@shared/schemas'
import { WORKBENCH_COMFORT } from '@/lib/responsive'
import { tileAreas } from '@/lib/tiles'
import { cn } from '@/lib/utils'
import { listModelOptions, projectById, useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { useLayout, useWorkbenchUi, workbench } from '@/store/workbench'
import { SessionView } from '../SessionView'
import { SessionStatusMark, useSessionState } from '../SessionStatus'
import { ConversationMenu } from '../Sidebar'
import { IconButton, Resizer, Tooltip, useDragSize } from '../ui'
import { ReviewPane } from './ReviewPane'

/** Drag payload types; a session comes from the sidebar, a tile from a tile header. */
export const SESSION_MIME = 'application/x-roar-session'
const TILE_MIME = 'application/x-roar-tile'

function TileTitle({ session, renaming, setRenaming }: { session: string | null; renaming: boolean; setRenaming: (value: boolean) => void }) {
  const title = useChat((state) => (session ? (state.conversations[session]?.title ?? state.metas.find((meta) => meta.id === session)?.title) : undefined))
  const projectId = useChat((state) => (session ? state.conversations[session]?.projectId : state.draft.projectId))
  const project = useApp((state) => projectById(state, projectId ?? null))
  const rename = useChat((state) => state.rename)

  if (renaming && session) {
    return (
      <input
        autoFocus
        defaultValue={title}
        dir="auto"
        aria-label="Session title"
        onBlur={(event) => {
          setRenaming(false)
          rename(session, event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          else if (event.key === 'Escape') setRenaming(false)
        }}
        className="selectable h-6 min-w-0 flex-1 rounded-control border border-focus bg-control px-1.5 text-ui"
      />
    )
  }
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <Tooltip label={session ? `${title || 'Untitled session'}\nDouble-click to rename` : undefined}>
        <span
          className={cn('min-w-0 truncate text-ui', session ? 'font-normal text-fg' : 'text-muted')}
          dir="auto"
          onDoubleClick={() => session && setRenaming(true)}
          data-testid="tile-title"
        >
          {session ? title || 'Untitled session' : 'New session'}
        </span>
      </Tooltip>
      {project ? (
        <span className="hidden min-w-0 shrink items-center gap-1 truncate text-meta text-subtle @[26rem]:flex">
          <FolderTree className="size-3 shrink-0" />
          <span className="truncate">{project.name}</span>
        </span>
      ) : null}
    </span>
  )
}

function DropZone({ label, onDrop, className, testId }: { label: string; onDrop: (event: DragEvent) => void; className: string; testId: string }) {
  const [over, setOver] = useState(false)
  return (
    <div
      onDragOver={(event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setOver(false)
        onDrop(event)
      }}
      data-testid={testId}
      className={cn(
        'absolute z-30 flex animate-fade-in items-center justify-center rounded-card border-2 border-dashed text-secondary font-normal transition-colors duration-150 ease-ui',
        over ? 'border-accent bg-accent-soft text-fg' : 'border-line-strong bg-bg/70 text-muted',
        className
      )}
    >
      {label}
    </div>
  )
}

function Tile({ index, session, count }: { index: number; session: string | null; count: number }) {
  const focused = useLayout((layout) => layout.agents.focused === index)
  const maximized = useLayout((layout) => layout.agents.maximized)
  const drag = useWorkbenchUi((state) => state.drag)
  const setDrag = useWorkbenchUi((state) => state.setDrag)
  const meta = useChat((state) => (session ? (state.conversations[session] ?? state.metas.find((item) => item.id === session)) : undefined))
  const status = useSessionState(session)
  const many = count > 1
  const [compact, setCompact] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const tileRef = useRef<HTMLElement>(null)

  // Small tiles drop the starter suggestions; measured, not guessed from the count.
  useEffect(() => {
    const element = tileRef.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setCompact((entry?.contentRect.height ?? 600) < 520))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const dropTargets = drag !== null && !(drag.kind === 'tile' && drag.index === index) && !(drag.kind === 'session' && drag.session === session)
  const canSplit = count < MAX_TILES && drag?.kind === 'session'

  return (
    <section
      ref={tileRef}
      aria-label={`Tile ${index + 1}${meta ? `: ${meta.title}` : ': new session'}`}
      data-testid="session-tile"
      data-tile-index={index}
      data-tile-focused={focused}
      onPointerDownCapture={() => !focused && workbench.focusTile(index)}
      onFocusCapture={() => !focused && workbench.focusTile(index)}
      className={cn(
        '@container relative flex h-full min-h-0 min-w-0 flex-1 animate-fade-in flex-col overflow-hidden bg-bg transition-[border-color,background-color,box-shadow] duration-150 ease-ui',
        many && 'rounded-card border',
        many && (focused ? 'border-line-strong' : 'border-line')
      )}
    >
      <header
        draggable={many}
        onDragStart={(event) => {
          event.dataTransfer.setData(TILE_MIME, String(index))
          event.dataTransfer.effectAllowed = 'move'
          setDrag({ kind: 'tile', index })
        }}
        onDragEnd={() => setDrag(null)}
        className={cn('flex h-9 shrink-0 items-center gap-1.5 border-b pr-1 pl-2 transition-colors duration-150 ease-ui', focused && many ? 'border-line bg-hover' : 'border-line')}
      >
        {many ? <GripVertical className="size-3.5 shrink-0 cursor-grab text-subtle" aria-hidden="true" /> : null}
        <Tooltip label={`Ctrl+${index + 1}`}>
          <span className="text-meta text-subtle tabular-nums">{index + 1}</span>
        </Tooltip>
        <TileTitle session={session} renaming={renaming} setRenaming={setRenaming} />
        <SessionStatusMark state={status} />
        <IconButton
          label={count >= MAX_TILES ? 'Tile limit reached. Close a tile to split.' : 'New session beside (Ctrl+\\)'}
          disabled={count >= MAX_TILES}
          onClick={() => workbench.split(null, index)}
        >
          <Columns2 className="size-3.5" />
        </IconButton>
        {many ? (
          <IconButton label={maximized ? 'Restore tiles (Ctrl+Shift+Enter)' : 'Maximize tile (Ctrl+Shift+Enter)'} onClick={() => {
            workbench.focusTile(index)
            workbench.toggleMaximize()
          }}>
            {maximized ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </IconButton>
        ) : null}
        {meta && session ? <ConversationMenu meta={{ id: session, title: meta.title, pinned: meta.pinned }} onRename={() => setRenaming(true)} trigger="button" small /> : null}
        {many || session !== null ? (
          <IconButton label="Close tile (Ctrl+W)" onClick={() => workbench.closeTile(index)} data-testid="close-tile">
            <X className="size-3.5" />
          </IconButton>
        ) : null}
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <SessionView session={session} compact={compact || count > 2} />
      </div>
      {dropTargets ? (
        drag.kind === 'tile' ? (
          <DropZone label="Swap tiles" testId="drop-swap" className="inset-2" onDrop={() => {
            workbench.swapTiles(drag.index, index)
            setDrag(null)
          }} />
        ) : (
          <>
            <DropZone
              label="Open here"
              testId="drop-open"
              className={canSplit ? 'inset-y-2 left-2 right-[34%]' : 'inset-2'}
              onDrop={(event) => {
                const id = event.dataTransfer.getData(SESSION_MIME)
                if (id) workbench.openInTile(id, index)
                setDrag(null)
              }}
            />
            {canSplit ? (
              <DropZone
                label="Split"
                testId="drop-split"
                className="inset-y-2 right-2 w-[calc(34%-12px)]"
                onDrop={(event) => {
                  const id = event.dataTransfer.getData(SESSION_MIME)
                  if (id) workbench.split(id, index)
                  setDrag(null)
                }}
              />
            ) : null}
          </>
        )
      ) : null}
    </section>
  )
}

const clampRatio = (value: number): number => Math.min(0.85, Math.max(0.15, value))

function TileGrid() {
  const tiles = useLayout((layout) => layout.agents.tiles)
  const focused = useLayout((layout) => layout.agents.focused)
  const maximized = useLayout((layout) => layout.agents.maximized)
  const columnRatio = useLayout((layout) => layout.agents.columnRatio)
  const rowRatio = useLayout((layout) => layout.agents.rowRatio)
  const gridRef = useRef<HTMLDivElement>(null)
  const columns = useDragSize(columnRatio, clampRatio, (value) => workbench.setRatios({ columnRatio: value }))
  const rows = useDragSize(rowRatio, clampRatio, (value) => workbench.setRatios({ rowRatio: value }))

  if (maximized || tiles.length === 1) {
    const index = maximized ? focused : 0
    return (
      <div className={cn('flex min-h-0 min-w-0 flex-1', tiles.length > 1 && 'p-1.5')}>
        <Tile key={tiles[index] ?? 'draft'} index={index} session={tiles[index] ?? null} count={maximized ? tiles.length : 1} />
      </div>
    )
  }

  // Tiles are laid out as two columns; a column holding two tiles stacks them at the row ratio.
  const areas = tileAreas(tiles.length)
  const column = (number: number): ReactNode[] => {
    const cells = tiles.map((session, index) => ({ session, index, area: areas[index]! })).filter((cell) => cell.area.column === number)
    const nodes: ReactNode[] = []
    cells.forEach((cell, position) => {
      if (position > 0) {
        nodes.push(
          <Resizer
            key={`row-${number}`}
            orientation="horizontal"
            label="Resize tile rows"
            value={rows.value * 100}
            min={15}
            max={85}
            onDrag={(delta) => rows.drag(delta / (gridRef.current?.clientHeight ?? 1))}
            onCommit={rows.commit}
            onStep={(direction) => rows.step(rows.value + direction * 0.05)}
            onReset={() => rows.step(0.5)}
          />
        )
      }
      nodes.push(
        <div key={cell.session ?? 'draft'} className="flex min-h-0 min-w-0 flex-col" style={{ flex: cells.length === 1 ? '1 1 0' : `${position === 0 ? rows.value : 1 - rows.value} 1 0` }}>
          <Tile index={cell.index} session={cell.session} count={tiles.length} />
        </div>
      )
    })
    return nodes
  }

  return (
    <div ref={gridRef} className="flex min-h-0 min-w-0 flex-1 gap-0 p-1.5" data-testid="tile-grid">
      <div className="flex min-h-0 min-w-0 flex-col gap-1.5" style={{ flex: `${columns.value} 1 0` }}>
        {column(1)}
      </div>
      <Resizer
        orientation="vertical"
        label="Resize tile columns"
        value={columns.value * 100}
        min={15}
        max={85}
        className="mx-[0px] w-1.5"
        onDrag={(delta) => columns.drag(delta / (gridRef.current?.clientWidth ?? 1))}
        onCommit={columns.commit}
        onStep={(direction) => columns.step(columns.value + direction * 0.05)}
        onReset={() => columns.step(0.5)}
      />
      <div className="flex min-h-0 min-w-0 flex-col gap-1.5" style={{ flex: `${1 - columns.value} 1 0` }}>
        {column(2)}
      </div>
    </div>
  )
}

/** The smallest review beside the tiles; below its minimum the review floats. */
const MIN_REVIEW = 280
/**
 * The width the tiles keep whenever the review is docked. It is two minimum
 * tile columns, so a split view is not squeezed to unusable tiles while the
 * review takes the remaining room. Below this the review floats over the
 * workbench instead, keeping the tiles at their full width.
 */
const REVIEW_COMFORT_RESERVE = WORKBENCH_COMFORT + 7

const clampReview = (value: number, available: number): number =>
  Math.min(Math.min(960, Math.max(MIN_REVIEW, available - REVIEW_COMFORT_RESERVE)), Math.max(MIN_REVIEW, value))

/** Sessions first: tiled agent sessions, with the focused session's review beside them. */
export function AgentsWorkbench() {
  const reviewOpen = useLayout((layout) => layout.agents.reviewOpen)
  const reviewWidth = useLayout((layout) => layout.agents.reviewWidth)
  const focused = useLayout((layout) => layout.agents.focused)
  const maximized = useLayout((layout) => layout.agents.maximized)
  const tileCount = useLayout((layout) => layout.agents.tiles.length)
  const activeId = useChat((state) => state.activeId)
  const reviewForced = useWorkbenchUi((state) => state.reviewForced)
  const setReviewForced = useWorkbenchUi((state) => state.setReviewForced)
  const setReviewSuppressed = useWorkbenchUi((state) => state.setReviewSuppressed)
  const hasModels = useApp((state) => listModelOptions(state.providers).length > 0)
  const areaRef = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  const [composerInset, setComposerInset] = useState(0)
  const review = useDragSize(reviewWidth, (value) => clampReview(value, available || 960), (value) => workbench.setReviewWidth(value))

  useLayoutEffect(() => {
    const element = areaRef.current
    if (!element) return
    const update = (): void => setAvailable(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // The review narrows with the workbench so the tiles keep their comfortable
  // width; its saved width comes back when there is room. Below both the tile
  // comfort and the review minimum it floats instead of squeezing the tiles.
  const width = available > 0 ? clampReview(review.value, available) : review.value
  const floating = available > 0 && available < REVIEW_COMFORT_RESERVE + MIN_REVIEW
  const floatingWidth = Math.min(380, Math.max(MIN_REVIEW, Math.floor(available / 2)))

  // A narrow workbench collapses the review instead of covering the tiles, so
  // panels give way in order and nothing overlaps. The rail and the shortcuts
  // still force it open when the user asks for it.
  const suppressed = floating && !reviewForced
  useLayoutEffect(() => {
    setReviewSuppressed(suppressed)
  }, [suppressed, setReviewSuppressed])
  // A forced floating review lasts while the workbench is narrow; once the
  // review can dock again, the saved open flag decides.
  useEffect(() => {
    if (reviewForced && !floating) setReviewForced(false)
  }, [floating, reviewForced, setReviewForced])

  // A floating review stops above the focused tile's composer, so the send
  // button stays usable while the user reads the changes. The composer is
  // replaced when a tile is maximized or its session changes, so look it up on
  // every measurement instead of holding the first one: a detached node
  // measures as zero and would push the review out of the workbench.
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area) return
    let composer: HTMLElement | null = null
    const findComposer = (): HTMLElement | null =>
      area.querySelector<HTMLElement>('[data-testid="session-tile"][data-tile-focused="true"] [data-composer]')
    const update = (): void => {
      const current = findComposer()
      if (current !== composer) {
        if (composer) observer.unobserve(composer)
        composer = current
        if (composer) observer.observe(composer)
      }
      if (!composer) {
        setComposerInset(0)
        return
      }
      const areaRect = area.getBoundingClientRect()
      const composerRect = composer.getBoundingClientRect()
      const limit = Math.max(0, Math.round(areaRect.height) - 8)
      setComposerInset(Math.min(limit, Math.max(0, Math.round(areaRect.bottom - composerRect.top))))
    }
    const observer = new ResizeObserver(update)
    observer.observe(area)
    update()
    return () => observer.disconnect()
  }, [focused, tileCount, reviewOpen, activeId, hasModels, maximized])

  return (
    <div ref={areaRef} className="relative flex min-h-0 min-w-0 flex-1" data-testid="agents-workbench">
      <TileGrid />
      {reviewOpen && !suppressed ? (
        floating ? (
          // When the user asks for it in a narrow workbench, the review floats over the tiles rather than squeezing them.
          <div
            className="absolute top-0 right-0 z-30 flex animate-panel-in flex-col border-l border-b border-line bg-bg shadow-pop"
            style={{ width: floatingWidth, bottom: composerInset > 0 ? composerInset + 8 : 0 }}
            onKeyDown={(event) => event.key === 'Escape' && workbench.toggleReview(false)}
          >
            <ReviewPane />
          </div>
        ) : (
          <>
            <Resizer
              orientation="vertical"
              label="Resize review"
              value={width}
              min={MIN_REVIEW}
              max={available > 0 ? Math.max(MIN_REVIEW, available - REVIEW_COMFORT_RESERVE) : 960}
              onDrag={(delta) => review.drag(delta, -1)}
              onCommit={review.commit}
              onStep={(direction) => review.step(width - direction * 24)}
              onReset={() => review.step(380)}
            />
            <div className="flex min-h-0 shrink-0 animate-panel-in flex-col border-l border-line" style={{ width }}>
              <ReviewPane />
            </div>
          </>
        )
      ) : (
        <div className="flex shrink-0 flex-col items-center border-l border-line bg-bg px-1 py-1.5">
          <IconButton label="Show review (Ctrl+Shift+R)" onClick={() => workbench.showReview()} data-testid="show-review">
            <PanelRight className="size-3.5" />
          </IconButton>
        </div>
      )}
    </div>
  )
}
