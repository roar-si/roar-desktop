import { MAX_TILES, type Layout } from '@shared/schemas'

/** The agents workbench arrangement: which session each tile shows. */
export type TileLayout = Layout['agents']
/** A tile's session; null is the not-yet-started draft (at most one tile holds it). */
export type TileSession = string | null

function withFocus(layout: TileLayout, tiles: TileSession[], focused: number): TileLayout {
  const clamped = Math.max(0, Math.min(focused, tiles.length - 1))
  return { ...layout, tiles, focused: clamped, maximized: tiles.length > 1 && layout.maximized }
}

/**
 * Shows a session in the workbench: focuses the tile already showing it, or
 * puts it in the focused tile. A session is never shown in two tiles, and the
 * draft lives in one tile at most.
 */
export function showSession(layout: TileLayout, session: TileSession): TileLayout {
  const existing = layout.tiles.indexOf(session)
  if (existing !== -1) return existing === layout.focused ? layout : { ...layout, focused: existing }
  const tiles = layout.tiles.slice()
  tiles[layout.focused] = session
  return withFocus(layout, tiles, layout.focused)
}

/**
 * Opens a session in a new tile beside `after` (the focused tile by default).
 * A session already shown is focused instead; with every tile in use, the
 * session replaces the focused one.
 */
export function splitWith(layout: TileLayout, session: TileSession, after = layout.focused): TileLayout {
  if (layout.tiles.includes(session)) return showSession(layout, session)
  if (layout.tiles.length >= MAX_TILES) return showSession(layout, session)
  const at = Math.max(0, Math.min(after, layout.tiles.length - 1)) + 1
  const tiles = [...layout.tiles.slice(0, at), session, ...layout.tiles.slice(at)]
  return withFocus({ ...layout, maximized: false }, tiles, at)
}

/** Closes a tile. The last tile is never removed; it returns to the draft. */
export function closeTile(layout: TileLayout, index: number): TileLayout {
  if (index < 0 || index >= layout.tiles.length) return layout
  if (layout.tiles.length === 1) return withFocus(layout, [null], 0)
  const tiles = layout.tiles.filter((_, at) => at !== index)
  const focused = layout.focused > index ? layout.focused - 1 : layout.focused === index ? Math.min(index, tiles.length - 1) : layout.focused
  return withFocus(layout, tiles, focused)
}

/** Exchanges two tiles; focus follows the tile that was focused. */
export function swapTiles(layout: TileLayout, from: number, to: number): TileLayout {
  if (from === to || from < 0 || to < 0 || from >= layout.tiles.length || to >= layout.tiles.length) return layout
  const tiles = layout.tiles.slice()
  ;[tiles[from], tiles[to]] = [tiles[to]!, tiles[from]!]
  const focused = layout.focused === from ? to : layout.focused === to ? from : layout.focused
  return withFocus(layout, tiles, focused)
}

/** The draft became a real session: its tile now shows that session. */
export function promoteDraft(layout: TileLayout, session: string): TileLayout {
  const draft = layout.tiles.indexOf(null)
  if (draft === -1 || layout.tiles.includes(session)) return layout
  const tiles = layout.tiles.slice()
  tiles[draft] = session
  return withFocus(layout, tiles, layout.focused)
}

/** A session was deleted: its tile closes, or returns to the draft when it was the last. */
export function forgetSession(layout: TileLayout, session: string): TileLayout {
  const index = layout.tiles.indexOf(session)
  if (index === -1) return layout
  if (layout.tiles.length > 1) return closeTile(layout, index)
  return withFocus(layout, [null], 0)
}

/**
 * A stored arrangement made valid for the sessions that exist now: deleted
 * sessions and repeats are dropped, a single draft is kept, and focus stays
 * on a real tile.
 */
export function restoreTiles(layout: TileLayout, exists: (session: string) => boolean): TileLayout {
  const tiles: TileSession[] = []
  for (const session of layout.tiles) {
    if (tiles.length >= MAX_TILES) break
    if (session === null ? tiles.includes(null) : !exists(session) || tiles.includes(session)) continue
    tiles.push(session)
  }
  if (tiles.length === 0) tiles.push(null)
  // Focus stays with the session that had it, wherever its tile now sits.
  const focusedSession = layout.tiles[layout.focused]
  const kept = focusedSession === undefined ? -1 : tiles.indexOf(focusedSession)
  return withFocus(layout, tiles, kept === -1 ? Math.min(layout.focused, tiles.length - 1) : kept)
}

/** Where each tile sits in the grid (CSS grid lines, 1-based), for 1 to 4 tiles. */
export interface TileArea {
  column: number
  row: number
  rowSpan: number
}

/**
 * Tile placement: one tile fills the area; two sit side by side; three put the
 * first on the left at full height and stack the others on the right; four
 * form a 2×2 grid. Reading order is left to right, then top to bottom.
 */
export function tileAreas(count: number): TileArea[] {
  switch (count) {
    case 1:
      return [{ column: 1, row: 1, rowSpan: 2 }]
    case 2:
      return [
        { column: 1, row: 1, rowSpan: 2 },
        { column: 2, row: 1, rowSpan: 2 }
      ]
    case 3:
      return [
        { column: 1, row: 1, rowSpan: 2 },
        { column: 2, row: 1, rowSpan: 1 },
        { column: 2, row: 2, rowSpan: 1 }
      ]
    default:
      return [
        { column: 1, row: 1, rowSpan: 1 },
        { column: 2, row: 1, rowSpan: 1 },
        { column: 1, row: 2, rowSpan: 1 },
        { column: 2, row: 2, rowSpan: 1 }
      ]
  }
}
