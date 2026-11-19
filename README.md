# Roar

A desktop AI workspace that works with any model provider. Bring your own API keys for Anthropic, OpenAI, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, Fireworks, Cerebras, Perplexity, or local models through Ollama and LM Studio. Any other endpoint that speaks one of the three supported APIs works too.

## Connecting any provider

Roar speaks three wire protocols, which together cover almost every model API:

| Protocol | Endpoints used | Covers |
|---|---|---|
| OpenAI Chat Completions | `{base}/chat/completions`, `{base}/models` | OpenAI, Azure OpenAI, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, Fireworks, Cerebras, Perplexity, Ollama, LM Studio, vLLM, LiteLLM, llama.cpp, most gateways |
| Anthropic Messages | `{base}/v1/messages`, `{base}/v1/models` | Anthropic and Anthropic-compatible gateways (via the official SDK) |
| Google Gemini | `{base}/models/{model}:streamGenerateContent` | Gemini and compatible endpoints |

Each provider is configured in **Settings → Providers & models**:

- **Base URL**: any http(s) endpoint, including query strings such as Azure's `?api-version=`.
- **API key**: optional, for local servers. Keys are encrypted with the OS keychain (DPAPI, Keychain or libsecret).
- **Custom headers**: for gateways, organisation ids, or non-Bearer auth such as Azure's `api-key`. Stored encrypted.
- **Extra request body**: a JSON object merged into every request, for provider-specific options.
- **Models**: fetched from the provider, or added by name for endpoints without a model list.
- **Test connection**: lists models, or falls back to a one-token chat.

## Projects and workspace files

- **Projects** group chats and, optionally, a folder on disk. Each project has its own instructions (used as the system prompt for its new chats) and a colour.
- **Workspace file browser**: open any folder to browse its tree, search its contents, and read files in a side panel. Heavy folders (`node_modules`, `.git`, build output, …) are skipped.
- **Edit files on disk**: edit a workspace file in the built-in editor and save it. Every write — whether from the editor or from a model-proposed change — is shown as a diff and only written after you confirm. Writes are atomic and stay strictly inside the folders you opened (`..` segments and symlinks that escape the root are refused).
- **Apply model edits**: when a reply contains a code block tagged with a path (```` ```ts path=src/app.ts ````), an **Apply** button opens a diff and writes it to the file after approval.
- **Attach files to chats** from the tree, or upload by drag-and-drop and paste.

## Static analysis (reverse engineering)

The **Analyze** button runs purely static analysis — it reads a file's structure and never executes it. It is for legitimate uses: understanding your own or open-source code, compatibility work, debugging, defensive malware triage, and CTF practice.

- **Binaries** (PE / ELF / Mach-O): format, architecture, subsystem, sections, imported libraries and symbols, extracted ASCII/UTF-16 strings, Shannon entropy (flagging likely packing), and SHA-256. Suspicious import combinations (e.g. process-injection APIs) are surfaced for review.
- **Source projects**: a bounded digest — file tree, language breakdown, and excerpts of central files.
- **Explain with AI** sends the structured report (never the raw bytes) to the model for an explanation.

## Features

- Streaming responses with reasoning shown separately. This covers Anthropic thinking, OpenAI-style `reasoning_content`, Gemini thoughts, and `<think>` tags from open models.
- Per-chat reasoning effort, mapped to each protocol: Anthropic `output_config.effort` (limited to the levels the model reports), OpenAI `reasoning_effort`, Gemini thinking budgets.
- Branching conversations. Editing a prompt or regenerating a reply creates a branch you can switch between; regenerate with a different model.
- Attachments: images, PDFs and text files via picker, drag and drop, or paste. Very long pastes become a file automatically.
- Markdown with syntax highlighting, tables, task lists and LaTeX. Dollar amounts are not mistaken for math.
- Live HTML/SVG preview in an isolated sandbox. Previews can run scripts but cannot reach the app.
- Personas (reusable system prompts), a per-chat system prompt, temperature, top-p and max tokens.
- Automatic chat titles, full-text search, pinning, renaming, Markdown/JSON export, JSON import.
- Command palette (Ctrl+K), keyboard shortcuts, light and dark themes, five accent colours, adjustable text size.
- Token usage, latency and tokens-per-second for every reply.

## Security model

- Requests run in the main process, so API keys never reach the UI and there are no CORS limits. The UI runs sandboxed with context isolation and a strict Content-Security-Policy.
- Every IPC call is validated against a schema and accepted only from the app's own window.
- Remote images in model output are not loaded, so a response cannot leak conversation data through an image URL. Links open in your browser.
- For a provider with no key, Anthropic requests carry no credential. Roar never falls back to credentials found on the machine.
- Logs never contain keys or message content.

## Development

Requires Node.js 22.12 or later.

```sh
npm install
npm run dev          # run with hot reload
npm run typecheck
npm test             # unit tests (adapters run against a local mock of all three APIs)
npm run test:e2e     # builds, then drives the real app end to end
npm run dist         # Windows installer in dist/ (dist:mac, dist:linux for other platforms)
```

To run the end-to-end suite against a packaged build, set `ROAR_E2E_EXE`, for example `ROAR_E2E_EXE=dist/win-unpacked/Roar.exe`.

## Data

Everything is stored locally in the app data folder (shown in **Settings → Data**):

- `config.json`: settings, providers and personas.
- `secrets.json`: encrypted keys and headers.
- `conversations/`: one file per chat.
- `attachments/`
- `logs/`

To relocate the data folder, set `ROAR_USER_DATA`.
