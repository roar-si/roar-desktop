// A local stand-in for three provider APIs (OpenAI Chat Completions,
// Anthropic Messages, Google Gemini) used by unit and end-to-end tests.
// Responses follow each provider's documented streaming wire format.
import { createServer } from 'node:http'

export const KEYS = { openai: 'sk-test-openai', anthropic: 'sk-ant-test', gemini: 'gm-test-key' }

const HTML_REPLY = 'Here is a page:\n\n```html\n<!doctype html><html><body><h1 id="hello">Hello preview</h1><script>document.getElementById("hello").textContent = "Script ran"</script></body></html>\n```\n\nDone.'

function lastUserText(messages, pick) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'user') continue
    return pick(message)
  }
  return ''
}

function replyFor(prompt, isTitle) {
  if (isTitle) return 'Mock Conversation Title'
  if (prompt.startsWith('Recap this session.')) return 'Recap: building the Roar context features, tests passing.'
  if (prompt.includes('Write the summary of this part') || prompt.includes('Summarize this excerpt') || prompt.includes('Merge the previous summary')) {
    return 'Summary: the user asked for context folding and a session recap; both are implemented.'
  }
  if (prompt.includes('edit the notes file')) {
    return 'Here is the updated file:\n\n```txt path=notes.txt\nRewritten by the assistant.\nSecond line.\n```\n\nApply it when ready.'
  }
  if (prompt.includes('make html')) return HTML_REPLY
  if (prompt.includes('math please')) return 'Euler: $e^{i\\pi} + 1 = 0$ and it costs $5 to $10.\n\n$$\n\\int_0^1 x\\,dx = \\tfrac12\n$$'
  if (prompt.includes('long reply')) return Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of a long streamed answer.`).join('\n\n')
  return `Echo: ${prompt.slice(0, 200)}`
}

/**
 * Agent prompts look like `agent: [{"name":"read_file","input":{...}}]`: the
 * mock answers with those tool calls when the request offers tools.
 */
function agentCalls(prompt, body) {
  const marker = prompt.indexOf('agent: ')
  if (marker === -1 || !Array.isArray(body.tools) || body.tools.length === 0) return null
  return JSON.parse(prompt.slice(marker + 'agent: '.length))
}

/** Roar's message back to the model when its turn ended with work that is not established. */
const GATE_PREFIX = '[Roar verification'

/**
 * A prompt line `repair: [calls]` makes the model answer Roar's first
 * verification message with those tool calls (a model fixing what failed).
 * Later verification messages get a plain reply.
 */
function repairCalls(prompt, userTexts, body) {
  if (!prompt.startsWith(GATE_PREFIX) || !Array.isArray(body.tools) || body.tools.length === 0) return null
  if (userTexts.filter((text) => text.startsWith(GATE_PREFIX)).length !== 1) return null
  const source = userTexts.find((text) => text.includes('repair: '))
  if (!source) return null
  const start = source.indexOf('repair: ') + 'repair: '.length
  const end = source.indexOf('\n', start)
  return JSON.parse(source.slice(start, end === -1 ? undefined : end))
}

/** A prompt line `say: text` is the model's reply after its tool results, instead of echoing them. */
function sayText(userTexts) {
  const source = userTexts.find((text) => text.includes('say: '))
  if (!source) return null
  const start = source.indexOf('say: ') + 'say: '.length
  const end = source.indexOf('\n', start)
  return source.slice(start, end === -1 ? undefined : end)
}

function chunk(text, size = 7) {
  const parts = []
  for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size))
  return parts
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readBody(request) {
  return new Promise((resolve, reject) => {
    const parts = []
    request.on('data', (part) => parts.push(part))
    request.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
    request.on('error', reject)
  })
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sse(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
}

/** Writes events, stopping early when the client disconnects (the user pressed Stop). */
async function stream(response, request, events, delay) {
  let closed = false
  request.on('close', () => {
    closed = true
  })
  for (const event of events) {
    if (closed || response.destroyed) return false
    response.write(event)
    if (delay > 0) await sleep(delay)
    else await new Promise((resolve) => setImmediate(resolve))
  }
  response.end()
  return true
}

function delayFor(prompt) {
  if (prompt.includes('slow reply')) return 120
  if (prompt.includes('long reply')) return 0
  return 4
}

async function handleOpenAi(request, response, url, log) {
  if (request.headers.authorization !== `Bearer ${KEYS.openai}`) {
    return json(response, 401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } })
  }
  if (request.method === 'GET' && url.pathname === '/openai/v1/models') {
    return json(response, 200, { object: 'list', data: [{ id: 'mock-gpt', object: 'model' }, { id: 'mock-reasoner', object: 'model' }] })
  }
  if (request.method === 'POST' && url.pathname === '/openai/v1/chat/completions') {
    const body = JSON.parse(await readBody(request))
    log.push({ protocol: 'openai', body, headers: request.headers })
    const system = body.messages.find((message) => message.role === 'system')?.content ?? ''
    const prompt = lastUserText(body.messages, (message) =>
      typeof message.content === 'string' ? message.content : message.content.filter((part) => part.type === 'text').map((part) => part.text).join(' ')
    )
    if (prompt.includes('trigger server error')) return json(response, 400, { error: { message: 'Mock rejected this request.' } })
    // Ollama's answer for a model without tool support.
    if (prompt.includes('no tool support') && body.tools) return json(response, 400, { error: `${body.model} does not support tools` })
    const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model }
    const events = []
    const last = body.messages.at(-1)
    const userTexts = body.messages
      .filter((message) => message.role === 'user')
      .map((message) => (typeof message.content === 'string' ? message.content : message.content.filter((part) => part.type === 'text').map((part) => part.text).join(' ')))
    const calls = last.role === 'tool' ? null : (agentCalls(prompt, body) ?? repairCalls(prompt, userTexts, body))
    if (last.role === 'tool' || calls) {
      let reply = ''
      if (last.role === 'tool') {
        const results = []
        for (let index = body.messages.length - 1; index >= 0 && body.messages[index].role === 'tool'; index--) results.unshift(body.messages[index].content)
        reply = sayText(userTexts) ?? `Tool said: ${results.join(' | ')}`
      }
      for (const piece of chunk(reply)) events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      for (const [index, call] of (calls ?? []).entries()) {
        const args = JSON.stringify(call.input)
        // As OpenAI streams them: id and name first, then the arguments in fragments.
        events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: call.name, arguments: '' } }] } }] })}\n\n`)
        for (const piece of chunk(args, 5)) {
          events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: piece } }] } }] })}\n\n`)
        }
      }
      events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] })}\n\n`)
      events.push('data: [DONE]\n\n')
      sse(response)
      return stream(response, request, events, 2)
    }
    const reply = replyFor(prompt, system.startsWith('You write titles'))
    if (body.model === 'mock-reasoner') {
      // A prompt line `reason an edit` thinks in markdown: a fenced block annotated
      // with a file path, so tests can click Apply inside the reasoning panel.
      const reasoning = prompt.includes('reason an edit')
        ? 'Reasoning through the change first.\n\n```txt path=notes.txt\nDrafted during thought.\nSecond line.\n```\n\nThen propose it.'
        : 'Let me think about this carefully. '
      for (const piece of chunk(reasoning, 6)) {
        events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { reasoning_content: piece } }] })}\n\n`)
      }
    }
    for (const piece of chunk(reply)) {
      events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
    }
    events.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: prompt.includes('cut me off') ? 'length' : 'stop' }] })}\n\n`)
    if (body.stream_options?.include_usage) {
      events.push(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 42, completion_tokens: 17, total_tokens: 59 } })}\n\n`)
    }
    events.push('data: [DONE]\n\n')
    sse(response)
    return stream(response, request, events, delayFor(prompt))
  }
  return json(response, 404, { error: { message: 'Not found' } })
}

async function handleAnthropic(request, response, url, log) {
  // The official API accepts the key either as x-api-key or as a Bearer token.
  const anthropicKey = request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '')
  if (anthropicKey !== KEYS.anthropic) {
    return json(response, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
  }
  if (request.method === 'GET' && url.pathname === '/anthropic/v1/models') {
    return json(response, 200, {
      data: [
        {
          type: 'model',
          id: 'claude-mock',
          display_name: 'Claude Mock',
          created_at: '2026-01-01T00:00:00Z',
          max_input_tokens: 1000000,
          max_tokens: 128000,
          capabilities: {
            image_input: { supported: true },
            thinking: { supported: true, types: { enabled: { supported: false }, adaptive: { supported: true } } },
            effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } }
          }
        }
      ],
      has_more: false,
      first_id: 'claude-mock',
      last_id: 'claude-mock'
    })
  }
  if (request.method === 'POST' && url.pathname === '/anthropic/v1/messages') {
    const body = JSON.parse(await readBody(request))
    log.push({ protocol: 'anthropic', body, headers: request.headers })
    if ('temperature' in body || 'top_p' in body) {
      return json(response, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'temperature is not supported' } })
    }
    const prompt = lastUserText(body.messages, (message) =>
      typeof message.content === 'string' ? message.content : message.content.filter((block) => block.type === 'text').map((block) => block.text).join(' ')
    )
    const system = typeof body.system === 'string' ? body.system : ''
    const lastMessage = body.messages.at(-1)
    const toolResults = Array.isArray(lastMessage.content) ? lastMessage.content.filter((block) => block.type === 'tool_result') : []
    const userTexts = body.messages
      .filter((message) => message.role === 'user')
      .map((message) => (typeof message.content === 'string' ? message.content : message.content.filter((block) => block.type === 'text').map((block) => block.text).join(' ')))
    const calls = toolResults.length > 0 ? null : (agentCalls(prompt, body) ?? repairCalls(prompt, userTexts, body))
    const reply =
      toolResults.length > 0
        ? (sayText(userTexts) ?? `Tool said: ${toolResults.map((block) => (typeof block.content === 'string' ? block.content : JSON.stringify(block.content))).join(' | ')}`)
        : replyFor(prompt, system.startsWith('You write titles'))
    const event =(type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    const events = [
      event('message_start', {
        message: {
          id: 'msg_mock',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          stop_details: null,
          usage: { input_tokens: 30, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 }
        }
      }),
      'event: ping\ndata: {"type": "ping"}\n\n'
    ]
    let index = 0
    if (body.thinking?.type === 'adaptive') {
      events.push(event('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }))
      for (const piece of chunk('Considering the request. ', 5)) {
        events.push(event('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: piece } }))
      }
      events.push(event('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }))
      events.push(event('content_block_stop', { index }))
      index++
    }
    const refuse = prompt.includes('please refuse')
    if (calls) {
      for (const [number, call] of calls.entries()) {
        events.push(event('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${number}`, name: call.name, input: {} } }))
        for (const piece of chunk(JSON.stringify(call.input), 5)) {
          events.push(event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } }))
        }
        events.push(event('content_block_stop', { index }))
        index++
      }
      events.push(event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } }))
      events.push(event('message_stop', {}))
      sse(response)
      return stream(response, request, events, 2)
    }
    events.push(event('content_block_start', { index, content_block: { type: 'text', text: '' } }))
    for (const piece of chunk(refuse ? 'I' : reply)) events.push(event('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }))
    events.push(event('content_block_stop', { index }))
    events.push(
      event('message_delta', {
        delta: refuse
          ? { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: 'cyber', explanation: 'Mock refusal explanation.' } }
          : { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 25 }
      })
    )
    events.push(event('message_stop', {}))
    sse(response)
    return stream(response, request, events, delayFor(prompt))
  }
  return json(response, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } })
}

