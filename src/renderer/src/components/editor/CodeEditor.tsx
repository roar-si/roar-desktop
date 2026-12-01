import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { MessageSquarePlus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { registerPendingEditor } from '@/lib/pendingEditors'
import { logError } from '@/lib/utils'
import { useWorkspace, type EditorDoc } from '@/store/workspace'
import { Tooltip } from '../ui'

/** Syntax colours come from the app's theme tokens, so light and dark need no second theme. */
const highlight = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--hl-comment)', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.modifier, tags.definitionKeyword, tags.moduleKeyword, tags.bool, tags.null, tags.self], color: 'var(--hl-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.inserted], color: 'var(--hl-string)' },
  { tag: [tags.number, tags.integer, tags.float, tags.unit, tags.atom], color: 'var(--hl-number)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.function(tags.variableName)), tags.className, tags.typeName, tags.namespace, tags.heading], color: 'var(--hl-title)' },
  { tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName), tags.labelName, tags.macroName, tags.annotation], color: 'var(--hl-attr)' },
  { tag: [tags.tagName, tags.deleted, tags.invalid, tags.escape], color: 'var(--hl-tag)' },
  { tag: tags.strong, fontWeight: '650' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, textDecoration: 'underline' }
])

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--fg)', fontSize: 'calc(var(--editor-size) * var(--font-scale, 1))' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
  '.cm-content': { caretColor: 'var(--fg)', paddingBlock: '6px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent) !important' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--fg-subtle)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { paddingInline: '12px 8px', minWidth: '40px' },
  '.cm-activeLine': { backgroundColor: 'var(--hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg)' },
  '.cm-foldGutter .cm-gutterElement': { color: 'var(--fg-subtle)', paddingInline: '2px' },
  '.cm-matchingBracket': { backgroundColor: 'var(--active)', outline: '1px solid var(--line-strong)' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)', outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--fg)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-panel.cm-search': { fontFamily: 'var(--font-sans)', fontSize: 'var(--text-secondary)', padding: '6px 8px' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': { fontSize: 'var(--text-secondary)', borderRadius: 'var(--radius-control)' },
  '.cm-textfield': { backgroundColor: 'var(--bg)', border: '1px solid var(--line-strong)', color: 'var(--fg)' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--hover)', border: '1px solid var(--line)', color: 'var(--fg)' },
  '.cm-tooltip': { backgroundColor: 'var(--menu)', border: '1px solid var(--line)', borderRadius: 'var(--radius-menu)', boxShadow: 'var(--shadow-pop)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--fg)' }
})

/** Editor state per open file: the undo history, selection and scroll survive switching tabs. */
const states = new Map<string, EditorState>()

/** Forgets the saved editor state of files no longer open. */
export function pruneEditorStates(open: Set<string>): void {
  for (const key of states.keys()) if (!open.has(key)) states.delete(key)
}

interface Selection {
  fromLine: number
  toLine: number
  text: string
  top: number
}

/** The selected lines (whole lines when the selection ends at a line start). */
function readSelection(view: EditorView): Selection | null {
  const range = view.state.selection.main
  if (range.empty) return null
  const from = view.state.doc.lineAt(range.from)
  let to = view.state.doc.lineAt(range.to)
  if (range.to === to.from && to.number > from.number) to = view.state.doc.line(to.number - 1)
  const coords = view.coordsAtPos(range.head)
  const box = view.dom.getBoundingClientRect()
  return { fromLine: from.number, toLine: to.number, text: view.state.sliceDoc(range.from, range.to), top: coords ? Math.max(4, coords.top - box.top - 34) : 4 }
}

/** What a mounted editor does when its view reports input; looked up through the view. */
interface ViewHandlers {
  changed(): void
  selected(view: EditorView): void
  save(): boolean
  quote(): boolean
  blurred(view: EditorView): void
}

/**
 * Saved editor states outlive the component that made them (a tab can be
 * shown again by another editor instance), so nothing in their extensions may
 * close over one instance. They reach the instance showing them through its view.
 */
const handlers = new WeakMap<EditorView, ViewHandlers>()
/** The grammar slot; one compartment, so any saved state can take a grammar later. */
const languageSlot = new Compartment()

const sharedExtensions: Extension[] = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(highlight),
  bracketMatching(),
  closeBrackets(),
  autocompletion({ activateOnTyping: false }),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    // Before the defaults, so these win over CodeMirror's own bindings for the keys.
    { key: 'Mod-s', preventDefault: true, run: (view) => handlers.get(view)?.save() ?? false },
    { key: 'Mod-l', run: (view) => handlers.get(view)?.quote() ?? false },
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    ...foldKeymap,
    ...completionKeymap,
    indentWithTab
  ]),
  theme,
  EditorView.updateListener.of((update) => {
    const handler = handlers.get(update.view)
    if (!handler) return
    if (update.docChanged) handler.changed()
    if (update.selectionSet || update.docChanged || update.geometryChanged) handler.selected(update.view)
  }),
  EditorView.domEventHandlers({
    blur: (_event, view) => {
      handlers.get(view)?.blurred(view)
    }
  })
]

function createState(target: EditorDoc): EditorState {
  return EditorState.create({
    doc: target.buffer,
    extensions: [sharedExtensions, languageSlot.of([]), EditorView.contentAttributes.of({ 'data-testid': 'file-editor', 'aria-label': `Editor: ${target.path}` })]
  })
}

function stateFor(target: EditorDoc): EditorState {
  const cached = states.get(target.key)
  if (cached && cached.doc.toString() === target.buffer) return cached
  return createState(target)
}

