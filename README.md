# FREECODE

Your terminal coding agent. Local-first, agentic RAG for your files, plus an OpenCode-style coding workspace — plan in [plan.md](plan.md), architecture decisions in [ARCHITECTURE.md](ARCHITECTURE.md).

## Install (npm, macOS / Linux / Windows)

```bash
npm install -g freecode
freecode
```

That is the whole setup: the package brings its own Bun runtime (as an optional npm
dependency), starts the local API on a free port, and opens the TUI in the directory
you ran it from. If your platform blocks the bundled binary, install
[Bun](https://bun.sh) once (`curl -fsSL https://bun.sh/install | bash`, or
`npm install -g bun`) and rerun `freecode`.

```bash
freecode                 # start the agent in the current directory
npx freecode             # run without a global install
freecode update          # update to the latest release
freecode update --check  # check for an update without installing
freecode serve           # API only, for development
freecode doctor          # show platform, Bun and package paths
freecode --version
```

**No key needed to start.** FREECODE ships ready to use for free: a fresh install
defaults to Pollinations (keyless, free tier), every bundled skill (image generation,
web cloning, reverse engineering, CTF, reviews, heavy projects, …) is auto-installed
on first launch, and `/image <prompt>` generates free AI images with no API key. Type
`/connect` to paste a provider key (OpenCode Zen, Gemini, Groq, FreeModel, Claude,
OpenAI, OpenRouter, Ollama and more), then `/models` if you want a different model.
No Postgres/Docker is needed for the coding agent; the RAG knowledge-base features
still use Postgres when you configure one.

## Updating

Inside the TUI run **`/update`** (or `freecode update` from the shell):

- Git checkout (dev): `git pull --ff-only` from `origin`, re-installing dependencies
  when the manifest changed.
- npm / bun global install: `npm install -g freecode@latest` (or `bun add -g`).
- Restart FREECODE afterwards; bundled skills refresh on the next launch.

`/update --check` only reports whether a newer version is available.

## Layout (frontend / backend separated)

```
packages/server   backend: Postgres, ingestion, RAG, agent, Groq, REST + WebSocket API, CLI
packages/tui      frontend: OpenTUI terminal app — talks to the backend only over HTTP/WS
compose.yaml      local PostgreSQL 16 + pgvector
```

The TUI cannot touch the database; all state flows through the API server (`packages/server`).

## Requirements (from source)

