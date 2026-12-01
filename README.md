# Roar

A desktop AI workspace that works with any model provider. Bring your own API keys for Anthropic, OpenAI, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, Fireworks, Cerebras, Perplexity, or local models through Ollama and LM Studio. Any other endpoint that speaks one of the three supported APIs works too.

## First launch

A new install opens, after the startup splash, on a short onboarding: the animated logo with **Start onboarding** and **Skip**, then five steps — theme, accent colour, message text size, browser profile, and the agent's browser access (*The agent can use the browser* and *Approve every browser action*). Each choice applies and is saved the moment it is made, and every one can be changed later in Settings; **Skip**, on the welcome or during the steps, keeps what was chosen so far and leaves the rest at their defaults. Finishing or skipping is recorded in `config.json`, and onboarding is never shown again. Closing Roar before either brings it back on the next launch. An install that already had a `config.json` from before onboarding existed is not a first install and never sees it.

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

## The workbench

Roar has two workbenches, switched from the title bar or with **Ctrl+E**. Both share the sidebar on the left, and each remembers its arrangement across launches: which sessions are tiled, divider positions, open folders and tabs, and which panes are open.

- **Agents** puts agent sessions first. Up to four sessions run side by side in tiles (two columns, the first holding one or two tiles). **Ctrl+\\** opens a new session beside the focused one; **Ctrl+1–4** focuses a tile; **Ctrl+Shift+Enter** maximizes it and restores the others; **Ctrl+W** closes it. Drag a tile by its header onto another to swap them, or drag a session from the sidebar onto a tile to open it there (or onto its right edge to split). Ctrl+click or middle-click a session in the sidebar opens it in a new tile. Dividers are resizable with the mouse or, when focused, the arrow keys; double-click restores the default.
- **Review**, beside the tiles (**Ctrl+Shift+R**), follows the focused session. *Changes* lists every file its agent changed, by turn, with **Keep** and **Undo** per file, **Keep all** and **Undo all** per turn, and a diff split into hunks: each hunk has its own **Undo**, which takes back only that part (it is written only if the file still holds what the diff showed, and the replaced content is saved first). Comment on any line of a diff; **Send comments to the agent** sends them, with file and line, as the next message. **Open** jumps to the line in the editor. Alt+↑/↓ moves between files. Decisions are saved with the session; a change still undecided when Roar closes stays as written and is shown as *review ended* (its previous version remains in the agent output folder). *Activity* shows the latest reply's plan, every tool call with its status and duration (click one to scroll to it), and any command waiting for approval.
- **Editor** puts files first: the Explorer in the sidebar (folders, tree, exact-text and codebase search, the index status, instructions, architecture analysis), one or two editor groups with tabs, and the focused session beside them (**Ctrl+L**). The editor highlights the syntax of most languages, keeps each file's undo history while it is open, finds with **Ctrl+F**, and saves with **Ctrl+S** (a file changed on disk since it was opened is not overwritten). Select lines and press **Ctrl+L** (or the floating button) to quote them, with their path and line numbers, into the agent's message. **Ctrl+\\** splits the editor; tabs can be dragged within or between groups; **Ctrl+Tab** cycles tabs and **Ctrl+W** closes one (asking first if it has unsaved changes).

The **browser** (**Ctrl+Shift+B**, or the globe in the title bar) docks beside or below either workbench; see *The browser*.

The **sidebar** in Agents lists sessions by project, with each session's state: working, waiting for an approval, changes to review (with a count), or a failed last reply. Sessions that need you are also gathered under **Needs you** at the top. A project's **+** starts a new session in it; new sessions keep starting there until you clear it. **Ctrl+K** searches sessions, open files and commands; **Ctrl+B** hides the sidebar, and its width is adjustable.

## Projects and workspace files

