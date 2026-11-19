import { randomBytes } from 'node:crypto'

export const PREVIEW_SCHEME = 'roar-preview'
const MAX_DOCUMENTS = 24

/**
 * Model-written HTML is rendered in a sandboxed iframe served from its own
 * scheme. A separate origin means the preview inherits neither the app's
 * Content-Security-Policy (which would block its scripts) nor any access to
 * the app page, its storage, or the preload bridge.
 */
const PREVIEW_CSP = [
  "default-src 'self' data: blob: https:",
  "script-src 'unsafe-inline' 'unsafe-eval' https: blob:",
  "style-src 'unsafe-inline' https:",
  "img-src data: blob: https:",
  "font-src data: https:",
  "connect-src https:",
  "frame-src 'none'",
  "object-src 'none'"
].join('; ')

export class PreviewRegistry {
  private readonly documents = new Map<string, string>()

  create(html: string): string {
    const id = randomBytes(12).toString('hex')
    this.documents.set(id, html)
    while (this.documents.size > MAX_DOCUMENTS) {
      const oldest = this.documents.keys().next().value
      if (oldest === undefined) break
      this.documents.delete(oldest)
    }
    return `${PREVIEW_SCHEME}://doc/${id}`
  }

  respond(requestUrl: string): Response {
    let id = ''
    try {
      id = new URL(requestUrl).pathname.replace(/^\/+/, '')
    } catch {
      // Falls through to the 404 below.
    }
    const html = this.documents.get(id)
    if (html === undefined) return new Response('Preview expired', { status: 404, headers: { 'content-type': 'text/plain' } })
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': PREVIEW_CSP,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      }
    })
  }
}