async function handleGemini(request, response, url, log) {
  if (request.headers['x-goog-api-key'] !== KEYS.gemini) {
    return json(response, 400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } })
  }
  if (request.method === 'GET' && url.pathname === '/gemini/v1beta/models') {
    return json(response, 200, {
      models: [
        { name: 'models/gemini-mock', displayName: 'Gemini Mock', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/embedding-mock', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] }
      ]
    })
  }
  const match = /^\/gemini\/v1beta\/models\/([^/:]+):streamGenerateContent$/.exec(url.pathname)
  if (request.method === 'POST' && match && url.searchParams.get('alt') === 'sse') {
    const body = JSON.parse(await readBody(request))
    log.push({ protocol: 'gemini', body, headers: request.headers, model: match[1] })
    const prompt = lastUserText(
      body.contents.map((content) => ({ ...content, role: content.role === 'model' ? 'assistant' : 'user' })),
      (content) => content.parts.filter((part) => typeof part.text === 'string').map((part) => part.text).join(' ')
    )
    const system = body.systemInstruction?.parts?.[0]?.text ?? ''
    const lastContent = body.contents.at(-1)
    const responses = lastContent.parts.filter((part) => part.functionResponse)
    const userTexts = body.contents
      .filter((content) => content.role === 'user')
      .map((content) => content.parts.filter((part) => typeof part.text === 'string').map((part) => part.text).join(' '))
    const calls = responses.length > 0 ? null : (agentCalls(prompt, body) ?? repairCalls(prompt, userTexts, body))
    const events = []
    if (calls) {
      const parts = calls.map((call, number) => ({
        functionCall: { name: call.name, args: call.input },
        ...(number === 0 ? { thoughtSignature: 'Z2VtaW5pLXNpZw==' } : {})
      }))
      events.push(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }] })}\r\n\r\n`)
      sse(response)
      return stream(response, request, events, 2)
    }
    const reply =
      responses.length > 0
        ? (sayText(userTexts) ?? `Tool said: ${responses.map((part) => part.functionResponse.response.output ?? part.functionResponse.response.error).join(' | ')}`)
        : replyFor(prompt, system.startsWith('You write titles'))
    if (body.generationConfig?.thinkingConfig?.includeThoughts) {
      events.push(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini is thinking. ', thought: true }] }, index: 0 }] })}\r\n\r\n`)
    }
    for (const piece of chunk(reply, 11)) {
      events.push(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: piece }] }, index: 0 }] })}\r\n\r\n`)
    }
    events.push(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 37 }
      })}\r\n\r\n`
    )
    sse(response)
    return stream(response, request, events, delayFor(prompt))
  }
  return json(response, 404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } })
}

