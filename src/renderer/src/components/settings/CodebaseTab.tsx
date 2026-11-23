import { FlaskConical, FolderX, Trash } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { StoredIndex } from '@shared/ipc'
import { api, errorMessage, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Button, Field, Segmented, TextArea, TextInput, Toggle } from '../ui'

function Row({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-line py-4 last:border-0">
      <div className="min-w-0">
        <p className="text-ui font-normal">{title}</p>
        {description ? <p className="mt-0.5 text-secondary leading-relaxed text-subtle">{description}</p> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** Settings → Codebase: indexing, semantic search, exclusions, stored indexes and where instructions come from. */
export function CodebaseTab() {
  const settings = useApp((state) => state.settings)
  const providers = useApp((state) => state.providers)
  const update = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)
  const ask = useApp((state) => state.ask)
  const [exclusions, setExclusions] = useState(settings.indexExclusions)
  const [model, setModel] = useState(settings.embeddingProvider?.model ?? '')
  const [stored, setStored] = useState<StoredIndex[] | null>(null)
  const [testing, setTesting] = useState(false)

  const compatible = providers.filter((provider) => provider.enabled && provider.protocol === 'openai')
  const chosenProvider = settings.embeddingProvider?.providerId ?? ''

  const refreshStored = (): void => {
    void api.codebase
      .stored()
      .then(setStored)
      .catch((error) => logError('codebase.stored', error))
  }
  useEffect(refreshStored, [])

  const saveProvider = (providerId: string, nextModel: string): void => {
    const trimmed = nextModel.trim()
    if (!providerId || !trimmed) return
    if (settings.embeddingProvider?.providerId === providerId && settings.embeddingProvider.model === trimmed) return
    void update({ embeddingProvider: { providerId, model: trimmed } })
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    try {
      const result = await api.codebase.testEmbeddings()
      toast(result.ok ? 'success' : 'error', `${result.message} (${result.latencyMs} ms)`)
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="p-6" data-testid="settings-codebase">
      <Row
        title="Index workspaces"
        description="Folders open in the Explorer, and the project folders agents work in, are indexed on this computer and kept up to date as files change, so the agent and the Explorer can search code by meaning, words, symbols and paths. Indexes are stored in the app data folder."
      >
        <Toggle label="Index workspaces" checked={settings.codebaseIndexing} onChange={(codebaseIndexing) => void update({ codebaseIndexing })} />
      </Row>
      <Row
        title="Semantic search"
        description={
          settings.embeddingSource === 'local'
            ? 'A small embedding model (granite-embedding-small-english-r2) runs on this computer. Code never leaves it.'
            : settings.embeddingSource === 'provider'
              ? 'Chunks of your code are sent to the provider below to be embedded (credential values are removed first). A local server such as Ollama or LM Studio keeps them on this computer.'
              : 'Search uses exact words, symbol names and file paths only.'
        }
      >
        <Segmented
          value={settings.embeddingSource}
          onChange={(embeddingSource) => void update({ embeddingSource })}
          options={[
            { value: 'local', label: 'On this computer' },
            { value: 'provider', label: 'Provider' },
            { value: 'off', label: 'Off' }
          ]}
        />
      </Row>
      {settings.embeddingSource === 'provider' ? (
        <div className="space-y-3 border-b border-line py-4">
          {compatible.length === 0 ? (
            <p className="text-secondary leading-relaxed text-muted">No enabled provider uses the OpenAI protocol, which embeddings need (OpenAI, Ollama, LM Studio, vLLM, Mistral, Together and most gateways). Add one in Providers & models.</p>
          ) : (
            <>
              <Field label="Provider">
                <select
                  value={chosenProvider}
                  onChange={(event) => saveProvider(event.target.value, model)}
                  className="h-9 w-full rounded-control border border-line bg-control px-2.5 text-ui"
                  data-testid="embedding-provider"
                >
                  <option value="">Choose a provider…</option>
                  {compatible.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Embedding model" hint="The model name the provider expects, such as text-embedding-3-small or nomic-embed-text. Saved when you leave the field; changing it embeds the workspace again.">
                <TextInput value={model} onChange={(event) => setModel(event.target.value)} onBlur={() => saveProvider(chosenProvider, model)} placeholder="text-embedding-3-small" spellCheck={false} />
              </Field>
            </>
          )}
        </div>
      ) : null}
      {settings.embeddingSource !== 'off' ? (
        <Row title="Check semantic search" description="Embeds a test query with the current choice.">
          <Button size="sm" icon={<FlaskConical className="size-3.5" />} loading={testing} onClick={() => void test()} data-testid="embedding-test">
            Test
          </Button>
        </Row>
      ) : null}
      <div className="border-b border-line py-4">
        <Field
          label="Exclusions"
          hint={
            <>
              .gitignore syntax, one pattern per line, for every workspace — in addition to each workspace&apos;s .gitignore and .roarignore. Dependency and build folders, credential files, binaries, lockfiles and generated files are always left out. Saved when you leave the field.
            </>
          }
        >
          <TextArea
            rows={4}
            value={exclusions}
            onChange={(event) => setExclusions(event.target.value)}
            onBlur={() => {
              if (exclusions !== settings.indexExclusions) void update({ indexExclusions: exclusions })
            }}
            placeholder={'fixtures/\n*.snap'}
            spellCheck={false}
            className="font-mono text-secondary"
            data-testid="index-exclusions"
          />
        </Field>
      </div>
      <div className="border-b border-line py-4">
        <p className="text-ui font-normal">Indexes on this computer</p>
        {stored === null ? null : stored.length === 0 ? (
          <p className="mt-1 text-secondary text-subtle">None yet.</p>
        ) : (
          <div className="mt-2 overflow-hidden rounded-card border border-line">
            {stored.map((entry) => (
              <div key={entry.root} className="flex items-center gap-2 border-b border-line px-3 py-2 last:border-0">
                {entry.exists ? null : <FolderX className="size-3.5 shrink-0 text-subtle" aria-label="The folder no longer exists" />}
                <span className="min-w-0 flex-1 truncate font-mono text-secondary" title={entry.root}>
                  {entry.root}
                </span>
                <span className="shrink-0 text-meta text-subtle">{entry.open ? 'open' : entry.exists ? 'not open' : 'folder gone'}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger hover:bg-danger-soft hover:text-danger"
                  icon={<Trash className="size-3" />}
                  onClick={() =>
                    ask({
                      title: 'Delete this index?',
                      message: `The index of ${entry.root} is deleted from this computer. The folder itself is not touched; opening it again indexes it again.`,
                      confirmLabel: 'Delete index',
                      danger: true,
                      onConfirm: async () => {
                        try {
                          await api.codebase.removeStored(entry.root)
                          refreshStored()
                        } catch (error) {
                          toast('error', errorMessage(error))
                        }
                      }
                    })
                  }
                >
                  Delete
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="pt-4 text-secondary leading-relaxed text-subtle">
        <p className="text-ui font-normal text-fg">Project instructions</p>
        <p className="mt-1">
          Agents follow the <span className="font-mono">AGENTS.md</span> files and <span className="font-mono">.roar/rules</span> of the workspace they work in, read from disk for every request. See which apply and why, and create or edit them, in the Editor's Explorer under Instructions.
        </p>
      </div>
    </div>
  )
}