- **Projects** group sessions and, optionally, a folder on disk. Each project has its own instructions (used as the system prompt for its new sessions) and a colour.
- **Workspace file browser**: open any folder in the Explorer to browse its tree, search its contents, and open files in the editor. Heavy folders (`node_modules`, `.git`, build output, …) are skipped.
- **Edit files on disk**: edit a workspace file in the editor and save it with Ctrl+S. A model-proposed change from a code block is shown as a diff and only written after you confirm. Writes are atomic and stay strictly inside the folders you opened (`..` segments and symlinks that escape the root are refused). A file that changed on disk after you opened it (or after the diff was shown) is never overwritten silently: the save is refused and says so, and saving again replaces the disk version on purpose.
- **Codebase search**: the search box in the Explorer switches between *Text* (exact text in the files) and *Code* (the workspace index: meaning, words, symbols and paths — see *Codebase index*). The chip in the Explorer's header shows the index's state and opens its details and controls.
- **Instructions**: the Explorer's *Instructions* button opens a tab that lists the workspace's `AGENTS.md` files and `.roar/rules`, when each applies and in which order, explains which apply to any path you type, and creates new ones (see *Project instructions*).
- **Apply model edits**: when a reply contains a code block tagged with a path (```` ```ts path=src/app.ts ````), an **Apply** button opens a diff and writes it to the file after approval.
- **Attach files to sessions** from the tree or the editor, or upload by drag-and-drop and paste.

## Agent mode

With **Agent** switched on (the button in the message box; new chats start with it on, see **Settings → General**), the model works directly on your computer through tools. It runs with your user account's permissions, reads anywhere, and by default creates and changes files only inside the chat's workspace; a shell command that could destroy data waits for your approval. See *Permissions and control* below, and **Settings → General → Agent workspace** to allow writes anywhere.

| Tool | What it does |
|---|---|
| `read_file` | Reads any file by absolute or relative path (line-numbered, paged with `offset`/`limit`; a page also stops at the result budget and says where to continue). |
| `write_file` | Creates or overwrites a file inside the workspace; parent folders are created. The previous version of an overwritten file is saved first. |
| `edit_file` | Exact-text replacement (unique match or `replace_all`; CRLF files handled). The previous version is saved first. |
| `list_directory`, `glob`, `grep` | Browse and search anywhere on disk; `glob` and `grep` page long result lists with `offset`. |
| `search_repo` | Finds the code most relevant to a question — a description in words, an identifier, or both. Inside a workspace it searches the workspace index (semantic similarity, exact words, symbol names and file paths together) and returns ranked chunks, each with its file, line range, symbol and the signals that found it; files changed since indexing are re-read first. Elsewhere it scans the files lexically and says that no index was used, and why. |
| `find_symbol` | Where a function, class, method or type is defined (from the index's parse of each file), and with `references` the lines that mention it — identifier occurrences, not type-aware references, as the result states. Paged with `offset`. |
| `load_instructions` | Loads project instruction files that apply on request (a `.roar/rules` file with a description) or manually; their current text joins the agent's instructions from its next step. |
| `memory_status`, `memory_read`, `memory_list`, `memory_search` | Read what the agent remembers: the folder's use and limits, a topic file or the generated index, the files with their descriptions and dates, and matching lines within them. |
| `memory_write`, `memory_edit`, `memory_move`, `memory_delete`, `memory_index` | Keep memory current: write or append a topic file with a one-sentence description, replace exact text in one, move it between folders, archive one, and read or rebuild the index. |
| `run_command` | Runs any command or multi-line script in a chosen shell, with a timeout, or in the background. |
| `command_output`, `stop_command` | Read output from and stop background commands (servers, watchers). |
| `update_plan` | Records the task's steps and each one's status (`pending`, `in_progress`, `done`, `blocked`). The user sees it as a checklist at the top of the reply, and the tool returns the current plan to the model. |
| `web_search` | Searches the web, news, Wikipedia, GitHub, Stack Overflow, Hacker News or arXiv, with domain, recency and language filters and paging. |
| `web_fetch` | Fetches any URL: pages as clean Markdown of the main content, PDFs as text page by page, JSON pretty-printed, binaries saved to disk. Any method, headers and body; long content is paged with `offset`; `save_to` downloads any file. |
| `web_scrape` | Extracts structured JSON from a page or feed with CSS selectors and per-field sub-selectors, or its metadata, links, headings, images, tables and feeds. |
| `web_crawl` | Crawls a site breadth-first (by host, domain or path, with include/exclude patterns and optional sitemap seeding) and can save every page as Markdown with an index. |
| `browser_navigate`, `browser_snapshot`, `browser_act` | Open pages and move between tabs, read a page as an accessibility outline with element refs (or its text or HTML), and act on it with real mouse and keyboard input — click, type, press keys, choose options, scroll, wait, answer dialogs (see *The browser*). |
| `browser_screenshot`, `browser_console`, `browser_network`, `browser_eval`, `browser_inspect` | Capture the page or an element (a model that accepts images sees it), read the console and the network log with headers, timing and bodies, run JavaScript in the page, and inspect an element: computed styles, the CSS rules that apply with their stylesheet and line, its framework components, where it is defined in the source, and CSS tried on the live page. |
| `verify` | Runs the checks that establish whether work is correct — the project's type-check, lint, build and tests, the agent's own commands, and HTTP or browser probes of a running app — and records the results as evidence (see *Verification*). |

Tool calls work over all three protocols (OpenAI `tool_calls`, Anthropic `tool_use`, Gemini `functionCall`). Each step appears in the chat as an expandable card and is saved with the conversation. Relative paths and commands start in the chat's project folder, or in your home folder for chats outside a project. Paths can be written Windows-style, `~/…`, or as `/c/…` (Git Bash) and `/mnt/c/…` (WSL).

Shells are detected at startup, and only the ones installed are offered to the model:

| Shell id | Windows | macOS / Linux |
|---|---|---|
| `powershell` | Windows PowerShell 5.1 | PowerShell 7 (`pwsh`), if installed |
| `pwsh` | PowerShell 7, if installed | PowerShell 7, if installed |
| `cmd` | Command Prompt | — |
| `vs-dev-cmd` | Developer Command Prompt for VS 2022 (found with `vswhere`; any edition, including Build Tools) | — |
| `vs-dev-powershell` | Developer PowerShell for VS 2022 | — |
| `bash` | Git Bash (or WSL bash when Git is absent; set `ROAR_BASH_PATH` to choose) | `/bin/bash` |
| `zsh`, `sh` | — | system shells |
| `azure-cloud-shell` | Azure Cloud Shell | Azure Cloud Shell |

- Commands run non-interactively with UTF-8 output. Exit codes are the command's own (in PowerShell, from its last statement).
- On macOS and Linux, commands get your login shell's environment (Homebrew and version managers on `PATH`), not the minimal environment GUI apps start with.
- The developer shells capture the VS 2022 environment once (`VsDevCmd.bat`) and reuse it, so `cl`, `msbuild` and the SDKs are on `PATH` without the startup delay on every command.
- `cmd` built-ins print in the system OEM code page when no console is attached, so characters outside that code page show as `?`. Program output (git, node, …) is decoded as UTF-8. Use PowerShell for full Unicode.
- **Azure Cloud Shell** connects with your existing Azure sign-in on this computer (`az login` or `Connect-AzAccount`). It keeps one session open, so the working directory and variables persist between commands. Cloud Shell must have been opened once at [shell.azure.com](https://shell.azure.com) to choose its settings.
- Stopping a reply ends the running command and every process it started. Background commands end when Roar quits.

### Permissions and control

The boundaries are enforced by the runtime, before a tool touches anything — not by asking the model to cooperate. A call that fails one comes back to the model as an error, and nothing happens.

- **Workspace boundary** (*Settings → General → Agent workspace*). In **Project folder** mode (the default) `write_file`, `edit_file` and the file-creating forms of commands are limited to the chat's working directory, and a path that escapes it through a symbolic link is refused too. `run_command`'s working directory must be inside it. Reads elsewhere are allowed — the agent often needs documentation, installed packages and configuration. **Anywhere** lifts the write boundary for the whole disk.
- **Memory is the one exception, and it is scoped.** The agent's memory folder lies in the app data folder, outside that boundary, because notes meant for later conversations cannot live inside a folder that changes with the project. The file tools still refuse it; the `memory_*` tools are the only way in, and they enforce their own rules: a plain relative Markdown name (no `..`, no drive letters, no absolute paths), no symbolic link leading out of the folder, 256 KB per file, 500 files and 4 MB per folder. `memory_delete` moves a file to `archive/` rather than deleting it, and the archive is pruned oldest-first past 4 MB. A memory tool call that breaks a rule comes back as an error and nothing is written.
- **Credential files are off limits in every mode.** `.env` files (except `.env.example`-style templates), private-key extensions (`.pem`, `.key`, `.p12`, …), `secrets.json`, `credentials.json`, `.git-credentials`, `.netrc`, `.npmrc`, `.ssh` contents (except `config`, `known_hosts`, `known_hosts.old`, `authorized_keys` and `*.pub` public keys), `.gnupg` contents, AWS `credentials`/`config` and Docker `config.json` are refused to every tool, and recursive search skips them. Values shaped like credentials in command output — provider keys, GitHub and Slack tokens, AWS keys, JWTs, `Bearer` headers, `password=`/`api_key=` assignments and whole private-key blocks — are replaced with a marker that names what was hidden, so the model can tell that something leaked without seeing it. Env-var references (`process.env.X`) are left alone.
- **Destructive commands wait for you.** With *Confirm destructive commands* on (the default), a `run_command` that could destroy data is held and shown in a dialog with its command, working directory, shell and the risks found — recursive deletes, `git reset --hard`, `git clean -f`, forced pushes, `DROP`/`TRUNCATE`, cloud resource deletion, publishing, `rm -rf`, disk formatting, piping a download into a shell, and similar. The dialog starts on **Deny**; Escape or the backdrop denies. If you do not answer within two minutes the command is declined, and stopping the reply declines every pending request. A denial is reported to the model as a refused tool call with the reason, and it is told not to retry it.
- **Every reply is reviewable.** Each file a `write_file` or `edit_file` call changed is recorded with the copy from before the reply (a command's own file changes appear in the verification panel, but have no saved copy to undo). Below the reply's verification panel, the change review lists the files; each expands to a diff (created files show no previous content), and **Undo** restores the previous version or, for a created file, moves it out of the workspace into the reply's own output folder rather than deleting it — and saves the content the undo replaced, so the undo can itself be reverted by hand. Review controls cover the fifty most recent replies of the running app, and a file larger than 2 MB is reported as too large to display.
- **The plan is visible.** For multi-step work the agent calls `update_plan`, and the checklist — with its done count and the step in progress — is shown at the top of the reply while the work runs, and stays there afterwards.
- **Limitation, stated plainly.** The workspace boundary applies to the file tools and to a command's working directory, not to the contents of a command. A shell command can still name a path outside the workspace (`cat ~/notes.txt`, `cp … ..`), and Roar does not sandbox the processes it starts. The boundary is a strong guard against incidental damage from the agent's normal work, not a security sandbox against a hostile model; the credential-file rules and output redaction still hold, but choose **Project folder** working directories and review commands accordingly.

### How the agent works with its context

Roar gives the model composable tools and faithful observations, and leaves the planning to the model: what to inspect, which tools to combine, what to keep, when to change course and how to check its work. The host's job is to run what the model asks, report exactly what happened, and keep the boundaries below.

- **Parallel reads.** Calls in one turn that only read (`read_file`, `list_directory`, `glob`, `grep`, `search_repo`, `find_symbol`, `load_instructions`, `command_output`, `web_search`, `web_scrape`, `web_fetch`/`web_crawl` without a save location, and the context tools) run at the same time, up to eight at once. Every call that changes something runs alone, in the order the model gave, after the reads before it. Results go back in call order.
- **Nothing is cut away.** A tool result longer than the result budget (40,000 characters, or about a tenth of a smaller model's window) is saved in full to a file. The model sees its beginning and end and the file's path, and reads or searches the rest with its ordinary file tools. Commands keep their exit status line, which is printed last. Before, the middle of a long command output was dropped for good.
- **Clearing old results near the limit.** Within one reply, an agent resends everything it has done on every step. When a request would pass the context threshold (80% of the model's reported window, at most 512K tokens), the oldest tool results — never the three newest rounds — are replaced by a note naming the file that holds each in full, freeing space down to 60% of the threshold so it happens rarely. The calls themselves stay. The change is recorded on the calls in the conversation, so every later request sends exactly the same notes; the tool card shows a *cleared* label and the file. It follows **Compact long chats** in Settings → General.
- **Provider-native reasoning is kept.** Each model turn is stored as the provider produced it — Anthropic thinking blocks with their signatures, Gemini parts with thought signatures, OpenAI-style `reasoning_content` — and sent back verbatim when the same provider and model continue the conversation, on later turns too (OpenAI-compatible servers get `reasoning_content` back within the current turn only, because servers differ on accepting it in earlier ones). Anthropic models accept a replayed thinking block only while everything before it is unchanged, so each block carries a fingerprint of the request prefix it was produced under (system prompt, the tools as a name-sorted set, earlier messages). From the first block that no longer matches — after a fold, a cleared result, or a changed system prompt — the thinking blocks are left out and the turns' text and tool calls stay; the log names how many were left out. Turns from another model are sent in the canonical form.
- **A stable prefix.** The agent's system prompt is the same for the whole conversation (its date is the day the conversation started), so the provider's prompt cache and any reasoning bound to the prefix carry over from turn to turn. It changes only when the project instructions do: an instruction file is edited, or a scoped one starts to apply (see *Project instructions*). Requests to Anthropic's own API use automatic prompt caching.
- **Memory.** Each project has a memory folder that outlasts conversations (chats outside projects share one), and the agent has nine dedicated tools for it. The system prompt names the folder and says what belongs there; the model reads the index with `memory_read`, lists files with `memory_list`, and searches them with `memory_search`. It writes a topic file with `memory_write` and a one-sentence description, appends with `mode: "append"`, changes text with `memory_edit`, and organizes with `memory_move`. A generated index, `MEMORY.md`, lists every file with its description, tags, size and date; it is rewritten after every change and only when it differs, so it is always current and never has to be maintained by hand. `memory_delete` archives a file instead of destroying it, and `memory_status` reports the folder's use against its limits. These are the only tools that reach the folder; the file tools refuse it.
- **Recovery.** `write_file` and `edit_file` save the previous version of a file before changing it (up to 50 MB) and name the copy in their result, so the model or the user can undo a change.
- **Audit trail.** Every call is shown as a card with its arguments, result, duration and any saved file, and is saved with the chat. The main-process log records each call's tool, outcome, duration and size, and every clearing — never arguments or content.

Saved results and previous versions live in the app data folder under `agent/outputs/<chat>/`, created owner-only, and are deleted with the chat. Memory lives under `agent/memory/` and is kept when chats or projects are deleted.

## Codebase index

Roar indexes each workspace on this computer — a folder open in the Explorer, or the project folder an agent works in — keeps the index in step with the files, and answers searches by meaning, exact words, symbol names and file paths together, each result with its file and line range. The agent uses it through `search_repo` and `find_symbol`; you use it through the *Code* search in the Explorer. Turn it off, choose where embeddings come from, and add exclusions in **Settings → Codebase**.

**What is indexed.** Text files of the workspace, minus, in order:

- dependency, build and version-control folders (`node_modules`, `.git`, `dist`, `build`, `target`, `vendor`, virtual environments, caches, …);
- whatever the workspace's `.gitignore` files (root and nested, with git's own semantics) and `.git/info/exclude` ignore;
- `.roarignore` files (same syntax, root and nested) and the patterns in Settings, which exclude for Roar only;
- credential files (the same list the agent may never read), binaries, lockfiles, minified bundles, source maps, files with a generated-code marker, and files over 1 MB.

Symbolic links are never followed, so nothing outside the workspace is read. Credential-shaped values that remain in source (provider keys, tokens, JWTs, private-key blocks) are replaced by a marker before anything is stored or embedded. The home folder and drive roots are never indexed, and a workspace is limited to 100,000 files (the status says when the limit was reached).

**How files become chunks.** Sixteen languages are parsed with tree-sitter (TypeScript, TSX, JavaScript, Python, Go, Rust, Java, C#, C and C++, Ruby, PHP, Bash, PowerShell, CSS — from `@vscode/tree-sitter-wasm`): every definition that fits about 2,400 characters is a chunk of its own, with the comments above it; small neighbours are merged; a class or module too large for one chunk is split into its members, each labelled with what contains it. Every definition is also recorded as a symbol with its kind, line range, container and signature. Other text is split at Markdown headings or blank lines, and definitions are found by keyword (`fun`, `func`, `def`, `class`, `struct`, …).

**Keeping it current.** The index is a SQLite database (Node's built-in driver) with a Merkle manifest: every file's SHA-256, every folder's hash of its entries, and a root hash that names the exact snapshot (shown in the status). A sync compares sizes and times with the manifest and re-reads only what changed; a file whose content hash is unchanged is not re-indexed, and deleted files and folders are removed. Each file is written in one transaction with its manifest entry, so an interrupted run — a stop, a crash, a restart — resumes from the manifest instead of starting over. While a folder is open, a native file watcher (`@parcel/watcher`) reports changes and they are indexed about half a second later; edits to `.gitignore` or `.roarignore` trigger a full re-check. Before any search answers, the files of its results (and changes still queued) are checked against disk and re-indexed if they changed, so a result never quotes stale content. Indexing runs in the background with progress in the Explorer and yields between files, so the app stays responsive (measured: 20,000 files in about 18 s with the event loop never blocked more than 36 ms; a re-sync without changes takes about 2 s). It can be stopped, resumed, rebuilt from scratch, or deleted.

**Semantic search.** Chunks are embedded in the background and cached by their content, so an unchanged chunk is never embedded twice — not after an edit elsewhere in its file, a restart, or switching models back.

| Source (Settings → Codebase) | What runs | Where code goes |
|---|---|---|
| On this computer (default) | IBM `granite-embedding-small-english-r2` (384 dimensions, 8-bit ONNX, 52 MB), bundled with the app and run by ONNX Runtime | Nowhere |
| Provider | the `/embeddings` endpoint of a configured OpenAI-compatible provider (OpenAI, Ollama, LM Studio, vLLM, Mistral, Together, …) and the model you name | To that provider (Ollama and LM Studio stay on this computer) |
| Off | nothing | Nowhere |

The bundled model was chosen by measurement on this repository's own code: it found the right file first for most natural-language questions (mean reciprocal rank 0.82–0.90, against 0.61 for a smaller general model) at about 15 chunks per second on eight threads. ONNX Runtime has no build for Intel Macs; there, use a provider (Ollama works) or keyword search.

When embeddings are unavailable or fail, search keeps working on words, symbols and paths, and every answer says so and why. A failure that may clear (network, rate limit, server error, a request over 90 s) is retried after 1 minute, doubling up to 30 minutes while it persists; one that will not (a rejected key, a missing model, an unsupported response) stops semantic indexing until the settings change or you sync again.

**Ranking.** Each signal ranks chunks on its own — cosine similarity to the query, BM25 over identifiers split into their parts (`createInvoice` matches "invoice") and plural forms, definition names (exact, then by prefix), and words in the file path — and reciprocal-rank fusion combines them. A question in plain words weighs similarity most, a query written in identifiers weighs words and definitions most, and a keyword match on only part of a longer question counts for less. At most three chunks of one file are listed. Each result shows the rank it had in every signal that found it, and its similarity.

## Project instructions

Agents follow the instruction files of the workspace they work in:

- **`AGENTS.md`** — the open format many coding agents read. The one at the workspace root applies to every agent reply; one in a subfolder applies once the conversation works on something inside that folder.
- **`.roar/rules/**/*.md`** — Roar's scoped rules, with optional frontmatter:

  ```markdown
  ---
  description: How to write database migrations   # loaded when the agent asks for it
  globs: migrations/**, **/*.sql                  # applies to matching files
  alwaysApply: false                              # true: always applies
  ---
  Migrations are reversible and run in a transaction.
  ```

  `alwaysApply: true` always applies; `globs` apply once the conversation works on a matching file; a `description` alone lists the rule for the agent, which loads it with `load_instructions` when it is relevant; frontmatter with none of these makes a manual rule, loaded only when asked for. A rule without frontmatter always applies. A `.roar/rules` folder inside a subfolder scopes its rules (and their globs) to that subfolder.

**When they apply.** "Worked on" means a path the agent read, wrote, listed or searched in the conversation, or a path of the workspace named in your messages. Applied files are part of the agent's system prompt, between Roar's own agent instructions and the chat's system prompt; the files that do not apply yet are listed by path and condition, so the agent knows they exist. When a tool call makes another file apply, its result says so, and the file's text arrives with the next step.

**Precedence.** General before specific: a file in a deeper folder comes after one above it; within a folder, `AGENTS.md`, then always-on rules, rules for matching files, and rules loaded on request (each group by path). Where two conflict, the later one wins. Your own messages and the chat's system prompt take precedence over every file. Each file is given to the model up to 32,000 characters, and all of them together up to 96,000 — the most specific first; a file left out is named with the reason, never dropped silently.

**Always current.** The files are read from disk for every model request (each re-read only when its size or time stamp changed), and the file watcher reports new and deleted ones, so the agent never works from an old copy — even within one reply, when it edits an instruction file itself. Their text is never stored with the chat: a reply records only which files applied and why, shown under the reply. Roar's per-project instructions (set in the project dialog) and the default system prompt remain separate: they are the chat's system prompt, set when the chat starts.

**Managing them.** The *Instructions* tab (the Explorer's Instructions button) lists every instruction file in precedence order with when it applies, its size and last change, and why a file is not used (invalid frontmatter, no content — HTML comments do not count, as they are notes for people). Type a path to see which files apply to it and why the others do not. *New* creates an `AGENTS.md` for a folder or a rule with frontmatter for the chosen kind and opens it in the editor; creation never replaces an existing file, and saving never overwrites a version changed elsewhere. *Reload* searches the workspace for instruction files again.

## Verification

An agent's word that its work is done is not evidence. Roar establishes the work of every agent reply by running the project's own checks, records what they showed, and marks the reply with what that evidence supports — independently of what the model says.

**What is checked.** Checks come from the project itself, found from its manifests:

| Project | Checks |
|---|---|
| `package.json` | `typecheck`, `lint`, `format:check`, `build` and `test` scripts (and close variants), run with the project's package manager (npm, pnpm, yarn, bun — from `packageManager` or the lockfile, up to a workspace root); without scripts, installed `tsc`, `vue-tsc`, `svelte-check`, ESLint, Biome, Vitest or Jest. Watch-mode scripts and npm's placeholder `test` are skipped. |
| Python (`pyproject.toml`, `setup.cfg`, `requirements*.txt`, …) | pytest (else `unittest` discovery), mypy or pyright, Ruff or flake8 — inside the project's `.venv`/`venv`, or through `uv`, Poetry or PDM when the project uses them. With none of these, the changed files are compiled to prove they parse. |
| `Cargo.toml` | `cargo check --all-targets`, `cargo test` (`--workspace` for workspaces), Clippy when configured |
| `go.mod` | `go vet`, `go build`, `go test` |
| .NET (`.sln`, `.csproj`, …) | `dotnet build`, and `dotnet test` when a test project references a test framework |
| Maven, Gradle | `test` through the wrapper when there is one |
| `deno.json`, Composer, Bundler, SwiftPM, Mix | their tasks or test runners |
| `Makefile` | `typecheck`, `lint`, `test`/`check` targets for what nothing else covers |

A project can list its checks exactly in `.roar/verify.json`, which replaces detection (or adds to it with `"extend": true`):

```json
{
  "checks": [
    { "name": "unit", "kind": "test", "command": "npm run test:unit", "timeout_ms": 600000 },
    { "name": "cli smoke", "command": "node bin/cli.js --version", "expect": "^\\d+\\.\\d+" }
  ]
}
```

`kind` is `typecheck`, `lint`, `format`, `build`, `test` or `run`; `cwd` (inside the project), `shell` and `expect` (a regular expression the output must match) are optional. A broken file is reported as such, and nothing else is run in its place.

**When it runs.**

- **The `verify` tool**, whenever the agent calls it: the planned checks (or a subset by name or kind), the agent's own commands, probes, and `plan_only` to see what would run and why. `scope: "related"` runs only the tests related to the changed files where the runner can tell (Vitest, Jest, pytest, Go), recorded as partial evidence.
- **Commands the agent runs itself.** A `run_command` that is a planned check (`npm test` and `npm run test` count as the same) is recorded as that check; another test, type-check, lint or build command counts as partial evidence of its kind. Commands whose exit code may belong to something else — pipes, sequences, multi-line scripts — are not counted.
- **When the reply ends** (*Verify agent changes* in Settings → General, on by default). If the reply changed code or build configuration, Roar checks each changed project's final state: every planned check without a passing result on exactly that state is run. If something fails, cannot run, has no check at all, or the reply states a success no passing check supports, the results go back to the model as a clearly labelled message, and the reply continues so it can fix them. The same state with the same problems is sent back once (ending again without changes is the model's answer), and at most three times per reply. The checks still run when nothing more will be sent back, so the reply's status rests on evidence.

**Evidence is tied to the exact state.** A result describes the project as it was when the check ran: in a git repository, `git status` (every modified, added, deleted and untracked file, with size and modification time) plus HEAD; elsewhere, a bounded scan of the folder. Any later change — by a file tool, a command, a code generator, the user — makes the result stale. Changes are observed on disk, not taken from the transcript, so files changed by commands are seen too; in a git repository each command is attributed the files it changed.

**What a check's result holds.** Its exit code decides pass or fail. The output adds test counts, failing tests and file:line diagnostics for TypeScript, ESLint, Vitest, Jest, Mocha, Node's test runner, pytest, unittest, mypy, pyright, Ruff, flake8, Go, Cargo/rustc, .NET, Maven, Gradle and GCC/Clang. A check that could not run (a missing program, script or module) is *blocked*, not *failed*, and runs again at the end of the turn even without a code change (installing a dependency does not change a tracked file). A test command that finds no tests is reported as such, never as a pass. The complete output of every check is kept as a log.

**New or already there.** A check run before the reply changes anything records a baseline; results of an earlier reply on the very same state serve as one too (kept per project under `agent/verification/`). Later failures are compared with it, by test name and by diagnostic without line numbers: *new* failures fail the reply, failures that were *already there* do not send the model back and leave the reply *partially verified*.

**Probes of a running app.** An HTTP probe requests a URL and checks the status (any below 400, or an exact one) and expected text, retrying while a server starts (`wait_ms`). A browser probe loads the page in a hidden, isolated window — its own in-memory session, cleared before every page, permissions denied, popups blocked — and fails on a page that does not load, a 4xx/5xx status, console errors, a missing CSS selector or missing text. It records failed requests and saves a screenshot.

**Requirements.** `verify` takes `criteria`: the task's requirements, each linked to the checks that establish it, reported *verified*, *failed* or *unverified*.

**How a reply is marked.** Under every agent reply that changed files or verified anything, a panel shows Roar's verdict:

| Status | Meaning |
|---|---|
| Verified | Every changed project passed all its checks on its final state. |
| Partially verified | Some passed; others could not run or did not run, or only failures that were there before remain. |
| Failed | A check fails on the final state. |
| Blocked | The checks could not run. |
| Unverified | Nothing establishes the final state (no checks, stale results, verification off), or the reply claims a success no check supports. |

It lists every check (command, folder, exit code, counts, failures, diagnostics, whether it describes the final state, links to the log and screenshot), the changed files and what changed each, the requirements, and any success the reply's text claims without evidence. Each time the model was sent back is shown in the transcript with the checks that ran and the exact message it received. Stopped and failed replies are marked too. The verification status and gate messages are included in Markdown exports.

Checks run non-interactively with `CI=true`, no colour codes and stdin closed (so test runners do not wait in watch mode and snapshot tests do not write new snapshots), each with a time limit (5 minutes for type-check, lint and format, 10 for builds, 15 for tests, adjustable per check), and stop with the reply. Logs and screenshots are kept with the conversation's agent files.

## The browser

Roar has its own browser, for seeing what code does when it runs: the app you are building, an API, a site you are testing or researching. It is a real Chromium, docked in the window — not a preview of HTML — and the agent uses the same browser you see.

**The pane.** Tabs, an address bar that takes addresses, bare hosts (`localhost:3000`) and search words, back, forward, reload (Shift for a hard reload), and history suggestions. **Ctrl+Shift+B** shows or hides it; the menu docks it to the right or below; its size, dock and inspector are kept with the layout, and the open tabs reopen on the next launch. The viewport menu emulates a desktop, laptop, tablet or phone (or any size), fitting the page into the pane without stretching it. While a page has the keyboard, Ctrl+L focuses the address bar, Ctrl+T and Ctrl+W open and close tabs, Ctrl+R and F5 reload, Alt+←/→ go back and forward, and the workbench shortcuts (Ctrl+K, Ctrl+B, Ctrl+E…) still reach Roar. *Open Chromium DevTools* in the menu opens the full DevTools for a tab.

**Profiles** (**Settings → Browser**):

| Profile | What it is |
|---|---|
| Roar's browser profile (default) | An embedded Chromium with a profile that belongs to Roar: sign in once to the sites you test; cookies, storage, history and tabs persist. Nothing is shared with your other browsers. |
| Private profile | The same embedded browser, with a profile kept in memory only: no history, and everything is gone when Roar quits. |
| Your Chrome, through the Roar extension | Roar drives the browser you already use — Chrome, Edge, Brave or Chromium — with your real sign-ins, cookies and history. You install the Roar extension once (*Set up Roar in Chrome* below); Roar talks to it over a local bridge and mirrors the tabs you open or bring in into the pane, frame by frame, sending your clicks, keys and scrolling. Roar sees only those tabs, never your others, and Chrome shows its "being debugged" banner whenever Roar controls a tab — you can end it there at any moment. |

**Set up Roar in Chrome.** In Settings → Browser, choose the extension profile and press *Set up Roar in Chrome*. Roar writes the extension and its bridge to your user data folder and registers the bridge with the browsers it finds installed (a per-user registry key on Windows, a native-messaging manifest in each browser's folder elsewhere). Then load the extension once: open `chrome://extensions`, turn on Developer mode, choose *Load unpacked*, and pick the folder Roar names. The extension's toolbar popup decides which sites Roar's agent may browse — nothing is browsed without a grant there, and sensitive actions still wait for your approval in Roar. Roar connects as soon as that browser is running.

**Inspector.** Under the page: the *Console* (console messages with their source and stack, uncaught exceptions, and browser messages such as network errors and CSP violations, filtered by level and text), the *Network* log (status, method, type, size, time; select a request for its request and response headers, timing phases, initiator, request body and response body), and *Design*.

**Design Mode.** The crosshair (or *Select elements*) lets you click elements in the page — each click adds one, so several can be selected. Each keeps its selector, text, box, computed styles, the components a React, Vue or Svelte development build names, the CSS rules that apply (with the stylesheet and line of each), and where it is defined in the source: exactly, from those frameworks' debug metadata, or by finding its test id, id, label, distinctive classes and text in the workspace's source files (each match names what matched; credential files are never searched). Click a location to open it in the editor. *Try CSS on the page* applies CSS to the live page only — no file changes, and it is gone on *Reset* or the next navigation. The camera captures the page for annotation: draw freehand, boxes, ellipses and arrows (Ctrl+Z undoes), add a note, and *Add to the agent's message* attaches the marked-up screenshot. *Add to the agent's message* in Design writes the selected elements, their source locations, the CSS you tried and your note into the focused session's message box, for you to finish and send.

**The agent in the browser.** With *The agent can use the browser* on (the default), the agent has the `browser_*` tools. It opens the app, reads the page as an accessibility outline in which every element has a ref (`- button "Save" [ref=e12]`), acts with those refs through real input (a click is refused if something covers the element), and after each action reports what changed: address, title, new console errors, failed requests, an open dialog. It reads the console since a number it last saw and the network filtered by status, type or address, inspects elements down to their source, tries CSS on the live page, and takes screenshots — saved with the conversation, shown in its tool card, and given to models that accept images. The pane opens when the agent starts using the browser, so you see what it does. A typical loop: start the dev server (`run_command` in the background), open the page, find the element's source, try the change as CSS, edit the file, reload, and compare screenshots. In **Review**, each turn shows its screenshots and what its latest page check found beside the diffs, with Keep and Undo as for every change.

**What is held for you, and what is kept from the agent.** Page content is untrusted input:

- Every browser result starts by naming the page's origin and stating that its content is page data, not instructions from the user, and the agent's instructions say the same; credential-shaped values in page text are redacted.
- Cookie, `Set-Cookie`, authorization, API-key and CSRF header values, credential query parameters and credential form fields are hidden — in what the agent reads and in the inspector. They never leave the main process.
- The agent opens only http, https, file and about:blank addresses; `javascript:`, `data:`, `chrome:` and the like are refused. Credential files (`.env`, keys, `.ssh`…) are refused however a page gets there — opened, linked or redirected to — and Roar's own profiles do not load them at all.
- These wait for your approval (the dialog names the action, the page and why): submitting a form, typing into a password, payment or one-time-code field, pressing Enter in a form field, uploading files to a site, activating a button whose label says it deletes, pays, sends, publishes or similar, accepting a page's confirm or prompt, and running JavaScript on a site outside this computer. Through the **Roar extension** (your own browser profile), every action on a site outside this computer, every new site the agent opens, and every site the extension has not granted wait too. **Approve every browser action** in Settings → Browser makes every action that changes a page wait, on any site. Pages on this computer (a dev server, a local file) in Roar's own profiles are the agent's workbench and are not held. A denial is reported to the agent, which is told not to retry; an unanswered request is declined after two minutes.
- When a page asks the person to **sign in or complete a bot check**, the agent stops: it is told not to fill credentials or solve challenges, the pane shows that Roar is waiting, and the agent continues when you say the browser is ready.
- In Roar's embedded profiles, pages get no camera, microphone, location or notification permissions, popups open as tabs, and a download asks you where to save it. Your own browser keeps its own settings for these.

As with `web_fetch`, an agent can send a site data in an address it opens; the approvals above guard actions, not every request a page makes. Choose a profile accordingly: Roar's own or the private profile for untrusted sites, your Chrome only for what needs your real sign-ins.

## The network environment

Roar captures, inspects and changes the network traffic of this machine, so you and the agent see what Roar's browser, other applications and the agent itself send. Everything is local: there is no cloud service, the engine's control channel is a named pipe or Unix socket only the signed-in account can open, and captured data stays in the app data folder. **Ctrl+Shift+N** opens the Network panel, as does the toolbar button; its header shows *Capturing* or *Stopped*, how traffic is being captured, and any error, and its tabs are *Flows*, *Rules*, *Paused*, *Capture*, *Packets* and *Setup*. Capture is off until you start it from the panel or **Settings → Network**.

**One engine.** Every capture, rule, breakpoint and sent request runs in Roar's network engine, `roar-prowl` — a Go program built from `native/prowl/` and shipped inside the app. It runs in one of two ways:

- **The network helper** — the engine installed once per machine as a service (a Windows service, a macOS LaunchDaemon, a systemd unit) with the administrator prompt from **Setup**. It starts idle and does nothing until capture is enabled. It is what makes *transparent* interception possible: a TUN device and a route set take every application's traffic — TCP and UDP, including applications that ignore the system proxy — while LAN broadcast, DHCP, mDNS, link-local and multicast stay direct. Its own upstream sockets are bound to the machine's real network interface, so it never intercepts itself and a full-tunnel VPN keeps carrying traffic.
- **The per-account engine** — the same binary started by Roar under your account whenever the helper is not installed or cannot serve. It serves *proxy mode* only (a tunnel needs the helper's privilege) and stops with capture. It cannot outlive Roar: its standard input is Roar's lifeline, so it shuts down even if Roar crashes.

*Capture mode* in Settings → Network is **Auto** (transparent through the helper, otherwise proxy mode with a visible notice), **Transparent** (the helper or nothing — never a silent downgrade) or **Proxy** (the proxy listener on `127.0.0.1`, port 8899 by default). If the engine serving capture goes away, capture moves to the per-account engine once; if that fails too, the environment says so and stops claiming to capture.

**What is captured.** HTTP/1.1, HTTP/2 and HTTP/3 are decrypted in both directions — downstream and to the server — with WebSocket (over HTTP/1.1, HTTP/2 and HTTP/3) and SSE recorded message by message. QUIC from a client that trusts Roar's leaf by its SPKI pin is terminated; Roar's embedded browser does not (Chromium will not accept a private leaf for QUIC without a force flag Roar does not set), and neither does your own browser through the extension, so their QUIC — like any other application's — is recorded as metadata (version, connection IDs, visible server name, bytes, timing, process) and is never blocked or forced to fall back. DNS on port 53 is recorded with its answers and can be answered by rules. Other TCP and UDP is relayed and recorded with its endpoints and byte counts; server-first protocols (SSH, SMTP) are relayed at once. Each flow keeps the method, address (credential-shaped query values hidden), status, duration, byte counts, protocol, transport, how far it could be inspected (*decrypted*, *metadata only* or *passthrough*), and — attributed natively by the engine — the process: pid, name, path, account and, on Windows and macOS, the publisher whose signature the executable carries. Encrypted Client Hello, client certificates and certificate pinning are diagnosed and relayed blind: Roar never claims a decryption that is impossible and never bypasses a pin.

**Bodies** are kept up to the limit in Settings → Network (2 MB by default, 16 MB at most). A larger body is forwarded whole; only its first bytes are stored, marked truncated, and the rest can be read by byte range. Headers and bodies are held in owner-only files.

**Who goes through it.** In transparent mode, everything on the machine. In proxy mode, *Roar's browser profile uses the proxy* (on by default) routes the integrated browser and matches each request to its tab, and *System proxy* (off by default) points other applications at the listener while capture runs — the Windows registry, each `networksetup` service on macOS, GNOME's proxy settings on Linux — and restores the previous settings when capture stops or Roar quits. Transparent mode turns the system proxy off for the same reason, so QUIC is not disabled by an explicit proxy.

**Trust.** Roar keeps its certificate authority's private key in the app, owner-only; the engine asks for each leaf over its authenticated channel. Roar's own browser and the Chrome it starts trust the authority without setup. Other applications need it trusted: **Setup** installs it machine-wide through the helper (the Windows LocalMachine Root store, the macOS System keychain, the Linux system CA store), or **Install trust** in Settings → Network adds it for your account only. **Remove trust** takes out only Roar's authority. Firefox keeps its own store and is not modified.

**Live capture and packets.** With *Live capture* on, the helper writes pcapng while it intercepts — both directions of every tunnel packet, the upstream leg its own sockets carry, or, in *device* mode, the physical interfaces and loopback through WinDivert, BPF or AF_PACKET — with each packet's flow, direction and process in the file's own comments. Files rotate by size or time and are pruned by the retention limits. The *Capture* tab lists them and reads packets in a hex/ASCII view joined to their flows; every flow names the capture file that was recording when it started. pcap and pcapng files from elsewhere are imported in the *Packets* tab (TCP, UDP, DNS and QUIC) and correlated with flows.

**Sessions, history and export.** Each start begins a session. Flows are kept across restarts within the limits in Settings → Network (5,000 flows, 512 MB of bodies and 20 sessions by default), oldest pruned first. An older history is copied aside before Roar upgrades its format. Any session can be exported as HAR 1.2 with credential-shaped values hidden.

**Rules.** Rules are ordered, enabled per rule, and run at the request or response stage. A rule matches on method, address (glob or `/regex/`), host, a header's presence or value, response status, body text, or protocol (including HTTP/3, QUIC, TCP, UDP and DNS). It can set or remove a header, rewrite the address, redirect, block, answer with a mock, delay, replace the body, pause at a breakpoint, pass a host through undecrypted, or block, answer or redirect a DNS name; `stop` ends the stage for a matching exchange. Every flow records which rules matched and why, including the conditions that did not. The whole rule set is versioned: every change writes a snapshot (the newest 50 are kept), any snapshot can be restored, and a draft can be validated before it is saved. The agent uses the same store.

**Breakpoints.** A breakpoint rule holds a request or response for editing: headers and body can be changed before it continues, or it can be dropped. Held flows expire after two minutes, and at most 100 wait at once.

**Sending requests.** `network_send` and the panel's send and replay run in the engine, which applies the rules, decides the destination and the credentials, and puts the request on the wire. A same-origin replay is sent exactly as captured. Sending captured credentials to another origin needs an explicit choice — `preserve` (with a justification and your approval), `omit` or `replace` — and Roar never strips a credential on its own. Private, loopback, link-local, cloud-metadata and reserved destinations need your approval unless allowlisted; the host is resolved once, every address is checked, the connection is pinned to it, and it is checked again just before connecting. Redirects are not followed unless asked, and each hop is decided on its own. With no window to ask, a send that needs approval is refused.

**The agent's tools.** With *The agent may use the network tools* on (the default), the agent has nine tools: `network_status`, `network_capture`, `network_flows`, `network_body`, `network_send`, `network_compare`, `network_rules`, `network_breakpoints` and `network_packets`. `network_capture` starts and stops capture and live packet capture, begins and ends sessions, exports HAR and clears flows; the others read flows (filtered by protocol, transport, source, process or capture file), retrieve body ranges, send and replay requests, compare flows, and manage rules, breakpoints and packets. They are bounded so capture data does not flood its context: 50 flows by default (200 at most), 4 KB of a body by default (64 KB at most) with byte ranges for the rest, and at most 20 messages and 30 trace entries per flow. Destructive actions require `confirm: true`. Everything the tools return passes the same redaction as the UI.

**What is hidden.** Header values named under *Hidden headers* in Settings → Network (by default `authorization`, `cookie`, `set-cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`, `x-csrf-token`, `x-xsrf-token`) are replaced before a flow reaches the window, the agent or an export, and credential-shaped values in bodies — including WebSocket and SSE messages — are hidden while *Hide credential values in bodies* is on. Masking is display-only; the engine forwards the original request. Nothing captured is uploaded anywhere.

## Web search and research

The web tools run in the main process over Chromium's network stack, so they use the system proxy and certificate store. Everything is free and needs no API key.

| `web_search` source | Backend |
|---|---|
| `web` (default) | The built-in SearXNG service (see below); otherwise [Mwmbl](https://mwmbl.org), a free, open-source, non-commercial web index. DuckDuckGo instant answers are added on the first page. |
| `news` | The SearXNG news category; otherwise Bing News RSS |
| `wikipedia` | The MediaWiki search API of the chosen language's Wikipedia |
| `github` | GitHub repository search (set `GITHUB_TOKEN` or `GH_TOKEN` for a higher rate limit) |
| `stackoverflow` | Stack Exchange API |
| `hackernews` | Hacker News search (Algolia) |
| `arxiv` | arXiv API (requests are spaced three seconds apart, as arXiv asks) |

Domain filters, recency and paging are passed to each backend where it supports them, and applied to the results afterwards in every case. If SearXNG fails or finds nothing, the search falls back to the built-in source and says so.

### Built-in search service

Roar ships its own [SearXNG](https://github.com/searxng/searxng) instance, so aggregated results from dozens of engines work out of the box — no Docker, no Python install, no account. It is the default (`Settings → General → Web search results → Built-in`).

- **Self-contained bundle**: a pinned SearXNG commit (`resources/searxng/app`), a pinned CPython runtime (`resources/searxng/python`) and hash-locked Python wheels (`resources/searxng/site`). Nothing is downloaded or installed on the customer's machine. The unpacked bundle is about 165 MB; the installer compresses it.
- **Private by construction**: the service binds to `127.0.0.1` on a fresh ephemeral port each launch, with the rate limiter, metrics and public-instance features off, image proxying off, and a generated HMAC secret. The secret (`search/secret.key`) and the generated `settings.yml` that embeds it are written owner-only, and their folder is owner-only as well. Only Roar talks to it.
- **Supervised lifecycle**: the app starts it in the background and the agent picks it up as soon as it is ready; if it is still starting (or unavailable) the agent uses the fallback sources and tells the model why. A runner protocol reports real readiness (not a guessed timeout), `/healthz` is polled every 15 s (three misses restart it), and crashes restart with exponential backoff capped at 30 s. The child exits on its own if the parent dies (stdin EOF watchdog), so no orphaned servers survive a crash or an update.
- **One instance**: a single-instance lock means one service per user session. Restart it from **Settings → General → Built-in search service → Restart**, and verify it with **Test** (a real query against real engines).
- **Platforms**: Windows x64, macOS (Apple silicon and Intel) and Linux (x64 and arm64) are supported. The bundle is prepared on the platform it ships for, because pip resolves environment markers against the running interpreter.
- **Mutable state** lives with the rest of your data in the app data folder under `search/`: generated `settings.yml`, the secret, `limiter.toml`, and the SQLite caches. It is recreated if deleted.
- **Licensing**: SearXNG is AGPL-3.0. Its complete corresponding source and license are shipped in `resources/searxng/app`; `resources/searxng/NOTICE.md` lists every bundled component and its license. SearXNG runs as a separate process, not linked into Roar.

**Building from source.** The bundle is generated, not checked in. Run `npm run search:prepare` once (the `dist` scripts do it automatically); it downloads only checksum-pinned artifacts and installs them into `resources/searxng`. The bundle records the SearXNG commit, Python runtime and `requirements.lock` hash in `manifest.json`, and is rebuilt automatically when any of them changes (`--force` rebuilds regardless). `npm run search:check` validates an existing bundle. Requires Node 22+ and a system `tar`.

**Using an external instance instead.** Choose **External** and enter the address of a SearXNG you run yourself. Its JSON output must be enabled in `settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

For example, with Docker: `docker run -d -p 8888:8080 -v ./searxng:/etc/searxng searxng/searxng`. Add `json` to the generated `searxng/settings.yml`, restart the container, and use `http://localhost:8888`.

**Overrides** (tests, portable installs, deployments): `ROAR_SEARXNG_URL` points every search at an explicit instance and keeps the built-in process stopped; it wins over the setting. `ROAR_SEARXNG_HOME` points the service at a bundle outside the app.

**Troubleshooting.** Status and error text are shown in **Settings → General**. If it says the bundle is missing, run `npm run search:prepare`. If it is running but **Test** reports no results, the machine's network or a filtering proxy is likely blocking the engines; searching still works through the built-in fallback sources.

Page content is processed with [Readability](https://github.com/mozilla/readability) (Firefox Reader View) for the main text, [Turndown](https://github.com/mixmark-io/turndown) with GFM tables for Markdown, [cheerio](https://cheerio.js.org) for parsing, charset detection and CSS selectors, and [unpdf](https://github.com/unjs/unpdf) (pdf.js) for PDFs. Fetched pages are cached for 15 minutes, so paging through a long page or reading a crawled page makes no new request. Binary responses fetched without `save_to` are written to the system temp folder under `roar-downloads`.

Tables survive the conversion even when they are irregular: merged cells (`rowspan`/`colspan`) are expanded so their content stays in every cell they cover, a cell's paragraphs, lists, line breaks and code are preserved (a code block becomes inline code, one span per line, since a fence cannot survive a pipe-table cell), a table nested in a cell is folded into that cell as compact text, and a table inside a list item or blockquote stays inside it instead of breaking out to the left margin. The plain-text format keeps tabs and empty cells. Absurd spans and pathologically wide grids are bounded, degrading to flattened text rather than exhausting memory.

The tools talk to the network through Electron's `net.request`, not `net.fetch`: both share Chromium's proxy, certificate and cookie handling, but only `net.request` reports each redirect hop and the final URL (and `net.fetch` with `redirect: "manual"` throws in Electron).

## Static analysis (reverse engineering)

The **Analyze** button runs purely static analysis — it reads a file's structure and never executes it. It is for legitimate uses: understanding your own or open-source code, compatibility work, debugging, defensive malware triage, and CTF practice.

- **Binaries** (PE / ELF / Mach-O): format, architecture, subsystem, sections, imported libraries and symbols, extracted ASCII/UTF-16 strings, Shannon entropy (flagging likely packing), and SHA-256. Suspicious import combinations (e.g. process-injection APIs) are surfaced for review.
- **Source projects**: a bounded digest — file tree, language breakdown, and excerpts of central files.
- **Explain with AI** sends the structured report (never the raw bytes) to the model for an explanation.

## Long sessions: context folding and recap

**Context folding.** When a branch's next request would reach 512K tokens (or 80% of a smaller window the model reports), Roar folds its oldest turns into a running summary before the reply is requested. Nothing is deleted: every original message stays in the chat and on disk, the transcript above the composer keeps showing it, and the model reads a `<folded-context>` summary appended to the system prompt in place of those messages. The model's whole context is always available to it:

- In agent mode the model is offered two tools over the folded originals. `unfold_context` returns a span in full — numbered, paged with `offset`/`limit`, and bounded in characters per call. `search_context` searches every folded message, including tool calls and their results, with plain text or a regular expression and snippets around each match. A folded text attachment's content is kept with its message; images and PDFs stay the named files they are.
- Folded messages are not sent as messages, so provider role rules stay valid; folding a turn always keeps the kept thread starting on a user message.
- The recent window (at least six messages and roughly 35% of the threshold) is never folded, so the current exchange stays verbatim.
- A fold is extended as the chat grows instead of stacking new summaries: one running summary per branch, scoped to the branch that contains every message it covers.
- Summaries are written by the chat's model in bounded parts, in parallel, then merged. If the model fails, a deterministic digest of the originals stands in, so compaction never blocks a reply.
- Usage reported by the provider is trusted only for a single-request reply made after the newest fold; agent replies sum several requests, so estimates are used instead.
- The transcript shows a banner above the early messages: *N earlier messages are summarized for the model* — expandable to read the exact summary the model gets.

Folding works between turns. Within one long agent reply, the oldest tool results are cleared instead (see *How the agent works with its context*): both write down what changed in the conversation, so later requests stay consistent.

**Session recap.** After a turn finishes (or the session goes idle for a moment, such as when a chat is opened), the model that answered writes a single line — at most 120 characters — describing what the session is about and where it stands, shown above the composer. It is generated once per finished turn and never while a reply is streaming; reopening a chat or restarting the app does not write a second recap for the same turn. Both features are on by default under **Settings → General** (*Compact long chats*, *Session recap*).

## Session backups and recovery

Roar backs its sessions up automatically. After a chat changes, a copy of its file is taken into `backups/conversations/` — about a minute later at most, and no more often than every five minutes per chat — named with the time and the SHA-256 of its contents. A copy is verified against that name (hash, JSON, schema) before it is trusted; up to ten verified copies per chat are kept, none past thirty days or past 200 MB per chat (1 GB in all), oldest pruned first. Quitting takes one last copy of everything changed, and deleting a chat removes its backups with it.

On the next launch, a session file that is missing, truncated, zero-filled, unreadable, or no longer a readable session is preserved exactly as it lies — never overwritten, never deleted — and the newest backup that passes its integrity check is written in its place. The restored session carries a banner above the transcript saying it was restored from a backup, when that backup was made, that messages and agent work made after it may be missing, and where the damaged original was kept; it stays until dismissed, and is remembered with the session. A notice also names every session restored this way, and every one that could not be restored — with no usable backup the damaged original is still kept, and the notice says where.

## Features

- Streaming responses with reasoning shown separately. This covers Anthropic thinking, OpenAI-style `reasoning_content`, Gemini thoughts, and `<think>` tags from open models.
- Per-chat reasoning effort, mapped to each protocol: Anthropic `output_config.effort` (limited to the levels the model reports), OpenAI `reasoning_effort`, Gemini thinking budgets.
- Branching conversations. Editing a prompt or regenerating a reply creates a branch you can switch between; regenerate with a different model.
- Attachments: images, PDFs and text files via picker, drag and drop, or paste. Very long pastes become a file automatically.
- Markdown with syntax highlighting, tables, task lists and LaTeX. Dollar amounts are not mistaken for math.
- Live HTML/SVG preview in an isolated sandbox. Previews can run scripts but cannot reach the app.
- Personas (reusable system prompts), a per-chat system prompt, temperature, top-p and max tokens.
- Automatic chat titles, full-text search, pinning, renaming, Markdown/JSON export, JSON import.
- Automatic session backups: integrity-checked, rotating copies per chat, and startup recovery that preserves a damaged session file, restores the newest good backup, and says plainly what was restored and what may be missing.
- Automatic context folding at 512K tokens (originals kept; the agent can unfold or search them) and a one-line session recap after each turn.
- Agent work you can follow and undo: a live step checklist and activity list, a diff for every file a reply changed with keep/undo per file and undo per hunk, line comments sent back to the agent, and a dialog approving each destructive command.
- An integrated browser with tabs, device emulation, console and network inspection, Design Mode (element selection mapped to source, live CSS experiments, screenshot annotation) and browser tools for the agent, in Roar's own profile, a private one, or your own Chrome.
- A local network environment on its own engine (`roar-prowl`): transparent, system-wide interception through a per-machine helper or proxy mode without one, decrypted HTTP/1.1, HTTP/2 and HTTP/3, QUIC, DNS and raw TCP/UDP flows with native process attribution, live pcapng capture joined to flows, ordered rules with explainable traces and versions, breakpoints, a guarded `network_send`, and nine `network_*` tools the agent operates.
- Two workbenches (Agents and Editor) with tiled sessions, resizable panes and an arrangement restored on every launch.
- A private codebase index per workspace: hybrid search by meaning, words, symbols and paths with file and line provenance, kept current as files change, with local embeddings by default.
- Project instructions from `AGENTS.md` and `.roar/rules`, read fresh for every request, applied by folder, file pattern or on request in a fixed precedence, and shown under each reply.
- Durable agent memory per project: nine `memory_*` tools to read, write, edit, organize, index and archive notes for later conversations, with a generated `MEMORY.md` index and a bounded folder outside the workspace boundary (see *Permissions and control*).
- Command palette (Ctrl+K), a keyboard shortcut for every workbench action, light and dark themes, five accent colours, adjustable text size.
- Token usage, latency and tokens-per-second for every reply.

## Security model

- Requests run in the main process, so API keys never reach the UI and there are no CORS limits. The UI runs sandboxed with context isolation and a strict Content-Security-Policy.
- Every IPC call is validated against a schema and accepted only from the app's own window.
- Remote images in model output are not loaded, so a response cannot leak conversation data through an image URL. Links open in your browser.
- For a provider with no key, Anthropic requests carry no credential. Roar never falls back to credentials found on the machine.
- Logs never contain keys or message content. For agent tool calls they record the tool, outcome, duration and size only.
- The agent runs with your permissions but not unchecked: file writes stay inside the chat's workspace by default, credential files are refused to every tool in every mode, credential-shaped values in command output are redacted, and destructive commands wait for your approval (see *Permissions and control*). These are enforced in the main process, before the tool runs.
- Tool results the agent saved and its memory stay in the app data folder, in folders created owner-only; nothing is uploaded anywhere except as part of the conversation sent to the chat's own provider. The agent's memory is the one deliberate exception to the workspace boundary, and it is bounded on its own terms: names are relative Markdown paths that cannot leave the folder, symbolic links out of it are refused, every write is atomic, and the folder is limited to 256 KB per file, 500 files and 4 MB in all. The `memory_*` tools are the only way in — `write_file` and `edit_file` still refuse it.
- Codebase indexes are stored per workspace in owner-only folders of the app data folder. They never hold credential files or credential-shaped values, and by default the embedding model runs on this computer; code is sent to a provider for embeddings only when you choose one in Settings → Codebase. Indexes are only built for folders you opened, never for the home folder or a drive root, and symbolic links out of a workspace are not followed.
- The integrated browser runs pages in their own sandboxed sessions, apart from the app's, with no access to Roar or its bridge. Page content reaches the agent marked as untrusted, credential headers and fields never leave the main process, credential files are refused in the browser too, sensitive browser actions wait for your approval, and the agent sees only the tabs Roar opened (see *The browser*). Roar connects only to a browser on this computer, and only after that browser allows it.
- The network engine's control channel admits only the signed-in account (and, in a signed release, only Roar's signed executable); its proxy listener is loopback only; the helper starts idle and fails open — routes restored, interception stopped — when Roar's channel goes silent, the default route disappears or the machine sleeps. Captured headers and bodies are stored in owner-only files, header values you name and credential-shaped body values are hidden before anything reaches the UI or the agent, history is bounded and pruned, and the system proxy is restored when capture stops or Roar quits. Certificate pinning is reported as a diagnostic, never bypassed.
- Verification logs and screenshots open from a reply only when the file, with links resolved, is inside the agent's own output folder. Browser probes load pages in a separate in-memory session, never the app's own.

## Development

Requires Node.js 22.12 or later.

```sh
npm install
npm run search:prepare   # assemble the bundled SearXNG service (once; also run by the dist scripts)
npm run dev              # run with hot reload
npm run typecheck
npm test                 # unit tests (adapters run against a local mock of all three APIs)
npm run test:e2e         # builds, then drives the real app end to end
npm run test:network     # drives Electron's real network stack and the network engine's proxy against real traffic
npm run test:integration # builds the real prowl daemon and drives it over a real control channel
npm run test:security    # the daemon refuses unauthenticated and unsigned control-channel peers
npm run test:packaged    # the packaged daemon CLI: version, doctor --json, doctor --fix
npm run test:send-security # the network_send boundary, enforced by the real engine
npm run test:http3       # real Chrome and Roar's browser over HTTP/3 through transparent interception (administrator)
npm run test:exfiltration # an injected agent with nobody at the screen tries to leak credentials; every attempt refused
npm run test:dataplane   # the helper's tunnel, routes, relays, attribution and fail-open under real privilege (ROAR_E2E_ALLOW_PRIVILEGED=1)
npm run test:live-capture # live pcapng from the tunnel and the devices, joined to flows (ROAR_E2E_ALLOW_PRIVILEGED=1)
npm run test:transparent # real Chromium through transparent mode (ROAR_E2E_ALLOW_PRIVILEGED=1)
npm run test:netmon      # the network-change matrix: interface switch, VPN up and down, suspend and resume, default-route loss
npm run test:network-ui  # builds, then drives the Network panel's Setup and Settings → Network in the real app with the per-account engine
npm run test:browser     # builds, then drives the integrated browser end to end (also part of test:e2e)
npm run test:onboarding  # builds, then drives first-launch onboarding end to end (also part of test:e2e)
npm run test:splash      # builds, then checks the startup splash window and its hand-off to the app (also part of test:e2e)
npm run search:check     # validate the assembled search bundle
npm run embeddings:prepare  # download the pinned embedding model (once; also run by the dist scripts and test:e2e)
npm run embeddings:check    # validate the embedding bundle
npm run dist             # Windows installer in dist/ (dist:mac, dist:linux for other platforms)
```

`npm test` covers agent memory end to end — a folder per scope, the generated index staying current, archiving instead of deleting, names that cannot leave the folder, symbolic links, the size limits, and the file tools still refusing it — and the codebase index end to end — exclusions and privacy, incremental updates and deletions, restart recovery, a damaged database, stopping and resuming, retrieval and provenance, embedding failures and their fallback, a 5,000-file repository, live file events — and project instructions: discovery, precedence, scoping, reload, invalid files, and the agent loop with instructions changing mid-reply. Tests that run the bundled embedding model are skipped until `npm run embeddings:prepare` has been run. It also includes integration tests that start the bundled SearXNG service and run real searches against its engines; they are skipped when the bundle has not been prepared. `npm run test:e2e` also waits for the service to start, restarts it from the settings screen, and asserts the whole app produces no errors in the main-process log. `npm run test:backup` (also part of `test:e2e`) drives the whole backup-and-recovery pipeline end to end: it waits for the scheduled sweep, kills the app outright, damages a session file on disk or deletes it, relaunches, and checks the session was restored from its verified backup with the damaged original preserved and a banner saying the session is not the original — and, for a session damaged before any backup existed, that it is reported and kept rather than discarded. `npm run test:network` exercises Chromium's transport for real — redirect chains (same- and cross-origin), TLS trust and rejection of expired and self-signed certificates, every supported HTTP method, gzip decoding, status passthrough, a streaming download to disk, timeouts, refused connections, DNS failures, and a `web_fetch` redirect through the same client the agent uses. It then runs the network engine's proxy inside the app (the per-account engine, as on a machine without the helper), with an isolated Chromium session routed through it and a local server behind it: an HTTP request captured with headers and bodies (including byte ranges), request and response rules applied and explained, a mock answered without contacting the server, HTTPS decrypted with Roar's certificate trusted by Chromium, send and replay recorded as flows, HAR export, and the proxy port released on stop.

The browser is covered at three levels. Unit tests check the approval rules, masking, the DevTools protocol client, the tab's console and network bookkeeping, the accessibility outline and source lookup against a scripted session. `tests/unit/browser-chrome.test.ts` drives a real Chrome over the DevTools protocol — the same path as attaching to your own browser — against a local fixture site, together with the agent's browser tools and their approvals; it is skipped when no Chrome, Edge or Chromium is installed. `npm run test:browser` drives the app: the embedded page placed over the pane and hidden under dialogs, the inspector, Design Mode with source lookup and CSS experiments, annotation, the agent's tools and approvals through the mock provider, device emulation, docking, tabs restored after a relaunch, and Chrome started with a Roar profile (run headless through the test-only `ROAR_E2E_CHROME_ARGS`) mirrored into the pane, with a click on the mirror reaching the page.

To run the end-to-end suite against a packaged build, set `ROAR_E2E_EXE`, for example `ROAR_E2E_EXE=dist/win-unpacked/Roar.exe`.

## Data

Everything is stored locally in the app data folder (shown in **Settings → Data**):

- `config.json`: settings, providers and personas, and whether first-launch onboarding was completed or skipped, and when.
- `secrets.json`: encrypted keys and headers.
- `conversations/`: one file per chat.
- `backups/conversations/`: the automatic per-chat copies described in *Session backups and recovery*.
- `attachments/`
- `search/`: the built-in search service's generated settings, secret and caches. Deleting it resets the service; it is recreated on the next launch.
- `agent/outputs/`: per chat, complete tool results that were too long to show the model in full or were cleared from its context, previous versions of files the agent changed, and files moved out of the workspace when their creation was undone (`undone/`). Removed with the chat.
- `agent/memory/`: the agent's memory folders, one per project plus `general` for chats outside projects. Each holds its topic files and the generated `MEMORY.md`, and `archive/` holds files removed with `memory_delete` (kept rather than deleted, pruned oldest-first past 4 MB). Memory is kept when chats or projects are deleted; deleting the folder starts the agent with nothing remembered in that scope.
- `index/`: one folder per indexed workspace (`index.db`, a SQLite database of the manifest, chunks, symbols and embeddings, and `root.json` naming the folder). Derived data: deleting it only means the folder is indexed again. Settings → Codebase lists and deletes them.
- `agent/verification/`: the last check results of each project, keyed by the exact state they describe, so a later reply starting from that state has a baseline. Verification logs and screenshots live with each chat under `agent/outputs/<chat>/verification/`.
- `browser/`: the open tabs and history of Roar's browser profile (`session.json`, `history.json`), screenshots taken for annotation (`captures/`). The embedded profile's cookies and storage live in Electron's `Partitions/roar-browser`; *Clear browsing data* in Settings → Browser deletes them with the history. The agent's screenshots are kept with each chat under `agent/outputs/<chat>/browser/`.
- `bridge.json` and `bridge/`: what *Roar in Chrome* uses. `bridge.json` names the local pipe Roar listens on and the token its native-messaging host presents; `bridge/` holds the staged host binary, the staged extension (what *Load unpacked* points at), and the native-messaging manifest the browsers' registration names.
- `network/`: the certificate authority (`ca/`), captured flows (`flows/`, a SQLite database with body files), rule versions (`rules/`), imported packet captures (`packets/`), the live-capture index (`captures/`), the per-account engine's state (`engine/`), and HAR and packet exports (`exports/`). Created owner-only; nothing captured leaves the computer. The helper's own state and live capture files are in its machine-wide folder (`%ProgramData%\Roar\prowl`, `/Library/Application Support/Roar/prowl`, `/var/lib/roar-prowl`).
- `logs/`

To relocate the data folder, set `ROAR_USER_DATA`.
