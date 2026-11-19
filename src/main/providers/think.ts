const OPEN = '<think>'
const CLOSE = '</think>'

export interface SplitChunk {
  text: string
  reasoning: string
}

/**
 * Many open models (DeepSeek-R1, QwQ, … served by Ollama, LM Studio, vLLM)
 * stream their reasoning inline as a leading `<think>…</think>` block instead
 * of a separate field. This separates it from the answer as chunks arrive,
 * coping with tags split across chunk boundaries. Only a block at the very
 * start of the response is treated as reasoning, so a model merely *talking
 * about* the tag later on is left untouched.
 */
export class ThinkTagSplitter {
  private state: 'start' | 'think' | 'text' = 'start'
  private pending = ''

  push(chunk: string): SplitChunk {
    if (this.state === 'text') return { text: chunk, reasoning: '' }

    if (this.state === 'start') {
      this.pending += chunk
      const trimmed = this.pending.trimStart()
      if (trimmed.length === 0 || (trimmed.length < OPEN.length && OPEN.startsWith(trimmed))) {
        return { text: '', reasoning: '' }
      }
      if (!trimmed.startsWith(OPEN)) {
        const text = this.pending
        this.pending = ''
        this.state = 'text'
        return { text, reasoning: '' }
      }
      this.state = 'think'
      this.pending = ''
      return this.insideThink(trimmed.slice(OPEN.length))
    }

    return this.insideThink(chunk)
  }

  private insideThink(chunk: string): SplitChunk {
    const buffer = this.pending + chunk
    const close = buffer.indexOf(CLOSE)
    if (close >= 0) {
      this.pending = ''
      this.state = 'text'
      return { reasoning: buffer.slice(0, close), text: buffer.slice(close + CLOSE.length).replace(/^\s+/, '') }
    }
    // Hold back a tail that could be the beginning of the closing tag.
    let held = 0
    for (let length = Math.min(CLOSE.length - 1, buffer.length); length > 0; length--) {
      if (CLOSE.startsWith(buffer.slice(buffer.length - length))) {
        held = length
        break
      }
    }
    this.pending = buffer.slice(buffer.length - held)
    return { reasoning: buffer.slice(0, buffer.length - held), text: '' }
  }

  flush(): SplitChunk {
    const rest = this.pending
    this.pending = ''
    if (this.state === 'think') return { text: '', reasoning: rest }
    this.state = 'text'
    return { text: rest, reasoning: '' }
  }
}
