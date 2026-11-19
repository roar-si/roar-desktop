import { FilePlus, FileText } from 'lucide-react'
import { useWorkspace } from '@/store/workspace'
import { Button, Modal } from '../ui'
import { DiffView } from './DiffView'

/**
 * Shows a model-proposed file edit as a diff and writes it to disk only after
 * the user approves. Nothing reaches the filesystem without this confirmation.
 */
export function EditApprovalModal() {
  const edit = useWorkspace((state) => state.pendingEdit)
  const applying = useWorkspace((state) => state.applyingEdit)
  const confirmEdit = useWorkspace((state) => state.confirmEdit)
  const cancelEdit = useWorkspace((state) => state.cancelEdit)
  if (!edit) return null

  return (
    <Modal onClose={cancelEdit} className="flex max-h-[86vh] w-[min(900px,94vw)] flex-col" labelledBy="edit-title">
      <div className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          {edit.isNew ? <FilePlus className="size-4" /> : <FileText className="size-4" />}
        </span>
        <div className="min-w-0">
          <h2 id="edit-title" className="truncate text-[14px] font-semibold">
            {edit.isNew ? 'Create file' : 'Apply changes'}
          </h2>
          <p className="truncate font-mono text-[11.5px] text-subtle">
            {edit.rootName} › {edit.path}
          </p>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <DiffView before={edit.original} after={edit.next} />
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3.5">
        <p className="text-[12px] text-subtle">This writes to your disk. Review the diff before applying.</p>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={cancelEdit}>
            Cancel
          </Button>
          <Button variant="primary" loading={applying} onClick={() => void confirmEdit()} data-autofocus>
            {edit.isNew ? 'Create file' : 'Apply to disk'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
