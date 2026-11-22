/**
 * Window-level limits shared by the sidebar and the panes that sit beside the
 * workbench. The window minimum is 760px; the workbench keeps a usable width
 * before the sidebar or a floating preview takes more.
 */
export const MIN_SIDEBAR = 220
export const MAX_SIDEBAR = 440
export const MIN_WORKBENCH = 480
/** Two minimum chat tiles: the width a docked side pane leaves the workbench. */
export const WORKBENCH_COMFORT = 640

/** The widest sidebar this window can show without starving the workbench. */
export function sidebarMax(viewport: number): number {
  // The resizer between them nets one layout pixel.
  return Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, viewport - MIN_WORKBENCH - 1))
}

/** The sidebar's visible width: a saved width comes back when the window has room. */
export function visibleSidebarWidth(viewport: number, saved: number): number {
  return Math.min(sidebarMax(viewport), Math.max(MIN_SIDEBAR, saved))
}
