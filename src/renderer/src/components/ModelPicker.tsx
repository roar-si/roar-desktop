import { Check, ChevronDown, Eye, Plus, Search, Settings2 } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ModelRef } from '@shared/schemas'
import { cn, formatTokens } from '@/lib/utils'
import { findModel, listModelOptions, modelDisplayName, useApp, type ModelOption } from '@/store/app'
import { Popover, Tooltip } from './ui'

function sameRef(a: ModelRef | null, b: ModelRef): boolean {
  return a !== null && a.providerId === b.providerId && a.modelId === b.modelId
}

function ModelList({ value, onSelect, close }: { value: ModelRef | null; onSelect: (ref: ModelRef) => void; close: () => void }) {
  const providers = useApp((state) => state.providers)
  const openSettings = useApp((state) => state.openSettings)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const options = useMemo(() => listModelOptions(providers), [providers])
  const filtered = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return options
    return options.filter((option) => {
      const haystack = `${option.provider.name} ${option.model.id} ${option.model.name ?? ''}`.toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  }, [options, query])

  useEffect(() => setCursor(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const choose = (option: ModelOption | undefined): void => {
    if (!option) return
    onSelect(option.ref)
    close()
  }

  const rows: ReactNode[] = []
  let lastProvider = ''
  filtered.forEach((option, index) => {
    if (option.provider.id !== lastProvider) {
      lastProvider = option.provider.id
      rows.push(
        <div key={`group-${option.provider.id}`} role="presentation" className="section-label truncate px-2 pt-2 pb-1">
          {option.provider.name}
        </div>
      )
    }
    const selected = sameRef(value, option.ref)
    rows.push(
      <button
        key={`${option.provider.id}:${option.model.id}`}
        type="button"
        role="option"
        id={`${listId}-${index}`}
        aria-selected={index === cursor}
        tabIndex={-1}
        data-active={index === cursor}
        onMouseMove={() => setCursor(index)}
        onClick={() => choose(option)}
        className={cn(
          'flex h-[30px] w-full items-center gap-2 rounded-control px-2 text-left text-ui transition-colors duration-150 ease-ui',
          index === cursor ? 'bg-hover' : ''
        )}
      >
        <span className="min-w-0 flex-1 truncate">{modelDisplayName(option.model)}</span>
        {option.model.vision ? <Eye className="size-3.5 shrink-0 text-subtle" aria-label="Accepts images" /> : null}
        {option.model.contextWindow ? (
          <span className="shrink-0 font-mono text-meta text-subtle">{formatTokens(option.model.contextWindow)}</span>
        ) : null}
        {selected ? <Check className="size-3.5 shrink-0 text-accent" /> : null}
      </button>
    )
  })

  return (
    <div className="flex w-[230px] flex-col">
      <div className="flex h-[43px] items-center gap-2 border-b border-line px-3.5">
        <Search className="size-3.5 shrink-0 text-subtle" />
        <input
          autoFocus
          data-autofocus
          role="combobox"
          aria-label="Search models"
          aria-autocomplete="list"
          aria-expanded={filtered.length > 0}
          aria-controls={listId}
          aria-activedescendant={filtered[cursor] ? `${listId}-${cursor}` : undefined}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setCursor((current) => Math.min(current + 1, filtered.length - 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setCursor((current) => Math.max(current - 1, 0))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              choose(filtered[cursor])
            }
          }}
          placeholder="Search models…"
          spellCheck={false}
          className="h-full min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-subtle"
        />
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label="Models" className="max-h-80 overflow-y-auto p-1.5">
        {rows.length > 0 ? (
          rows
        ) : (
          <p role="presentation" className="px-3 py-6 text-center text-ui text-muted">
            {options.length === 0 ? 'No models yet. Connect a provider to get started.' : 'No models match your search.'}
          </p>
        )}
      </div>
      <div className="border-t border-line p-1.5">
        <button
          type="button"
          onClick={() => {
            close()
            openSettings('providers')
          }}
          className="flex h-[30px] w-full items-center gap-2 rounded-control px-2 text-left text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
        >
          {options.length === 0 ? <Plus className="size-3.5" /> : <Settings2 className="size-3.5" />}
          {options.length === 0 ? 'Add a provider' : 'Manage providers'}
        </button>
      </div>
    </div>
  )
}

/** A session's model switcher, in its composer toolbar. */
export function ModelPicker({ value, onChange }: { value: ModelRef | null; onChange: (ref: ModelRef) => void }) {
  const providers = useApp((state) => state.providers)
  const current = findModel(providers, value)
  return (
    <Popover
      side="top"
      trigger={(props) => {
        const button = (
          <button
            type="button"
            {...props}
            data-testid="model-picker"
            className="flex h-6 max-w-full min-w-0 items-center gap-1 rounded-control px-1.5 text-ui leading-[1.125rem] text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
          >
            {current ? (
              <>
                <span className="truncate font-normal text-fg">{modelDisplayName(current.model)}</span>
                <span className="hidden shrink-0 truncate text-muted @[34rem]:inline">· {current.provider.name}</span>
              </>
            ) : (
              <span className="font-normal text-fg">{value ? 'Model unavailable — choose another' : 'Select a model'}</span>
            )}
            <ChevronDown className="size-3 shrink-0 text-subtle" />
          </button>
        )
        return current ? (
          <Tooltip label={`${modelDisplayName(current.model)} · ${current.provider.name}`}>
            {button}
          </Tooltip>
        ) : (
          button
        )
      }}
    >
      {(close) => <ModelList value={value} onSelect={onChange} close={close} />}
    </Popover>
  )
}

/** Any trigger that opens the model list — used for "regenerate with another model". */
export function ModelMenu({
  value,
  onSelect,
  trigger
}: {
  value: ModelRef | null
  onSelect: (ref: ModelRef) => void
  trigger: (props: { onClick: () => void; 'aria-expanded': boolean }) => ReactNode
}) {
  return (
    <Popover trigger={trigger} side="top">
      {(close) => <ModelList value={value} onSelect={onSelect} close={close} />}
    </Popover>
  )
}
