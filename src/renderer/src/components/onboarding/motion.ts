/** Whether the person has asked the system for reduced motion. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Accelerates out of view: exits leave faster than entrances arrive. */
const EXIT_EASING = 'cubic-bezier(0.4, 0, 1, 1)'

/**
 * Plays an exit on `element` and resolves once it has finished, or at once with reduced motion.
 * The end state is held, so the element never flashes back before it is replaced.
 */
export async function playExit(element: Element | null, keyframes: Keyframe[], duration: number): Promise<void> {
  if (!element || prefersReducedMotion()) return
  const animation = element.animate(keyframes, { duration, easing: EXIT_EASING, fill: 'forwards' })
  // A cancelled animation (the element was removed) rejects; the exit is over either way.
  await animation.finished.catch(() => undefined)
}
