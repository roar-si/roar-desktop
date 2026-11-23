import { ArrowUpRight, Circle, PenLine, Square, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { sendToAgent } from '@/lib/browserContext'
import { cn, errorMessage } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useBrowser } from '@/store/browser'
import { Button, IconButton, Modal, TextArea } from '../ui'

type Tool = 'pen' | 'rect' | 'ellipse' | 'arrow'
type Point = { x: number; y: number }
interface Mark {
  tool: Tool
  color: string
  points: Point[]
}

const COLORS = [
  { token: '--annotation-red', label: '#ff3b30' },
  { token: '--annotation-amber', label: '#ffb000' },
  { token: '--annotation-green', label: '#34c759' },
  { token: '--annotation-blue', label: '#0a84ff' },
  { token: '--annotation-white', label: '#ffffff' }
]
/** Canvas cannot read CSS variables; the palette's values live in the theme tokens. */
const COLOR_FALLBACK = '#ffffff'
const TOOLS: Array<{ id: Tool; label: string; icon: typeof PenLine }> = [
  { id: 'pen', label: 'Draw', icon: PenLine },
  { id: 'rect', label: 'Rectangle', icon: Square },
  { id: 'ellipse', label: 'Ellipse', icon: Circle },
  { id: 'arrow', label: 'Arrow', icon: ArrowUpRight }
]

/** Draws one mark in image pixels; `scale` sets the line width for the image's size. */
function draw(context: CanvasRenderingContext2D, mark: Mark, scale: number, palette: ReadonlyMap<string, string>): void {
  const points = mark.points
  const first = points[0]
  const last = points[points.length - 1]
  if (!first || !last) return
  const resolvedColor = palette.get(mark.color) ?? COLOR_FALLBACK
  context.strokeStyle = resolvedColor
  context.fillStyle = resolvedColor
  context.lineWidth = 3 * scale
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.beginPath()
  if (mark.tool === 'pen') {
    context.moveTo(first.x, first.y)
    for (const point of points.slice(1)) context.lineTo(point.x, point.y)
    context.stroke()
  } else if (mark.tool === 'rect') {
    context.strokeRect(Math.min(first.x, last.x), Math.min(first.y, last.y), Math.abs(last.x - first.x), Math.abs(last.y - first.y))
  } else if (mark.tool === 'ellipse') {
    context.ellipse((first.x + last.x) / 2, (first.y + last.y) / 2, Math.abs(last.x - first.x) / 2, Math.abs(last.y - first.y) / 2, 0, 0, Math.PI * 2)
    context.stroke()
  } else {
    context.moveTo(first.x, first.y)
    context.lineTo(last.x, last.y)
    context.stroke()
    const angle = Math.atan2(last.y - first.y, last.x - first.x)
    const head = 14 * scale
    context.beginPath()
    context.moveTo(last.x, last.y)
    context.lineTo(last.x - head * Math.cos(angle - Math.PI / 6), last.y - head * Math.sin(angle - Math.PI / 6))
    context.lineTo(last.x - head * Math.cos(angle + Math.PI / 6), last.y - head * Math.sin(angle + Math.PI / 6))
    context.closePath()
    context.fill()
  }
}

/**
 * Arrow keys move through a radiogroup and choose as they go; the checked radio
 * is the group's only tab stop, so Tab leaves the group instead of walking it.
 */
function onRadioKey(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
  const current = items.indexOf(event.target as HTMLElement)
  if (current === -1) return
  event.preventDefault()
  const next =
    event.key === 'ArrowLeft' || event.key === 'ArrowUp'
      ? Math.max(0, current - 1)
      : event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? Math.min(items.length - 1, current + 1)
        : event.key === 'Home'
          ? 0
          : items.length - 1
  items[next]?.focus()
  items[next]?.click()
}

/**
 * Marks up a screenshot of the page — freehand, boxes, ellipses, arrows — and
 * sends it, with a note and any selected elements, to the agent's message.
 */
