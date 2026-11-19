import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { attachmentSchema, idSchema, type Attachment } from '@shared/schemas'
import { newId, readJson, writeFileAtomic, writeJsonAtomic } from './atomic'

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}
const IMAGE_MIMES = new Set(Object.values(IMAGE_TYPES))

const LIMITS = { image: 20 * 1024 * 1024, pdf: 30 * 1024 * 1024, text: 2 * 1024 * 1024 }

/** An error whose message is safe and useful to show to the user verbatim. */
export class AttachmentError extends Error {}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

function isPdf(data: Uint8Array): boolean {
  return data.length > 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46
}

function isUtf8Text(data: Uint8Array): boolean {
  if (data.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
    return true
  } catch {
    return false
  }
}

/**
 * Attachment bytes live outside conversation files so chats stay small and
 * fast to load. Each attachment is `<id>` (bytes) plus `<id>.json` (metadata).
 */
export class AttachmentStore {
  constructor(private readonly dir: string) {}

  private classify(name: string, mimeType: string, data: Uint8Array): Pick<Attachment, 'kind' | 'mimeType'> {
    const extension = extname(name).toLowerCase()
    const imageMime = IMAGE_TYPES[extension] ?? (IMAGE_MIMES.has(mimeType) ? mimeType : undefined)
    if (imageMime) {
      if (data.length > LIMITS.image) throw new AttachmentError(`"${name}" is larger than ${megabytes(LIMITS.image)}.`)
      return { kind: 'image', mimeType: imageMime }
    }
    if (extension === '.pdf' || mimeType === 'application/pdf' || isPdf(data)) {
      if (!isPdf(data)) throw new AttachmentError(`"${name}" is not a valid PDF.`)
      if (data.length > LIMITS.pdf) throw new AttachmentError(`"${name}" is larger than ${megabytes(LIMITS.pdf)}.`)
      return { kind: 'pdf', mimeType: 'application/pdf' }
    }
    if (data.length > LIMITS.text) {
      throw new AttachmentError(`"${name}" is larger than ${megabytes(LIMITS.text)}, the limit for text files.`)
    }
    if (!isUtf8Text(data)) {
      throw new AttachmentError(`"${name}" is not a supported file type. Attach images, PDFs, or text files.`)
    }
    return { kind: 'text', mimeType: mimeType.startsWith('text/') ? mimeType : 'text/plain' }
  }

  async importData(name: string, mimeType: string, data: Uint8Array): Promise<Attachment> {
    const safeName = basename(name).slice(0, 512) || 'file'
    if (data.length === 0) throw new AttachmentError(`"${safeName}" is empty.`)
    const kind = this.classify(safeName, mimeType, data)
    const attachment: Attachment = { id: newId(), name: safeName, size: data.length, ...kind }
    await mkdir(this.dir, { recursive: true })
    await writeFileAtomic(join(this.dir, attachment.id), data)
    await writeJsonAtomic(join(this.dir, `${attachment.id}.json`), attachment)
    return attachment
  }

  async importFile(path: string): Promise<Attachment> {
    const info = await stat(path)
    if (!info.isFile()) throw new AttachmentError(`"${basename(path)}" is not a file.`)
    if (info.size > LIMITS.pdf) throw new AttachmentError(`"${basename(path)}" is larger than ${megabytes(LIMITS.pdf)}.`)
    return this.importData(basename(path), '', await readFile(path))
  }

  async meta(id: string): Promise<Attachment> {
    const safeId = idSchema.parse(id)
    const parsed = attachmentSchema.safeParse(await readJson(join(this.dir, `${safeId}.json`)))
    if (!parsed.success) throw new AttachmentError('This attachment is no longer available.')
    return parsed.data
  }

  async read(id: string): Promise<Buffer> {
    const safeId = idSchema.parse(id)
    try {
      return await readFile(join(this.dir, safeId))
    } catch {
      throw new AttachmentError('This attachment is no longer available.')
    }
  }

  async dataUrl(id: string): Promise<string> {
    const meta = await this.meta(id)
    const data = await this.read(id)
    return `data:${meta.mimeType};base64,${data.toString('base64')}`
  }

  async remove(ids: Iterable<string>): Promise<void> {
    for (const id of ids) {
      const safe = idSchema.safeParse(id)
      if (!safe.success) continue
      await rm(join(this.dir, safe.data), { force: true }).catch(() => undefined)
      await rm(join(this.dir, `${safe.data}.json`), { force: true }).catch(() => undefined)
    }
  }
}
