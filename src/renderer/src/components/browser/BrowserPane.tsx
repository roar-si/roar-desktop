import { ArrowLeft, ArrowRight, Bot, Camera, Code2, Crosshair, ExternalLink, Globe, Hand, LoaderCircle, Monitor, MoreHorizontal, PanelBottom, PanelRight, Plug, Plus, RotateCw, Smartphone, SquareDashedMousePointer, Tablet, TerminalSquare, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { VIEWPORT_PRESETS, type BrowserInput, type BrowserTabInfo, type Viewport } from '@shared/browser'
import { api, cn, errorMessage, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { activeTab, browserPane, useBrowser } from '@/store/browser'
import { Button, IconButton, MenuItem, Popover, Resizer, Tooltip, useDragSize } from '../ui'
import { Annotator } from './Annotator'
import { Inspector } from './Inspector'

const PROFILE_LABEL = { roar: "Roar's profile", private: 'Private', extension: 'Your Chrome (Roar extension)' } as const

/* ───────────── Tabs ───────────── */

function TabButton({ tab, active }: { tab: BrowserTabInfo; active: boolean }) {
  const label = tab.title || (tab.url === 'about:blank' ? 'New tab' : tab.url)
  const errors = tab.errors > 0 ? `, ${tab.errors} console error${tab.errors === 1 ? '' : 's'}` : ''
  return (
    <div
      role="tab"
      aria-selected={active}
      aria-label={`${label}${errors}`}
      aria-keyshortcuts="Delete"
      tabIndex={active ? 0 : -1}
      title={`${tab.title}\n${tab.url}\nDelete or middle-click to close`}
      data-testid="browser-tab"
      onClick={() => void api.browser.activate(tab.id).catch((error) => logError('browser.activate', error))}
      onAuxClick={(event) => event.button === 1 && void api.browser.closeTab(tab.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') void api.browser.activate(tab.id)
        else if (event.key === 'Delete') void api.browser.closeTab(tab.id)
      }}
      className={cn(
        'group/tab relative flex h-full max-w-48 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 border-r border-line pr-1 pl-2.5 text-ui transition-colors focus-visible:outline-offset-[-2px]',
        active ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
      )}
    >
      {tab.loading ? <LoaderCircle className="size-3 shrink-0 animate-spin text-subtle" /> : tab.agent ? <Bot className="size-3 shrink-0 text-icon" aria-label="Opened by the agent" /> : <Globe className="size-3 shrink-0 text-icon" />}
      <span className="min-w-0 truncate">{label}</span>
      {tab.errors > 0 ? (
        <span aria-hidden="true" className="shrink-0 rounded-full bg-danger-soft px-1 text-micro leading-4 font-normal text-danger tabular-nums">
          {tab.errors}
        </span>
      ) : null}
      {/* Pointer users get a visible close control; keyboard users close with Delete. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close tab"
        onClick={(event) => {
          event.stopPropagation()
          void api.browser.closeTab(tab.id)
        }}
        className={cn(
          'flex size-6 shrink-0 items-center justify-center rounded-control text-icon transition-[color,background-color,opacity] duration-150 ease-ui hover:bg-active hover:text-fg',
          active ? 'pointer-events-auto' : 'pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100'
        )}
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

function AdoptMenu({ close }: { close: () => void }) {
  const [tabs, setTabs] = useState<Array<{ targetId: string; title: string; url: string }> | null>(null)
  useEffect(() => {
    void api.browser
      .externalTabs()
      .then(setTabs)
      .catch((error) => {
        setTabs([])
        useApp.getState().toast('error', errorMessage(error))
      })
  }, [])
  return (
    <div className="w-80 p-1.5">
      <p className="px-2.5 pt-1 pb-1.5 text-secondary text-subtle">Bring one of your browser's tabs into Roar. Roar and its agent see only the tabs you bring in or open here.</p>
      {tabs === null ? (
        <p className="px-2.5 py-2 text-secondary text-muted">Listing tabs…</p>
      ) : tabs.length === 0 ? (
        <p className="px-2.5 py-2 text-secondary text-muted">No other tabs are open.</p>
      ) : (
        <div className="max-h-72 overflow-y-auto">
          {tabs.map((tab) => (
            <MenuItem
              key={tab.targetId}
              icon={<Globe className="size-3.5" />}
              onClick={() => {
                close()
                void api.browser.adopt(tab.targetId).catch((error) => useApp.getState().toast('error', errorMessage(error)))
              }}
            >
              <span className="block truncate">{tab.title || tab.url}</span>
              <span className="block truncate text-meta text-subtle">{tab.url}</span>
            </MenuItem>
          ))}
        </div>
      )}
    </div>
  )
}

function TabStrip() {
  const state = useBrowser((store) => store.state)
  const dock = useApp((app) => app.settings.layout.browser.dock)
  const tabs = state?.tabs ?? []
  return (
    <div className="flex h-9 shrink-0 items-stretch border-b border-line bg-bg">
      <div
        role="tablist"
        aria-label="Browser tabs"
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
          const current = items.indexOf(event.target as HTMLElement)
          if (current === -1) return
          event.preventDefault()
          const next = event.key === 'ArrowLeft' ? Math.max(0, current - 1) : event.key === 'ArrowRight' ? Math.min(items.length - 1, current + 1) : event.key === 'Home' ? 0 : items.length - 1
          items[next]?.focus()
          items[next]?.click()
        }}
      >
        {tabs.map((tab) => (
          <TabButton key={tab.id} tab={tab} active={tab.id === state?.activeTab} />
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 px-1.5">
        <IconButton label="New tab (Ctrl+T)" onClick={() => void api.browser.newTab().catch((error) => useApp.getState().toast('error', errorMessage(error)))} data-testid="browser-new-tab">
          <Plus className="size-3.5" />
        </IconButton>
        {state ? (
          <span className="hidden rounded-control bg-hover px-1.5 py-px text-meta text-subtle @[30rem]:inline" title={state.connection.state === 'ready' ? state.connection.browser : undefined} data-testid="browser-profile">
            {PROFILE_LABEL[state.profile]}
          </span>
        ) : null}
        <Popover
          align="end"
          trigger={(props) => (
            <IconButton label="Browser menu" {...props}>
              <MoreHorizontal className="size-3.5" />
            </IconButton>
          )}
        >
          {(close) => (
            <div className="w-64 p-1.5">
              {state?.mirrored ? (
                <Popover
                  align="end"
                  trigger={(props) => (
                    <MenuItem icon={<Plug className="size-3.5" />} onClick={props.onClick}>
                      Bring in a tab from your browser…
                    </MenuItem>
                  )}
                >
                  {(inner) => (
                    <AdoptMenu
                      close={() => {
                        inner()
                        close()
                      }}
                    />
                  )}
                </Popover>
              ) : (
                <MenuItem
                  icon={<Code2 className="size-3.5" />}
                  onClick={() => {
                    close()
                    void api.browser.devTools(state?.activeTab ?? null).catch((error) => useApp.getState().toast('error', errorMessage(error)))
                  }}
                >
                  Open Chromium DevTools
                </MenuItem>
              )}
              <MenuItem
                icon={dock === 'right' ? <PanelBottom className="size-3.5" /> : <PanelRight className="size-3.5" />}
                onClick={() => {
                  close()
                  browserPane.setDock(dock === 'right' ? 'bottom' : 'right')
                }}
              >
                {dock === 'right' ? 'Dock below' : 'Dock to the right'}
              </MenuItem>
              <MenuItem
                icon={<ExternalLink className="size-3.5" />}
                onClick={() => {
                  close()
                  const tab = activeTab(state)
                  if (tab && /^https?:/i.test(tab.url)) void api.app.openExternal(tab.url)
                }}
              >
                Open page in your default browser
              </MenuItem>
              <MenuItem
                icon={<Globe className="size-3.5" />}
                onClick={() => {
                  close()
                  useApp.getState().openSettings('browser')
                }}
              >
                Browser settings…
              </MenuItem>
            </div>
          )}
        </Popover>
        <IconButton label="Close browser (Ctrl+Shift+B)" onClick={() => browserPane.toggle(false)} data-testid="browser-close">
          <X className="size-3.5" />
        </IconButton>
      </div>
    </div>
  )
}

/* ───────────── Toolbar ───────────── */

function AddressBar({ tab }: { tab: BrowserTabInfo | null }) {
  const [draft, setDraft] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<Array<{ url: string; title: string }>>([])
  const [highlight, setHighlight] = useState(-1)
  const inputRef = useRef<HTMLInputElement>(null)
  const focusTick = useBrowser((store) => store.focusAddress)
  const listId = useId()
  const open = draft !== null && suggestions.length > 0
  const optionId = (index: number): string => `${listId}-${index}`

  useEffect(() => {
    if (focusTick === 0) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focusTick])

  useEffect(() => {
    if (draft === null) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void api.browser
        .suggestions(draft)
        .then((items) => !cancelled && setSuggestions(items.filter((item) => item.url !== draft)))
        .catch(() => undefined)
    }, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [draft])

  const go = (value: string): void => {
    setDraft(null)
    inputRef.current?.blur()
    void api.browser.navigate(tab?.id ?? null, value).catch((error) => useApp.getState().toast('error', errorMessage(error)))
  }

  const secure = tab?.url.startsWith('https://')
  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        value={draft ?? (tab && tab.url !== 'about:blank' ? tab.url : '')}
        placeholder="Search or enter an address (localhost:3000, https://…)"
        spellCheck={false}
        role="combobox"
        aria-label="Address"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && highlight >= 0 ? optionId(highlight) : undefined}
        data-testid="browser-address"
        onFocus={(event) => {
          setDraft(event.currentTarget.value)
          event.currentTarget.select()
        }}
        onBlur={() => window.setTimeout(() => setDraft(null), 120)}
        onChange={(event) => {
          setDraft(event.target.value)
          setHighlight(-1)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            const picked = suggestions[highlight]
            go(picked ? picked.url : (draft ?? ''))
          } else if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
          } else if (event.key === 'ArrowDown' && suggestions.length > 0) {
            event.preventDefault()
            setHighlight((value) => Math.min(suggestions.length - 1, value + 1))
          } else if (event.key === 'ArrowUp' && suggestions.length > 0) {
            event.preventDefault()
            setHighlight((value) => Math.max(-1, value - 1))
          }
        }}
        className={cn(
          'selectable h-7 w-full min-w-0 rounded-control border border-line bg-control px-2.5 font-mono text-secondary text-fg placeholder:font-sans placeholder:text-subtle focus:border-focus',
          secure && draft === null && 'text-muted'
        )}
      />
      {open ? (
        <div id={listId} data-overlay="" className="absolute inset-x-0 top-8 z-40 animate-pop-in overflow-hidden rounded-menu border border-line bg-menu p-1 text-ui shadow-pop" role="listbox" aria-label="Suggestions">
          {suggestions.map((item, index) => (
            <button
              key={item.url}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={index === highlight}
              tabIndex={-1}
              onMouseDown={(event) => {
                event.preventDefault()
                go(item.url)
              }}
              className={cn('flex w-full min-w-0 flex-col rounded-control px-2 py-1 text-left hover:bg-hover', index === highlight && 'bg-hover')}
            >
              <span className="truncate text-secondary text-fg">{item.title || item.url}</span>
              <span className="truncate font-mono text-meta text-subtle">{item.url}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

const VIEWPORT_ICON: Record<Viewport['preset'], typeof Monitor> = { fill: SquareDashedMousePointer, desktop: Monitor, laptop: Monitor, tablet: Tablet, mobile: Smartphone, custom: SquareDashedMousePointer }

function ViewportMenu() {
  const viewport = useApp((app) => app.settings.browserViewport)
  const updateSettings = useApp((app) => app.updateSettings)
  const [width, setWidth] = useState(String(viewport.width))
  const [height, setHeight] = useState(String(viewport.height))
  const [error, setError] = useState<string | null>(null)
  const Icon = VIEWPORT_ICON[viewport.preset]
  const choose = (next: Viewport): void => void updateSettings({ browserViewport: next })
  return (
    <Popover
      align="end"
      trigger={(props) => (
        <IconButton label={`Viewport: ${viewport.preset === 'fill' ? 'fit the pane' : viewport.preset === 'custom' ? `${viewport.width}×${viewport.height}` : VIEWPORT_PRESETS[viewport.preset].label}`} active={viewport.preset !== 'fill'} {...props} data-testid="browser-viewport">
          <Icon className="size-3.5" />
        </IconButton>
      )}
    >
      {(close) => (
        <div className="w-60 p-1.5">
          <MenuItem icon={<SquareDashedMousePointer className="size-3.5" />} onClick={() => (close(), choose({ ...viewport, preset: 'fill' }))} trailing={viewport.preset === 'fill' ? <span className="text-accent">✓</span> : null}>
            Fit the pane
          </MenuItem>
          {(Object.keys(VIEWPORT_PRESETS) as Array<keyof typeof VIEWPORT_PRESETS>).map((key) => {
            const PresetIcon = VIEWPORT_ICON[key]
            return (
              <MenuItem key={key} icon={<PresetIcon className="size-3.5" />} onClick={() => (close(), choose({ preset: key, width: VIEWPORT_PRESETS[key].width, height: VIEWPORT_PRESETS[key].height }))} trailing={viewport.preset === key ? <span className="text-accent">✓</span> : null}>
                {VIEWPORT_PRESETS[key].label}
              </MenuItem>
            )
          })}
          <form
            className="flex items-center gap-1.5 border-t border-line px-2.5 pt-2 pb-1"
            onSubmit={(event) => {
              event.preventDefault()
              const w = Math.round(Number(width))
              const h = Math.round(Number(height))
              if (w >= 200 && w <= 4000 && h >= 200 && h <= 4000) {
                setError(null)
                close()
                choose({ preset: 'custom', width: w, height: h })
                return
              }
              setError('Enter a width and height between 200 and 4000.')
              document.getElementById(w >= 200 && w <= 4000 ? 'viewport-height' : 'viewport-width')?.focus()
            }}
          >
            <input
              id="viewport-width"
              aria-label="Width"
              aria-invalid={error !== null}
              aria-describedby={error ? 'viewport-error' : undefined}
              value={width}
              onChange={(event) => {
                setWidth(event.target.value)
                setError(null)
              }}
              className="h-6 w-14 rounded-control border border-line bg-control px-1.5 text-secondary"
              inputMode="numeric"
            />
            <span className="text-subtle">×</span>
            <input
              id="viewport-height"
              aria-label="Height"
              aria-invalid={error !== null}
              aria-describedby={error ? 'viewport-error' : undefined}
              value={height}
              onChange={(event) => {
                setHeight(event.target.value)
                setError(null)
              }}
              className="h-6 w-14 rounded-control border border-line bg-control px-1.5 text-secondary"
              inputMode="numeric"
            />
            <Button size="sm" type="submit" className="h-6 px-2">
              Set
            </Button>
          </form>
          {error ? (
            <p id="viewport-error" role="alert" className="px-2.5 pb-1.5 text-secondary leading-snug text-danger">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </Popover>
  )
}

function Toolbar() {
  const state = useBrowser((store) => store.state)
  const annotate = useBrowser((store) => store.annotate)
  const inspectorOpen = useApp((app) => app.settings.layout.browser.inspectorOpen)
  const tab = activeTab(state)
  const id = tab?.id ?? null
  const picking = state?.picking ?? false
  const disabled = !tab
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-bg px-1.5">
      <IconButton label="Back (Alt+←)" disabled={!tab?.canGoBack} onClick={() => void api.browser.historyStep(id, -1)} data-testid="browser-back">
        <ArrowLeft className="size-3.5" />
      </IconButton>
      <IconButton label="Forward (Alt+→)" disabled={!tab?.canGoForward} onClick={() => void api.browser.historyStep(id, 1)}>
        <ArrowRight className="size-3.5" />
      </IconButton>
      {tab?.loading ? (
        <IconButton label="Stop" onClick={() => void api.browser.stop(id)}>
          <X className="size-3.5" />
        </IconButton>
      ) : (
        <IconButton label="Reload (Ctrl+R; Shift for a hard reload)" disabled={disabled} onClick={(event) => void api.browser.reload(id, event.shiftKey)} data-testid="browser-reload">
          <RotateCw className="size-3.5" />
        </IconButton>
      )}
      <AddressBar tab={tab} />
      <ViewportMenu />
      <IconButton label={picking ? 'Stop selecting elements' : 'Select elements (Design Mode)'} active={picking} pressed={picking} disabled={disabled} data-testid="browser-pick" onClick={() => {
        void api.browser.pick(!picking).catch((error) => useApp.getState().toast('error', errorMessage(error)))
        if (!picking) browserPane.toggleInspector(true, 'design')
      }}>
        <Crosshair className="size-3.5" />
      </IconButton>
      <IconButton label="Annotate a screenshot" aria-haspopup="dialog" disabled={disabled} onClick={() => void annotate()} data-testid="browser-annotate">
        <Camera className="size-3.5" />
      </IconButton>
      <IconButton label={inspectorOpen ? 'Hide inspector' : 'Console, network and elements'} active={inspectorOpen} pressed={inspectorOpen} className="relative" onClick={() => browserPane.toggleInspector()} data-testid="browser-inspector-toggle">
        <TerminalSquare className="size-3.5" />
        {tab && tab.errors > 0 && !inspectorOpen ? <span className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-danger" /> : null}
      </IconButton>
    </div>
  )
}

/* ───────────── The page ───────────── */

/** Something floats over the page area (a dialog, a menu, a drag), so the native view must step aside. */
function useObscured(area: React.RefObject<HTMLElement | null>): boolean {
  const [obscured, setObscured] = useState(false)
  useEffect(() => {
    const check = (): void => {
      const box = area.current?.getBoundingClientRect()
      if (document.body.dataset.resizing === 'true' || document.querySelector('[data-dragging-tile]')) return setObscured(true)
      if (!box) return setObscured(false)
      const overlaps = [...document.querySelectorAll<HTMLElement>('[data-overlay]')].some((element) => {
        const rect = element.getBoundingClientRect()
        return rect.right > box.left && rect.left < box.right && rect.bottom > box.top && rect.top < box.bottom
      })
      setObscured(overlaps)
    }
    check()
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-resizing', 'data-overlay', 'style'] })
    return () => observer.disconnect()
  }, [area])
  return obscured
}

const MODIFIER_BITS = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
const APP_CHORDS = new Set(['k', 'b', 'e', 'n', ',', '\\', '1', '2', '3', '4', 'j'])

/** A page of the user's own browser, shown as frames; the user's input is sent back to it. */
function Mirror() {
  const frame = useBrowser((store) => store.frame)
  const state = useBrowser((store) => store.state)
  const imageRef = useRef<HTMLImageElement>(null)
  const lastMove = useRef(0)
  const current = frame && frame.tabId === state?.activeTab ? frame : null

  const send = (event: BrowserInput): void => void api.browser.input(event).catch(() => undefined)
  const toPage = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const image = imageRef.current
    if (!image || !current) return null
    const rect = image.getBoundingClientRect()
    return { x: ((clientX - rect.left) / rect.width) * current.width, y: ((clientY - rect.top) / rect.height) * current.height }
  }
  const pointer = (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved') => (event: ReactPointerEvent) => {
    if (type === 'mouseMoved') {
      const now = performance.now()
      if (now - lastMove.current < 16) return
      lastMove.current = now
    }
    if (type === 'mousePressed') (event.currentTarget as HTMLElement).focus()
    const at = toPage(event.clientX, event.clientY)
    if (!at) return
    const button = type === 'mouseMoved' ? (event.buttons & 1 ? 'left' : 'none') : event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
    send({ kind: 'mouse', type, x: at.x, y: at.y, button, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, Math.min(3, event.detail || 1)), modifiers: MODIFIER_BITS(event) })
  }
  const key = (type: 'keyDown' | 'keyUp') => (event: ReactKeyboardEvent) => {
    const mod = event.ctrlKey || event.metaKey
    if (mod && APP_CHORDS.has(event.key.toLowerCase())) return
    event.preventDefault()
    const printable = event.key.length === 1 && !mod
    send({ kind: 'key', type, key: event.key.slice(0, 32), code: event.code.slice(0, 32), ...(type === 'keyDown' && (printable || event.key === 'Enter') ? { text: event.key === 'Enter' ? '\r' : event.key } : {}), keyCode: Math.min(255, event.keyCode || 0), modifiers: MODIFIER_BITS(event) })
  }

  if (!current) {
    return (
      <div className="flex flex-1 items-center justify-center text-secondary text-subtle">
        <LoaderCircle className="mr-2 size-3.5 animate-spin" /> Waiting for the page…
      </div>
    )
  }
  return (
    <div
      tabIndex={0}
      className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-bg outline-none focus-visible:ring-1 focus-visible:ring-focus"
      onKeyDown={key('keyDown')}
      onKeyUp={key('keyUp')}
      onPaste={(event) => {
        const text = event.clipboardData.getData('text/plain')
        if (text) send({ kind: 'text', text: text.slice(0, 10_000) })
      }}
      onContextMenu={(event) => event.preventDefault()}
      data-testid="browser-mirror"
    >
      <img
        ref={imageRef}
        src={current.src}
        alt="The page in your browser"
        draggable={false}
        className="max-h-full max-w-full object-contain select-none"
        onPointerDown={pointer('mousePressed')}
        onPointerUp={pointer('mouseReleased')}
        onPointerMove={pointer('mouseMoved')}
        onWheel={(event) => {
          const at = toPage(event.clientX, event.clientY)
          if (at) send({ kind: 'wheel', x: at.x, y: at.y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: MODIFIER_BITS(event) })
        }}
      />
    </div>
  )
}

function Connection() {
  const state = useBrowser((store) => store.state)
  const openSettings = useApp((app) => app.openSettings)
  const [busy, setBusy] = useState(false)
  const connection = state?.connection
  const connect = (): void => {
    setBusy(true)
    void api.browser
      .connect()
      .then((next) => useBrowser.setState({ state: next }))
      .catch((error) => useApp.getState().toast('error', errorMessage(error)))
      .finally(() => setBusy(false))
  }
  if (!state || !connection) return null
  if (connection.state === 'connecting' || busy) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <LoaderCircle className="size-5 animate-spin text-subtle" />
        <p className="text-ui text-muted">{connection.state === 'connecting' ? connection.detail : 'Connecting…'}</p>
      </div>
    )
  }
  if (connection.state === 'failed') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-testid="browser-connection-failed">
        <Plug className="size-5 text-subtle" />
        <p className="text-ui font-normal">The browser is not connected</p>
        <p className="selectable max-w-md text-secondary leading-relaxed text-muted">{connection.error}</p>
        {connection.hint ? <p className="max-w-md text-secondary text-subtle">{connection.hint}</p> : null}
        <div className="mt-1 flex gap-2">
          <Button size="sm" variant="primary" onClick={connect}>
            Retry
          </Button>
          <Button size="sm" variant="ghost" onClick={() => openSettings('browser')}>
            Browser settings
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <Globe className="size-5 text-subtle" />
      <p className="text-ui font-normal">{connection.state === 'ready' ? 'No page open' : 'Browser'}</p>
      <p className="max-w-sm text-secondary leading-relaxed text-muted">
        Open your app (localhost:3000), an API or any site. The agent sees the console, the network and the page, and you can select elements to point it at.
      </p>
      <Button size="sm" variant="primary" className="mt-1" icon={<Plus className="size-3.5" />} data-testid="browser-start" onClick={() => void api.browser.newTab().catch((error) => useApp.getState().toast('error', errorMessage(error)))}>
        New tab
      </Button>
      <p className="text-meta text-subtle">{PROFILE_LABEL[state.profile]} · change it in Browser settings</p>
    </div>
  )
}

function PageArea() {
  const state = useBrowser((store) => store.state)
  const areaRef = useRef<HTMLDivElement>(null)
  const obscured = useObscured(areaRef)
  const tab = activeTab(state)
  const showsView = Boolean(tab) && state?.connection.state === 'ready' && !state.mirrored
  const visible = showsView && !obscured

  const report = useCallback(() => {
    const element = areaRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    void api.browser.setBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }, visible || Boolean(state?.mirrored && tab)).catch(() => undefined)
  }, [visible, state?.mirrored, tab])

  useLayoutEffect(() => {
    report()
    const element = areaRef.current
    if (!element) return
    const observer = new ResizeObserver(report)
    observer.observe(element)
    window.addEventListener('resize', report)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', report)
    }
  }, [report])

  // Leaving takes the page off the screen.
  useEffect(() => () => void api.browser.setBounds(null, false).catch(() => undefined), [])

  return (
    <div ref={areaRef} className="relative flex min-h-0 flex-1 flex-col bg-bg" data-testid="browser-page-area">
      {!tab || state?.connection.state !== 'ready' ? <Connection /> : state.mirrored ? <Mirror /> : null}
      {showsView && obscured ? (
        <div className="absolute inset-0 flex items-center justify-center bg-bg/80 text-secondary text-subtle">
          <span className="truncate px-4">{tab?.title || tab?.url}</span>
        </div>
      ) : null}
    </div>
  )
}

/* ───────────── The pane ───────────── */

const clampInspector = (value: number): number => Math.min(Math.max(120, value), Math.max(160, window.innerHeight - 260))

/** The page is waiting for the person: a sign-in or a bot check the agent must not do. */
function PauseBanner() {
  const state = useBrowser((store) => store.state)
  const tab = activeTab(state)
  const paused = tab?.paused
  if (!paused) return null
  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-line bg-[--warning-soft] px-3 py-1.5 text-secondary"
      data-testid="browser-paused"
      role="status"
    >
      <Hand className="size-3.5 shrink-0 text-warning" aria-hidden />
      <span className="text-subtle">
        {paused === 'login'
          ? 'Waiting for you: finish signing in to this site in your browser, then tell Roar to continue.'
          : 'Waiting for you: complete the check in your browser, then tell Roar to continue.'}
      </span>
    </div>
  )
}

export function BrowserPane() {
  const start = useBrowser((store) => store.start)
  const annotating = useBrowser((store) => store.annotating)
  const inspectorOpen = useApp((app) => app.settings.layout.browser.inspectorOpen)
  const inspectorHeight = useApp((app) => app.settings.layout.browser.inspectorHeight)
  const inspector = useDragSize(inspectorHeight, clampInspector, browserPane.setInspectorHeight)

  useEffect(() => start(), [start])

  return (
    <section className="@container flex h-full min-h-0 min-w-0 flex-col bg-bg" aria-label="Browser" data-testid="browser-pane">
      <TabStrip />
      <Toolbar />
      <PauseBanner />
      <PageArea />
      {inspectorOpen ? (
        <>
          <Resizer
            orientation="horizontal"
            label="Resize inspector"
            value={inspector.value}
            min={120}
            max={1200}
            className="border-t border-line"
            onDrag={(delta) => inspector.drag(delta, -1)}
            onCommit={inspector.commit}
            onStep={(direction) => inspector.step(inspector.value - direction * 24)}
            onReset={() => inspector.step(240)}
          />
          <div className="flex min-h-0 shrink-0 animate-dock-up flex-col" style={{ height: inspector.value }}>
            <Inspector />
          </div>
        </>
      ) : null}
      {annotating ? <Annotator /> : null}
    </section>
  )
}