export function Annotator() {
  const annotating = useBrowser((store) => store.annotating)
  const close = useBrowser((store) => store.closeAnnotation)
  const selection = useBrowser((store) => store.selection)
  const [tool, setTool] = useState<Tool>('rect')
  const [color, setColor] = useState(COLORS[0]!.token)
  const [marks, setMarks] = useState<Mark[]>([])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const drawing = useRef<Mark | null>(null)
  const paletteRef = useRef<{ key: string; colors: Map<string, string> }>({ key: '', colors: new Map() })

  // Resolving a token is a style read; cache the palette and only re-read when the theme changes.
  const palette = useCallback(() => {
    const root = document.documentElement
    const key = `${root.dataset.theme ?? ''}|${root.dataset.accent ?? ''}`
    const cached = paletteRef.current
    if (cached.key === key) return cached.colors
    const style = getComputedStyle(root)
    const colors = new Map(COLORS.map(({ token }) => [token, style.getPropertyValue(token).trim() || COLOR_FALLBACK]))
    paletteRef.current = { key, colors }
    return colors
  }, [])

  const render = useCallback(() => {
    const canvas = canvasRef.current
    const image = imageRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !image || !context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0)
    const scale = Math.max(1, canvas.width / 1200)
    const colors = palette()
    for (const mark of drawing.current ? [...marks, drawing.current] : marks) draw(context, mark, scale, colors)
  }, [marks, palette])

  useEffect(() => {
    if (!annotating) return
    const image = new Image()
    image.onload = () => {
      imageRef.current = image
      const canvas = canvasRef.current
      if (canvas) {
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
      }
      render()
    }
    image.src = annotating.src
  }, [annotating, render])

  useEffect(() => render(), [render])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        setMarks((list) => list.slice(0, -1))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!annotating) return null

  const toImage = (event: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: ((event.clientX - rect.left) / rect.width) * event.currentTarget.width, y: ((event.clientY - rect.top) / rect.height) * event.currentTarget.height }
  }

  const send = (): void => {
    const canvas = canvasRef.current
    if (!canvas) return
    setBusy(true)
    canvas.toBlob((blob) => {
      if (!blob) {
        setBusy(false)
        useApp.getState().toast('error', 'The annotated screenshot could not be made.')
        return
      }
      void blob
        .arrayBuffer()
        .then((data) =>
          sendToAgent({
            url: annotating.url,
            elements: selection.map((item) => ({ element: item.element, sources: item.sources })),
            note,
            image: { data, name: `browser-annotation-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png` }
          })
        )
        .then(close)
        .catch((error) => useApp.getState().toast('error', errorMessage(error)))
        .finally(() => setBusy(false))
    }, 'image/png')
  }

  return (
    <Modal onClose={close} className="flex max-h-[92vh] w-[min(1200px,96vw)] flex-col" labelledBy="annotate-title">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <h2 id="annotate-title" className="text-heading font-semibold">
          Annotate
        </h2>
        <span className="min-w-0 flex-1 truncate font-mono text-secondary text-subtle">{annotating.url}</span>
        <div className="flex items-center gap-0.5 rounded-control bg-hover p-0.5" role="radiogroup" aria-label="Markup tool" onKeyDown={onRadioKey}>
          {TOOLS.map(({ id, label, icon: Icon }) => (
            <IconButton key={id} label={label} active={tool === id} tabIndex={tool === id ? 0 : -1} onClick={() => setTool(id)} role="radio" aria-checked={tool === id}>
              <Icon className="size-3.5" />
            </IconButton>
          ))}
        </div>
        <div className="flex items-center gap-1" role="radiogroup" aria-label="Colour" onKeyDown={onRadioKey}>
          {COLORS.map(({ token, label }) => (
            <button key={token} type="button" role="radio" aria-checked={color === token} tabIndex={color === token ? 0 : -1} aria-label={`Colour ${label}`} onClick={() => setColor(token)} className={cn('size-6 rounded-full border border-line-strong', color === token && 'ring-2 ring-accent ring-offset-1 ring-offset-elevated')} style={{ background: `var(${token})` }} />
          ))}
        </div>
        <IconButton label="Undo (Ctrl+Z)" disabled={marks.length === 0} onClick={() => setMarks((list) => list.slice(0, -1))}>
          <Undo2 className="size-3.5" />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-code-surface p-3">
        <canvas
          ref={canvasRef}
          className="max-h-[62vh] max-w-full cursor-crosshair rounded-control border border-line"
          data-testid="annotate-canvas"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            drawing.current = { tool, color, points: [toImage(event)] }
          }}
          onPointerMove={(event) => {
            const current = drawing.current
            if (!current) return
            const point = toImage(event)
            current.points = current.tool === 'pen' ? [...current.points, point] : [current.points[0]!, point]
            render()
          }}
          onPointerUp={() => {
            const current = drawing.current
            drawing.current = null
            if (current && current.points.length > 1) setMarks((list) => [...list, current])
            else render()
          }}
        />
      </div>
      <div className="flex items-end gap-2 border-t border-line px-4 py-3">
        <TextArea value={note} onChange={(event) => setNote(event.target.value)} rows={2} placeholder="What should the agent change here?" aria-label="Note" className="min-w-0 flex-1 text-ui" data-autofocus />
        <div className="flex shrink-0 flex-col items-end gap-1">
          {selection.length > 0 ? <span className="text-meta text-subtle">+ {selection.length} selected element{selection.length === 1 ? '' : 's'}</span> : null}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy} onClick={send} data-testid="annotate-send">
              Add to the agent's message
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