- [Bun](https://bun.sh) (the npm package installs it for you)
- Node 18+ only for the tiny `freecode` launcher
- Docker (for Postgres), or any Postgres 16/18 with the `pgvector` extension — only needed for the RAG knowledge-base commands
- Any supported provider key via `/connect` — or none: the default keyless provider works out of the box

## Quickstart

```bash
cp .env.example .env          # add GROQ_API_KEY
docker compose up -d          # start Postgres + pgvector
bun install
bun run init ./your/data      # create + index a knowledge base
bun run dev                   # backend on http://localhost:4876
bun run dev:tui               # TUI frontend in another terminal
```

`bun run dev:tui` launches the terminal coding client in the directory you ran it from (like opencode), including subfolders that have no `package.json` of their own. It reuses the API on port 4876 when `bun run dev` is already running, otherwise it starts one on a free port. Set `FREECODE_CODING_WORKSPACE` to point it elsewhere.
The old browser/canvas demo is available as `bun run dev:web`.

`FREECODE_DB_URL` defaults to `postgres://freecode:freecode@localhost:15432/freecode` (matches compose.yaml).
Without Docker, point `FREECODE_DB_URL` at any Postgres with pgvector and run `bun run migrate`.

When a project has a **Postgres 18 + pgvector** toolchain locally, `freecode` runs directly against it too.

## CLI

```
bun run init <dir>      init + index a knowledge base (incremental, idempotent)
bun run status [dir]    documents/chunks/job status
bun run list            list knowledge bases
bun run reindex [dir]   rescan + rebuild changed/deleted files
bun run search <query>  one-shot hybrid retrieval, no LLM
bun run migrate         apply schema
bun run serve           start the API server only
```

## Coding agent mode (FREECODE)

The default `dev:tui` client is **FREECODE**, an OpenCode-style terminal coding agent rooted at a
workspace (defaults to the directory you launched it from, or `FREECODE_CODING_WORKSPACE`). It opens on a splash screen with
an `Ask anything…` prompt; type `/` to browse commands, `tab` to switch agents, and `ctrl+p` to
open the command palette from anywhere.

```bash
bun run dev                       # API server (required)
bun run dev:tui                   # FREECODE frontend, cwd is the workspace
```

The agent can plan with `todo_write`, search with `glob`/`grep`, read/write/edit files,
run any shell command (`bash`) to install, build, test and use git, fetch web docs,
open files/folders in Finder or Explorer (`open_path`), inspect attached images,
drive a real browser to study a site before recreating it, and call configured
MCP tools. Freebuff-style tools are also available: `read_files`, `list_directory`,
`code_search`, `find_files`, `read_subtree`, `str_replace`, `apply_patch`,
`propose_str_replace`, `propose_write_file`, `create_plan`, `write_todos`, `read_url`,
`read_docs`, `run_terminal_command`, `think_deeply`, `ask_user`, `suggest_followups`,
plus the web tools `browser_agent` (one-call browser sub-agent) and `spawn_agents`
(up to 10 read-only sub-agents running in parallel on independent pieces of work),
`clone_site` (offline archive of a page, only when explicitly asked),
`generate_image` (free Perchance api-gen images saved to the workspace — heroes,
backgrounds, logos, anime/3D art, video frames; batch via `prompts[]`), and
`jobs` (list/log/kill commands started with `bash {background:true}`).

### MCP servers (remote + local, one-call add)

Add any MCP server — remote Streamable-HTTP endpoints and local stdio processes —
and it connects immediately, appears in `/mcps` and the sidebar, and its tools are
usable from the next step with no restart:

```text
/mcp add forge-mcp https://forgegui.com/mcp <token>     remote (token stored in ~/.config/freecode/coding/.forge-mcp-token, 0600)
/mcp add forge-mcp --url https://forgegui.com/mcp --token <token>
/mcp add fs npx -y @modelcontextprotocol/server-filesystem /path   local stdio
/mcp test forge-mcp     re-verify + reconnect
/mcp rm forge-mcp       remove
```

Or just ask the agent ("forge-mcp add kar do") — it calls the built-in `mcp` tool
once (`{action:"add", name, url, token}` or `command`+`args`), which verifies the
endpoint (MCP initialize + tools/list), saves config to
`~/.config/freecode/coding/mcp.json`, connects, and reports the tool list. Hand-edited
configs are picked up automatically on the next `/mcps` open. CLI works too:
`freecode mcp add <name> --url <endpoint> [--token <token>]`.

## Token-lean mode & image generation

Every model step re-sends the system prompt, tool specs and history, so FREECODE keeps
that fixed cost low by default: a compact system prompt, short tool descriptions
(pure alias tools are hidden from the advertised specs but still callable), tool specs
slimmed + profiled per turn (browser/security tool groups are only advertised when the
request signals that work — coding turns carry ~14k chars of specs instead of ~21k),
cached per turn instead of rebuilt every step, and counted against the history budget.
Compaction is persisted (summaries replace the slimmed slice in the saved session, so
the summarizer never re-runs on the same slice), old history is slimmed deterministically
each step (old tool results trimmed, old tool-call arguments — often whole file
contents — collapsed to path stubs; files on disk stay the source of truth). The per-turn
history budget is 160k chars
(`FREECODE_CODING_CONTEXT_CHARS`), steps capped at 100
(`FREECODE_CODING_MAX_STEPS`), tool output at 6000 chars
(`FREECODE_CODING_TOOL_OUTPUT_CHARS`) — raise them only for giant repos. Each finished
turn ends with `⏱ Completed in 2m 05s · N tool steps · ~Xk tokens` in the transcript,
and the TUI tokens notice shows the elapsed time too. Two quality gates ride along:
a **verification loop** — if a turn changed code files but ran no bash check since the
last change, the runtime nudges the agent to verify (or explicitly say none exists)
before finishing; and **prompt caching** on Anthropic backends (system + tool
definitions marked ephemeral-cacheable, so Claude turns re-read the stable prefix at
cache prices instead of full price every step). Studied from the OpenCode v2 sources
and adopted: **tiered fuzzy edits** (exact → typographic-quote/dash normalized →
whitespace-insensitive line match, plus already-applied detection), a **doom-loop
guard** (identical repeated tool calls warn at 3× and stop the turn at 5× instead of
burning tokens), **post-edit auto-formatting** (project prettier runs on just-edited
code files when configured+installed; `FREECODE_NO_AUTOFORMAT=1` opts out), and a
**context meter** — provider-advertised context windows are captured from `/models`,
shown as `ctx %` in the status bar, and cap the history budget on small-window models.

Images the work needs — website heroes/backgrounds/logos/illustrations, anime or 3D
artwork, characters, or frames for a video — are generated, not hotlinked or drawn as
code placeholders: the `generate_image` tool drives Perchance for free (no key, no LLM
tokens for pixels) through two backends. Primary is the vendored
[perchance-api](https://github.com/afrozthalam/perchance-api) repo
(`packages/server/python/perchance-api/`): a local server with a persistent off-screen
Chrome driving the real generator page and its 106 style presets; its Python deps
auto-install into `~/.config/freecode/coding/perchance-venv` on first use (needs
system Chrome; `FREECODE_PERCHANCE_NO_INSTALL=1` opts out). Fallback is a Playwright
embed-iframe harness (`packages/server/python/perchance_gen.py`). Styles (anime, 3d,
photorealistic, cinematic, pixel, oil, watercolor, comic, fantasy, sci-fi, cyberpunk,
minimalist, logo, background) are inferred from the prompt or given explicitly and
mapped to each backend's own style system; shapes are landscape/portrait/square. One
call can batch up to 6 prompts (e.g. lemo-opuscar ✦ styles that need an image
generator: batch the frames in a single call), and only saved paths come back — never
image data, so pixels cost zero tokens. Transient gateway errors (429 capacity,
Bad Gateway 502/503/504/524, network drops) retry automatically with exponential
backoff for up to 30 minutes and across the provider failover chain
(`FREECODE_PROVIDER_RETRY_WAIT_MS`, `FREECODE_PROVIDER_MAX_RETRIES`); daily-quota
refusals still fail fast. Esc cancels immediately.

## Power tools

- **Unbounded work**: `bash` runs anything — installs, compilers, nmap, ffuf, gdb,
  radare2, pwntools, python. Foreground commands stop at 10 minutes, so servers,
  fuzzers, crawls and scans start with `background:true` and are read with `jobs`;
  the job keeps running while the agent continues, and its log lives in
  `.freecode/jobs/<id>.log`.
- **Site recreation**: the agent studies the rendered page (browser pane, DOM
  snapshot, screenshots, computed styles) and rebuilds it from scratch in your
  stack — it does not crawl or mirror the site. `clone_site` is only for an
  explicit "save an offline archive" request.
- **Playbooks**: every bundled skill (`.agents/skills/`: `image-generation`,
  `ctf`, `pentest`, `reverse-engineering`, `web-clone`, `heavy-projects` and more) is
  auto-installed into `~/.config/freecode/coding/skills/` on first launch, so
  they work in every workspace with no setup. `/skills` lists them and `/mcps`
  shows MCP servers + skills together; `/skill <name>` loads one for the next
  message and `/skill install <name>` re-installs a bundled playbook.
Every action goes through permission rules. Agents map to modes: **Build** (default approvals),
**Plan** (read-only), **Auto** (accept all) and **Pentest** (full-power security testing: `sudo` and
all non-denied tools run without prompts; destructive system deny rules stay active).

```
/agents             switch agent (Build / Plan / Auto / Pentest)
/pentest [tools]    Pentest agent + skill (authorised targets only); 'tools' inventories Parrot/OSINT binaries
/agent-browser      in-app browser pane ([url|cut|restore|width|zoom|hide|focus|close])
/attach <path>      attach an image or file to the next message
/connect            connect a provider: search, API key, model picker
/detach             clear attachments
/debug              connection, model, session and tool info
/diff               git diff viewer for the workspace
/editor             open the workspace in your editor
/exit               exit the app
/help               full command list
/image <prompt>     generate a free AI image in the workspace
/init               create AGENTS.md from the project
/mcps               MCP servers + installed skills in one list
/mcp add|test|rm    manage MCP servers from the prompt
/models             browse and switch models
/model ID           set a model directly
/new                start a new session
/redo               re-apply the last undone turn
/sessions           saved sessions
/resume [ID]        resume a saved session
/skills             browse and load agent skills
/skill NAME|clear   load a skill into the next message
/skill install NAME install a bundled playbook for every workspace
/theme [NAME]       preview and switch color themes
/undo               revert the last turn and its file changes
/clear              clear the conversation
/compact            context compaction info
/context            injected AGENTS.md / CLAUDE.md / tree
/permissions        show allow / ask / deny rules
/status             server, session and agent status
/todos              current plan
/tools              list the agent's tools
/update [--check]   update FREECODE to the latest version
/workspace [PATH]   show or change the workspace
```

`/undo` restores the files an agent turn changed and drops that turn from the transcript;
`/redo` re-applies it. Snapshots are stored with the session under
`~/.config/freecode/coding/sessions/`.

Assistant replies render as Markdown — headings, lists, tables, fenced code and links — while the
agent works. Bold key words show in the theme accent, inline code and links are highlighted, and
tables use a grid. Running commands stream their output live with a braille spinner, the active tool
and elapsed seconds; file writes and edits show compact `+`/`-` diff lines. Overlay loads (`/models`,
`/sessions`, `/diff`, `/mcps`, `/context`) also show a spinner. Press `esc` to interrupt.

Menus (`/models`, `/sessions`, `/agents`, `/skills`, `/theme` and the rest) open as a compact
centered box with an inline search field instead of a full-screen list. Type to filter, `↑`/`↓` to
move, `enter` to pick, `esc` to close. `/theme` previews each palette as you move through the list
and applies it on `enter`; the choice is saved to `~/.config/freecode/coding/tui.json`. Sixteen
themes ship, including `opencode`, `nord`, `one-dark`, `rosepine`, `synthwave84` and `system`.

Drag the mouse across any text to select it; the selection is copied to the clipboard automatically
(OSC 52 plus `pbcopy`/`clip`/`wl-copy`/`xclip`, so it also works over SSH). Press `↑` in an empty
prompt to recall earlier prompts and `↓` to come back toward the newest one.

Skills are Markdown playbooks loaded for one message at a time. Drop `SKILL.md` files in
`<workspace>/.agents/skills/<name>/`, `<workspace>/.freecode/skills/<name>/` or
`~/.config/freecode/coding/skills/<name>/` with optional `name` / `description` frontmatter, then
pick one with `/skills` or `/skill <name>`. The selected skill is shown above the prompt and is
attached to the next message only. All bundled playbooks are pre-installed in the global
folder on startup; `/skill install <name>` re-installs one; `/mcps` lists skills next to
MCP servers, and a skill the agent writes appears there immediately.

### Pentesting (Parrot OS, Kali, Linux, macOS, Windows)

Run `/pentest` to switch to the Pentest agent and load the `pentest` playbook. `/pentest tools`
scans the machine and shows which Parrot/Kali security binaries are installed (nmap, Metasploit,
sqlmap, ffuf, gobuster, nikto, nuclei, hydra, hashcat, john, aircrack-ng, impacket, bloodhound,
binwalk, radare2, ghidra, wireshark, tcpdump and more), with the apt package for each missing tool.
The agent also has a `security_tools` tool for the same inventory. Use it only on targets you own
or are explicitly authorised to test; scans and fuzzers should run as background jobs with rate limits.

## Publishing a FREECODE update

The package name `freecode` is configured in `package.json` (bin `freecode`).
To ship an update so every installed copy can pick it up with `/update`:

1. Bump `version` in `package.json` and the `VERSION` fallback stays in sync automatically.
2. Run `npm login` once and `npm publish` (or push a version bump to `master`; the
   GitHub workflow at `.github/workflows/publish.yml` publishes automatically when
   `NPM_TOKEN` is set in the repository secrets).
3. Users run `/update` (or `freecode update`) and restart. Git-checkout users get
   `git pull --ff-only`; npm/bun users get `npm install -g freecode@latest`.

When an action needs approval, press `y`, `a`, or `n`/`esc`. `y` allows the action
once; `a` allows it and remembers it permanently, so the same tool is never asked
about again. Deny rules still win.
Rules live in `~/.config/freecode/coding/permissions.json` and support compact patterns
such as `Bash(npm run test:*)`, `Write(src/**)`, `Read(*)`. `plan` mode is strictly
read-only; `acceptAll` auto-approves.

FREECODE has **full filesystem access by default**: file tools accept absolute paths outside the
workspace, so the agent can read and write the Desktop, Downloads, dotfiles and other projects.
Set `FREECODE_CODING_FULL_ACCESS=0` to confine file tools to the workspace again; the per-turn
undo snapshots follow the same setting.

Project instructions in `AGENTS.md` / `CLAUDE.md` are injected into the agent's context,
along with the repository tree, package scripts, dependencies, README excerpt and git status.
Coding sessions are stored under `~/.config/freecode/coding/sessions/` and survive restarts.

Images and files are attached by dragging a file into the terminal, pasting its path/image, or
`/attach <path>`; `esc` clears and `ctrl+x` removes the last. Images go to a vision-capable model
and the agent switches automatically when the selected model cannot read them; text/code files are
read into the message, and binaries stay as an absolute path the agent can open itself. Clean chips
above the composer show the name and size. `/connect` marks vision providers, so Gemini, Claude or
OpenAI can be set up in one dialog when no vision model is available.

For site/domain or screenshot recreation, the agent uses `web_search`, `web_fetch`, the browser pane
(snapshot/screenshots/computed styles) and vision to study the reference before writing original
code. It does not crawl the site; `clone_site` is reserved for explicit offline archives.
Screenshots are saved under `.freecode-research/`.

### In-app browser pane

The browser the agent drives for real web work (bookings, logins, checkouts,
research) is shown *inside* FREECODE, on the right of the chat — no separate Chrome
window. The pane mirrors that same page over the DevTools protocol and reshapes
the page viewport to the pane, so one page pixel is one pane cell. The user can
click, scroll and type in it. Start and stop it with:

```
/agent-browser              show the pane (starts the browser if needed)
/agent-browser https://…    open that URL in the pane
/agent-browser browse|text|image   pick the view (browse is the default)
/agent-browser width half|wide|full  pane width (full hides the chat)
/agent-browser zoom auto|fit|natural  page size: your browser's own, or the pane's
/agent-browser cut|restore  fold the pane into a strip / bring it back
/agent-browser hide         hide the pane, keep the browser and cookies
/agent-browser close        close the browser process
ctrl+o                      show the pane, or move focus into / out of it
ctrl+b                      cut the pane to a strip and back
esc                         leave the pane and return to the prompt
```

A fresh browser opens `https://duckduckgo.com/` instead of `about:blank`, so the
pane is usable immediately (search, any site you type). Google is deliberately
not the start page: it answers headless Chrome with an "unusual traffic" CAPTCHA
that a text-only pane cannot solve. Override the start page with
`FREECODE_BROWSER_HOME`.

The pane follows the tab the browser is showing. Browser tasks open, switch and
close tabs, so when the agent moves on, the pane re-attaches to the new tab
instead of leaving an empty page behind. If the site still answers with an
anti-bot page (Google, Cloudflare), the pane says so above the page instead of
showing a blank white screen.

The pane has three views.

**Browse** (the default) works like [Browsh](https://github.com/browsh-org/browsh):
the pane forces the page into one monospace grid and places every character the
page laid out at its own cell, so sidebars, columns, buttons and the page's own
colours all survive while the glyphs stay real, sharp terminal text. Pictures
become shaded blocks, form fields get a tinted box, and clicking a field focuses
it — type once the pane has focus. The page is sampled about once a second, so
the view stays live without repainting every frame.

**Text** is the reader: the page body reflowed into one column, headings in
orange, links in cyan, plus numbered form fields — `alt+1`…`alt+9` focus a field,
typing goes to it, `tab` moves on, `enter` submits the form or activates the
focused link/button.

**Image** streams raw screencast frames and is only worth using on a kitty/sixel
terminal; everywhere else it is the blurry block preview.

The pane also opens by itself whenever the agent starts browser work, and it
stays out of the way otherwise. When a task needs the user's account, the agent
opens the sign-in page and asks; the user signs in inside the pane (passwords and
OTPs never reach the agent), then presses `y` to let the work continue in the
same session. Cookies persist in
`~/.config/freecode/coding/automation-browser-profile/`, so later runs are
already signed in.

The automation browser is headless by default because the pane is its window.
Set `FREECODE_BROWSER_HEADLESS=0` to also open a real Chrome window (useful when
a site refuses headless sign-in). The browse and text views need no terminal
graphics at all; only the image view uses them.

Broad work is fan-out work. `spawn_agents` runs up to 10 read-only sub-agents at
once — one per file, package, area or research question — each with its own small
context, and returns a compact report per agent; the main agent then writes the
code or answer once. A sub-agent whose piece splits further can nest one more
level (up to 4 children), and the whole turn is capped at 24 agents, so nested
fan-out cannot run away with the quota. Sub-agents cannot edit files, so parallel
agents never fight over the same file.

Whole web jobs go to `browser_agent`. For anything with two or more browser
steps the agent hands the job to a small browser sub-agent that runs its own
tight loop — tiny context, page observation after each batch, all known steps in
one call — and returns the outcome. That is what keeps an upload-and-submit flow
fast instead of a full model round trip per click. Independent read/search tool
calls in a turn also run in parallel.

Repeat browser work is one call, not twenty. The agent can run many known steps
in a single `browser action=batch` round trip (five file inputs = five steps in
one call), and it stores the field map it worked out for a page with
`browser action=recipe value=save` in
`~/.config/freecode/coding/browser-recipes.json`. Opening that URL later prints
the saved steps, and `value=run` replays them; `value=list` / `value=forget`
inspect or drop entries. Steps use durable CSS selectors, never `@e` snapshot
refs.

If you say "use my browser", the agent calls `browser action=my_browser`. It
attaches to your own Chrome when one is running with a debugging port (checked
on 9222/9223/9225, or set `FREECODE_BROWSER_CDP=http://127.0.0.1:9222`), using
your tabs, cookies and logins — it never closes that Chrome. Chrome 136+ ignores
`--remote-debugging-port` for its default profile, so if nothing is listening a
visible Chrome window with the automation profile opens instead and the agent
tells you to sign in there. `value=reset` returns to the pane's headless browser.

Attaching leaves your window alone. The pane never overrides the device metrics
of a browser it borrowed, so your page keeps your window's size and layout; it is
mapped proportionally onto the pane's cells instead (the header says
`your chrome`). `/agent-browser zoom fit` opts into the crisp pane-sized grid,
and `zoom auto` (the default) means natural for your Chrome and fit for the
agent's own browser.

FreeLLM API models appear in `/models` with a `free:` prefix when
`FREECODE_FREE_LLM_BASE_URL` / `FREECODE_FREE_LLM_KEY` are set in `.env`.

## TUI keys

```
enter send / run command    shift+enter newline    esc close / interrupt / deny
tab agent switcher          ctrl+p command palette   ctrl+l clear   ctrl+c quit
ctrl+o browser pane         ctrl+b cut browser pane  ↑ / ↓ recall prompts
drag select to copy
approval: y allow once      a allow always          n deny
```

## Embeddings

`FREECODE_EMBEDDING=hash` (default, offline dev embedder) or `local`
(transformers.js MiniLM; requires `bun add @huggingface/transformers` in packages/server).
Schema dimension is 384 for both.

## Tests

```bash
bun run test        # chunker, RRF fusion, embeddings, CSV, fingerprinting
bun run typecheck   # both packages
```

## Not yet implemented (tracked in ARCHITECTURE.md open decisions)

run_shell / run_python / DuckDB tools, PDF OCR (plain-text PDFs work via pdf-parse), local reranking model.
