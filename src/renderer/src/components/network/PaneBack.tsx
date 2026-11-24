import { ArrowLeft } from 'lucide-react'
import { IconButton } from '../ui'

/** A back arrow and title for the panel's detail views. */
export function PaneBack({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-1.5">
      <IconButton label="Back" onClick={onBack}>
        <ArrowLeft className="size-4" />
      </IconButton>
      <span className="truncate text-secondary text-muted">{label}</span>
    </div>
  )
}
