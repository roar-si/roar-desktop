/**
 * Normalises model output before it reaches the Markdown parser:
 *  - LaTeX written as \( … \) and \[ … \] becomes $ … $ and $$ … $$, the only
 *    delimiters the math plugin understands;
 *  - dollar amounts ("$5 to $10") are escaped so they are not mistaken for math.
 * Code (fenced blocks and inline spans) is never touched.
 */

function isEscaped(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9'
}

/** Escapes `$` that reads as currency: "$5", or "$5 … $10" pairs on one line. */
export function escapeCurrency(line: string): string {
  let result = ''
  let index = 0
  while (index < line.length) {
    const char = line[index]!
    if (char !== '$' || isEscaped(line, index)) {
      result += char
      index++
      continue
    }
    if (line[index + 1] === '$') {
      result += '$$'
      index += 2
      continue
    }
    if (!isDigit(line[index + 1])) {
      // Ordinary inline math: copy through to its closing delimiter untouched.
      let close = index + 1
      while (close < line.length && !(line[close] === '$' && !isEscaped(line, close))) close++
      result += line.slice(index, Math.min(close + 1, line.length))
      index = close + 1
      continue
    }
    let close = index + 1
    while (close < line.length && !(line[close] === '$' && !isEscaped(line, close))) close++
    const looksLikeMath = close < line.length && !isDigit(line[close + 1]) && line[close - 1] !== ' '
    if (looksLikeMath) {
      result += line.slice(index, close + 1)
      index = close + 1
    } else {
      result += '\\$'
      index++
    }
  }
  return result
}

function transformProse(text: string): string {
  const withDisplay = text.replace(/\\\[([\s\S]+?)\\\]/g, (_match, body: string) =>
    body.includes('\n') ? `\n$$\n${body.trim()}\n$$\n` : `$$${body}$$`
  )
  const withInline = withDisplay.replace(/\\\(([\s\S]+?)\\\)/g, (_match, body: string) => `$${body.trim()}$`)
  return withInline.split('\n').map(escapeCurrency).join('\n')
}

function transformOutsideInlineCode(text: string): string {
  return text
    .split(/(`+[^`\n]*`+)/g)
    .map((part, index) => (index % 2 === 1 ? part : transformProse(part)))
    .join('')
}

export function prepareMarkdown(source: string): string {
  if (!source.includes('$') && !source.includes('\\(') && !source.includes('\\[')) return source
  const lines = source.split('\n')
  const output: string[] = []
  let prose: string[] = []
  let fence: string | null = null
  const flushProse = (): void => {
    if (prose.length > 0) output.push(transformOutsideInlineCode(prose.join('\n')))
    prose = []
  }
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence === null) {
      if (marker) {
        flushProse()
        fence = marker
        output.push(line)
      } else {
        prose.push(line)
      }
    } else {
      output.push(line)
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null
    }
  }
  flushProse()
  return output.join('\n')
}

/** Flattens rendered React children back into the text they display. */
export function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node !== null && 'props' in node) {
    return textOf((node as { props: { children?: unknown } }).props.children)
  }
  return ''
}
