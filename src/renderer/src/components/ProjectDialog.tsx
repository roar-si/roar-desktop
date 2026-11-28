import { FolderOpen, FolderPlus, Trash, X } from 'lucide-react'
import { useState } from 'react'
import type { Accent, Project } from '@shared/schemas'
import { api, cn, errorMessage, logError, uid } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useWorkspace } from '@/store/workspace'
import { Button, Field, IconButton, Modal, TextArea, TextInput, Tooltip } from './ui'

const ACCENTS: Array<{ id: Accent; color: string }> = [
  { id: 'amber', color: 'var(--project-amber)' },
  { id: 'coral', color: 'var(--project-coral)' },
  { id: 'violet', color: 'var(--project-violet)' },
  { id: 'blue', color: 'var(--project-blue)' },
  { id: 'green', color: 'var(--project-green)' }
]

export function ProjectDialog({ project, onClose }: { project: Project | null; onClose: () => void }) {
  const saveProject = useApp((state) => state.saveProject)
  const removeProject = useApp((state) => state.removeProject)
  const setActiveProject = useApp((state) => state.setActiveProject)
  const openProjectFolder = useWorkspace((state) => state.openProject)
  const ask = useApp((state) => state.ask)
  const toast = useApp((state) => state.toast)

  const [name, setName] = useState(project?.name ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  const [color, setColor] = useState<Accent>(project?.color ?? 'amber')
  const [instructions, setInstructions] = useState(project?.instructions ?? '')
  const [rootPath, setRootPath] = useState<string | null>(project?.rootPath ?? null)
  const [saving, setSaving] = useState(false)

  const chooseFolder = async (): Promise<void> => {
    try {
      const root = await api.workspace.pickRoot()
      if (root) setRootPath(root.path)
    } catch (error) {
      logError('project.pickFolder', error)
      toast('error', errorMessage(error))
    }
  }

  const save = async (): Promise<void> => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      setNameError('Enter a project name so you can find it later.')
      document.getElementById('project-name')?.focus()
      return
    }
    setNameError(null)
    setSaving(true)
    const now = Date.now()
    const next: Project = {
      id: project?.id ?? uid(),
      name: trimmed,
      color,
      instructions,
      rootPath,
      createdAt: project?.createdAt ?? now,
      updatedAt: now
    }
    try {
      const saved = await saveProject(next)
      setActiveProject(saved.id)
      // Open its folder in the Explorer so it is ready to browse right away.
      if (saved.rootPath) void openProjectFolder(saved)
      toast('success', `Project "${saved.name}" saved.`)
      onClose()
    } catch (error) {
      logError('project.save', error)
      toast('error', errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal onClose={onClose} className="w-full max-w-lg" labelledBy="project-title">
      <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <h2 id="project-title" className="text-title font-semibold">
          {project ? 'Edit project' : 'New project'}
        </h2>
        <IconButton label="Close" onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="space-y-4 p-5">
        <Field label="Name">
          <TextInput
            id="project-name"
            value={name}
            aria-invalid={nameError !== null}
            aria-describedby={nameError ? 'project-name-error' : undefined}
            onChange={(event) => {
              setName(event.target.value)
              if (nameError) setNameError(null)
            }}
            placeholder="e.g. Payments service"
            data-autofocus
          />
        </Field>
        {nameError ? (
          <p id="project-name-error" role="alert" className="-mt-2 text-secondary leading-relaxed text-danger">
            {nameError}
          </p>
        ) : null}

        <div>
          <span className="mb-1.5 block text-secondary font-normal text-muted">Colour</span>
          <div className="flex gap-2">
            {ACCENTS.map((accent) => (
              <button
                key={accent.id}
                type="button"
                aria-label={accent.id}
                aria-pressed={color === accent.id}
                onClick={() => setColor(accent.id)}
                className={cn('size-6 rounded-full transition-shadow duration-150 ease-ui', color === accent.id && 'ring-2 ring-fg ring-offset-2 ring-offset-elevated')}
                style={{ background: accent.color }}
              />
            ))}
          </div>
        </div>

        <div>
          <span className="mb-1.5 block text-secondary font-normal text-muted">Workspace folder</span>
          {rootPath ? (
            <div className="flex items-center gap-2 rounded-control border border-line bg-control px-3 py-2">
              <FolderOpen className="size-4 shrink-0 text-icon" />
              <Tooltip label={rootPath}>
                <span className="min-w-0 flex-1 truncate font-mono text-secondary" dir="ltr">
                  {rootPath}
                </span>
              </Tooltip>
              <button type="button" onClick={() => setRootPath(null)} className="text-secondary text-muted hover:text-fg">
                Remove
              </button>
            </div>
          ) : (
            <Button variant="secondary" icon={<FolderPlus className="size-3.5" />} onClick={() => void chooseFolder()}>
              Connect a folder
            </Button>
          )}
          <p className="mt-1.5 text-secondary leading-relaxed text-subtle">
            Optional. Lets you browse, edit, and analyze this project's files from the chat. Editing a file always asks before writing to disk.
          </p>
        </div>

        <Field label="Project instructions" hint="Used as the system prompt for new sessions in this project. For instructions agents should follow in its folder, add an AGENTS.md or a rule (Editor → Explorer → Instructions).">
          <TextArea
            rows={4}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            placeholder="e.g. This is a TypeScript monorepo. Prefer functional components and keep changes small."
          />
        </Field>
      </div>
      <div className="flex items-center gap-2 border-t border-line px-5 py-3.5">
        {project ? (
          <Button
            variant="ghost"
            className="text-danger hover:bg-danger-soft hover:text-danger"
            icon={<Trash className="size-3.5" />}
            onClick={() =>
              ask({
                title: `Delete "${project.name}"?`,
                message: 'The project is removed. Its chats are kept and moved out of the project.',
                confirmLabel: 'Delete project',
                danger: true,
                onConfirm: async () => {
                  await removeProject(project.id)
                  onClose()
                }
              })
            }
          >
            Delete
          </Button>
        ) : null}
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" loading={saving} onClick={() => void save()}>
          {project ? 'Save' : 'Create project'}
        </Button>
      </div>
    </Modal>
  )
}