/** A two-page PDF with real text, its xref offsets computed. */
function makePdf() {
  const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contents} 0 R >>`
  const stream = (text) => {
    const body = `BT /F1 12 Tf 20 150 Td (${text}) Tj ET`
    return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(6),
    page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('PDF page one from the web'),
    stream('PDF page two from the web')
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((object, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

const WEB_ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Web fixture article</title></head>
<body><nav>NAV-LINKS</nav><article><h1>Web fixture article</h1>
<p>This article is served by the mock server so the agent's web tools can be driven end to end. It is long enough for Reader View to pick it as the main content of the page.</p>
<h2>Prices</h2><table><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>Widget</td><td>5</td></tr></tbody></table>
<p>A closing paragraph with <a href="/web/next">a relative link</a> and more words for the readability score.</p></article></body></html>`

const WEB_LIST = '<html><body><ul><li class="item"><a href="/web/1">First item</a></li><li class="item"><a href="/web/2">Second item</a></li></ul></body></html>'

function handleWeb(request, response, url) {
  if (url.pathname === '/web/article') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(WEB_ARTICLE)
  if (url.pathname === '/web/list') return void response.writeHead(200, { 'content-type': 'text/html' }).end(WEB_LIST)
  if (url.pathname === '/web/paper.pdf') return void response.writeHead(200, { 'content-type': 'application/pdf' }).end(makePdf())
  return json(response, 404, { error: 'unknown web fixture' })
}

/** Starts the mock on a random local port. `log` collects every chat request body. */
export async function startMockServer() {
  const log = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const route = url.pathname.startsWith('/openai/')
      ? handleOpenAi
      : url.pathname.startsWith('/anthropic/')
        ? handleAnthropic
        : url.pathname.startsWith('/gemini/')
          ? handleGemini
          : url.pathname.startsWith('/web/')
            ? handleWeb
            : null
    if (!route) return json(response, 404, { error: 'unknown route' })
    Promise.resolve(route(request, response, url, log)).catch((error) => {
      if (!response.headersSent) json(response, 500, { error: { message: String(error) } })
      else response.destroy()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  return {
    log,
    urls: { openai: `${base}/openai/v1`, anthropic: `${base}/anthropic`, gemini: `${base}/gemini/v1beta`, web: `${base}/web` },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}
