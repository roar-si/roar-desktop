import { FolderTree, MessagesSquare, Pencil, Plus } from 'lucide-react'
import type { Accent, Project } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useWorkspace } from '@/store/workspace'

const DOT: Record<Accent, string> = {
  amber: '#f2a33a',
  coral: '#ff7d5c',
  violet: '#a78bfa',
  blue: '#5ea6fb',
  green: '#4ad98a'
}

export function ProjectsSection() {
  const projects = useApp((state) => state.projects)
  const activeProjectId = useApp((state) => state.activeProjectId)
  const setActiveProject = useApp((state) => state.setActiveProject)
  const openProjectDialog = useApp((state) => state.openProjectDialog)
  const openProject = useWorkspace((state) => state.openProject)

  const select = (project: Project): void => {
    setActiveProject(project.id)
    if (project.rootPath) void openProject(project)
  }

  return (
    <section className="mb-2">
      <div className="flex items-center justify-between px-2.5 pt-1 pb-1">
        <h3 className="text-[11px] font-medium tracking-wide text-subtle uppercase">Projects</h3>
        <button
          type="button"
          aria-label="New project"
          title="New project"
          onClick={() => openProjectDialog(null)}
          className="flex size-5 items-center justify-center rounded text-subtle hover:bg-hover hover:text-fg"
          data-testid="new-project"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      <div className="flex flex-col gap-px">
        <button
          type="button"
          onClick={() => setActiveProject(null)}
          className={cn(
            'flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors',
            activeProjectId === null ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
          )}
        >
          <MessagesSquare className="size-4 shrink-0 text-subtle" />
          <span className="flex-1 text-left">All chats</span>
        </button>

        {projects.map((project) => (
          <div
            key={project.id}
            role="button"
            tabIndex={0}
            onClick={() => select(project)}
            onKeyDown={(event) => event.key === 'Enter' && select(project)}
            className={cn(
              'group/project flex h-8 cursor-pointer items-center gap-2.5 rounded-lg pr-1 pl-2.5 text-[13px] transition-colors',
              activeProjectId === project.id ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
            )}
            data-testid="project-row"
          >
            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: DOT[project.color] }} />
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            {project.rootPath ? <FolderTree className="size-3.5 shrink-0 text-subtle opacity-70" /> : null}
            <button
              type="button"
              aria-label={`Edit ${project.name}`}
              onClick={(event) => {
                event.stopPropagation()
                openProjectDialog(project)
              }}
              className="flex size-6 shrink-0 items-center justify-center rounded text-muted opacity-0 hover:bg-active hover:text-fg group-hover/project:opacity-100"
            >
              <Pencil className="size-3.5" />
            </button>
          </div>
        ))}
      </div>
    </section>
  )
}
