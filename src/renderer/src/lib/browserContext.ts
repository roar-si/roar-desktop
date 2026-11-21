import type { ElementInfo, SourceLocation } from '@shared/browser'
import type { Attachment } from '@shared/schemas'
import { api, errorMessage, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { composerKey, useComposer } from '@/store/composer'
import { useWorkspace } from '@/store/workspace'

/**
 * Design Mode's hand-off to the agent: the elements the user picked, what
 * they look like, where they are defined, the CSS tried on the page, and an
 * optional annotated screenshot — written into the focused session's message
 * box for the user to finish and send.
 */

/** The workspace folder of the focused session (its project), or the folder open in the Explorer. */
export function sourceRoot(): { id: string; path: string } | null {
  const chat = useChat.getState()
  const projectId = chat.activeId ? chat.conversations[chat.activeId]?.projectId : chat.draft.projectId
  const project = useApp.getState().projects.find((item) => item.id === projectId)
  const { roots, activeRootId } = useWorkspace.getState()
  if (project?.rootPath) {
    const root = Object.values(roots).find((item) => item.path === project.rootPath)
    if (root) return { id: root.id, path: root.path }
  }
  const active = activeRootId ? roots[activeRootId] : undefined
  return active ? { id: active.id, path: active.path } : null
}

function relativeTo(root: string | undefined, file: string): string {
  if (!root) return file
  const normalized = file.replace(/\\/g, '/')
  const base = root.replace(/\\/g, '/').replace(/\/$/, '')
  return normalized.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? normalized.slice(base.length + 1) : file
}

export function describeSource(location: SourceLocation, root?: string): string {
  return `${relativeTo(root, location.file)}${location.line ? `:${location.line}` : ''}${location.via === 'workspace' ? ` (matched ${location.match ?? 'text'})` : ` (${location.via} component)`}`
}

const SHOWN_STYLES = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-size', 'font-weight', 'font-family', 'line-height', 'gap', 'border-radius']

/** One element as the agent reads it. */
export function describeElement(element: ElementInfo, index: number, sources: SourceLocation[] | undefined, root?: string): string {
  const head = `<${element.tag}${element.id ? `#${element.id}` : ''}${element.classes.length ? `.${element.classes.slice(0, 4).join('.')}` : ''}>`
  const lines = [`${index}. ${head}${element.text ? ` "${element.text.slice(0, 120)}"` : ''} — selector \`${element.selector}\``]
  const found = sources ?? element.source
  if (found && found.length > 0) lines.push(`   Source: ${found.slice(0, 3).map((location) => describeSource(location, root)).join('; ')}`)
  if (element.components.length > 0) lines.push(`   Components: ${element.components.slice(0, 6).join(' < ')}`)
  const styles = SHOWN_STYLES.map((key) => [key, element.styles[key]] as const).filter(([, value]) => value && value !== 'none' && value !== 'normal' && value !== 'auto' && value !== '0px')
  lines.push(`   Box ${element.box.width}×${element.box.height} at ${element.box.x},${element.box.y}${styles.length ? ` · ${styles.map(([key, value]) => `${key}: ${value}`).join('; ')}` : ''}`)
  const attributes = Object.entries(element.attributes).filter(([key]) => /^(data-test|aria-|role$|href$|type$|name$|for$|alt$|placeholder$)/.test(key))
  if (attributes.length > 0) lines.push(`   Attributes: ${attributes.slice(0, 6).map(([key, value]) => `${key}="${value.slice(0, 80)}"`).join(' ')}`)
  return lines.join('\n')
}

export interface Handoff {
  url: string
  elements: Array<{ element: ElementInfo; sources?: SourceLocation[] | null }>
  css?: string
  note?: string
  /** A PNG to attach (an annotated or plain screenshot). */
  image?: { data: ArrayBuffer; name: string }
}

/** The message text for a hand-off. */
export function handoffText(handoff: Handoff, root?: string): string {
  const parts: string[] = []
  if (handoff.note?.trim()) parts.push(handoff.note.trim())
  if (handoff.elements.length > 0) {
    parts.push(`Selected in the browser on ${handoff.url}:\n${handoff.elements.map((item, index) => describeElement(item.element, index + 1, item.sources ?? undefined, root)).join('\n')}`)
  } else if (!handoff.image) {
    parts.push(`On ${handoff.url}.`)
  }
  if (handoff.image) parts.push(`The attached screenshot ${handoff.image.name} shows ${handoff.url} with my markup.`)
  if (handoff.css?.trim()) parts.push(`CSS I tried on the live page (not in the source yet):\n\`\`\`css\n${handoff.css.trim()}\n\`\`\``)
  return parts.join('\n\n')
}

/** Puts a hand-off into the focused session's message box and shows it. */
export async function sendToAgent(handoff: Handoff): Promise<void> {
  const root = sourceRoot()
  const key = composerKey(useChat.getState().activeId)
  const composer = useComposer.getState()
  try {
    if (handoff.image) {
      const attachment: Attachment = await api.attachments.importData(handoff.image.name, 'image/png', handoff.image.data)
      composer.setAttachments(key, [...(useComposer.getState().attachments[key] ?? []), attachment])
    }
  } catch (error) {
    logError('browser.attach', error)
    useApp.getState().toast('error', `Could not attach the screenshot: ${errorMessage(error)}`)
  }
  composer.append(key, handoffText(handoff, root?.path))
  composer.focus(key)
  // The session must be visible for the message to be seen and sent.
  useApp.getState().updateLayout((layout) => (layout.workbench === 'editor' && !layout.editor.agentOpen ? { ...layout, editor: { ...layout.editor, agentOpen: true } } : layout))
}
