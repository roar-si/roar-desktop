/**
 * JSON-schema fragments for tool parameters. Every tool set builds its
 * definitions from these, so the shape stays identical across file, shell, web
 * and context tools.
 */

export function object(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: 'object', properties, required }
}

export function str(description: string): Record<string, unknown> {
  return { type: 'string', description }
}

export function int(description: string): Record<string, unknown> {
  return { type: 'integer', description }
}

export function bool(description: string): Record<string, unknown> {
  return { type: 'boolean', description }
}

export function strings(description: string): Record<string, unknown> {
  return { type: 'array', items: { type: 'string' }, description }
}