/** A text editor for one open file at a time; the parent swaps `doc` as tabs change. */
export function CodeEditor({ doc, autoFocus }: { doc: EditorDoc; autoFocus: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const keyRef = useRef(doc.key)
  /** The text this editor last reported to the store; anything else came from outside. */
  const syncedRef = useRef(doc.buffer)
  const syncTimer = useRef<number | null>(null)
  const [selection, setSelection] = useState<Selection | null>(null)
  const reveal = useWorkspace((state) => (state.revealLine?.key === doc.key ? state.revealLine : null))

  const flush = (): void => {
    const view = viewRef.current
    if (syncTimer.current !== null) window.clearTimeout(syncTimer.current)
    syncTimer.current = null
    if (!view) return
    const text = view.state.doc.toString()
    syncedRef.current = text
    useWorkspace.getState().setBuffer(keyRef.current, text)
  }

  const quoteSelection = (): boolean => {
    const view = viewRef.current
    const picked = view ? readSelection(view) : null
    if (!picked) return false
    useWorkspace.getState().addSelectionToChat(keyRef.current, picked.fromLine, picked.toLine, picked.text)
    return true
  }

  const loadLanguage = (view: EditorView, target: EditorDoc): void => {
    const description = LanguageDescription.matchFilename(languages, target.name)
    if (!description) return
    description
      .load()
      .then((support) => {
        // The tab may have changed while the grammar loaded.
        if (viewRef.current === view && keyRef.current === target.key) view.dispatch({ effects: languageSlot.reconfigure(support) })
      })
      .catch((error: unknown) => logError('editor.language', error))
  }

  // One view for the component's life; documents are swapped into it.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const view = new EditorView({ state: stateFor(doc), parent: host })
    handlers.set(view, {
      changed: () => {
        if (syncTimer.current !== null) window.clearTimeout(syncTimer.current)
        syncTimer.current = window.setTimeout(flush, 120)
      },
      selected: (target) => setSelection(target.hasFocus ? readSelection(target) : null),
      save: () => {
        flush()
        void useWorkspace.getState().save(keyRef.current)
        return true
      },
      quote: quoteSelection,
      blurred: (target) => {
        flush()
        // Leaving the editor for the floating button must not hide it first.
        window.setTimeout(() => !target.hasFocus && setSelection(null), 150)
      }
    })
    const unregister = registerPendingEditor(flush)
    viewRef.current = view
    keyRef.current = doc.key
    syncedRef.current = doc.buffer
    loadLanguage(view, doc)
    if (autoFocus) view.focus()
    return () => {
      unregister()
      flush()
      states.set(keyRef.current, view.state)
      handlers.delete(view)
      view.destroy()
      viewRef.current = null
    }
    // The view is created once; doc changes are handled below.
  }, [])

  // Switching tabs: keep the old file's state, show the new one's.
  useEffect(() => {
    const view = viewRef.current
    if (!view || keyRef.current === doc.key) return
    flush()
    states.set(keyRef.current, view.state)
    keyRef.current = doc.key
    syncedRef.current = doc.buffer
    view.setState(stateFor(doc))
    loadLanguage(view, doc)
    setSelection(null)
    if (autoFocus) view.focus()
  }, [doc.key])

  // A change that did not come from typing here (revert, an applied edit): show it, as one undoable step.
  useEffect(() => {
    const view = viewRef.current
    // Only this editor's own flush updates `syncedRef`, so a store buffer that
    // differs from it came from elsewhere, even while typing is still debounced.
    if (!view || keyRef.current !== doc.key || doc.buffer === syncedRef.current) return
    // The outside change wins (a revert discards typing; an applied edit replaces
    // the file); the pending report of the typing it replaces is dropped.
    if (syncTimer.current !== null) window.clearTimeout(syncTimer.current)
    syncTimer.current = null
    syncedRef.current = doc.buffer
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc.buffer } })
  }, [doc.buffer, doc.key])

  // Jump to a line asked for by search, a review or the agent: select it and centre it.
  useEffect(() => {
    const view = viewRef.current
    if (!view || !reveal) return
    const number = Math.min(Math.max(reveal.line, 1), view.state.doc.lines)
    const line = view.state.doc.line(number)
    view.dispatch({ selection: EditorSelection.range(line.from, line.to), effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    view.focus()
    useWorkspace.setState({ revealLine: null })
  }, [reveal, doc.key])

  return (
    <div className="relative min-h-0 flex-1" dir="ltr">
      <div ref={hostRef} className="absolute inset-0" data-testid="code-editor" data-doc={doc.key} />
      {selection ? (
        <Tooltip label="Quote the selected lines in the agent's message (Ctrl+L)">
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => quoteSelection()}
            className="absolute right-4 z-10 flex h-7 animate-fade-in items-center gap-1.5 rounded-control border border-line bg-elevated px-2.5 text-secondary text-fg shadow-pop transition-colors duration-150 ease-ui hover:border-line-strong"
            style={{ top: selection.top }}
            data-testid="ask-agent-selection"
          >
            <MessageSquarePlus className="size-3.5 text-icon" />
            Add {selection.fromLine === selection.toLine ? `line ${selection.fromLine}` : `lines ${selection.fromLine}–${selection.toLine}`} to agent
            <kbd className="ml-1 font-sans text-meta text-subtle">Ctrl L</kbd>
          </button>
        </Tooltip>
      ) : null}
    </div>
  )
}
