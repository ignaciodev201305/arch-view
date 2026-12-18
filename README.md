**English | [Español](README.es.md)**

# ArchView (`arch-view`)

**Local and private** desktop app for generating interactive architecture diagrams, sequence flows, and mini-wikis of your local projects — without uploading code to GitHub. Built with **Tauri 2 + React + TypeScript + Rust + Mermaid**.

<!-- ![ArchView Demo](docs/demo.gif) -->

## Key features

- **Root folder explorer**: supports both a container folder with multiple projects and the root of a single project.
- **Deterministic + AI pipeline**: code scanning that respects `.gitignore`, import `SOURCE INDEX`, Zod-validated JSON graph, and deterministic Mermaid compiler (`layout: "elk"`).
- **AI providers and live model search**: supports **Mistral AI** and **OpenRouter** with a real-time search combobox over each provider's available models. API keys are stored locally per provider in `~/.local/share/diagram-projects/.mistral_key` and `~/.local/share/diagram-projects/.openrouter_key` with `0600` permissions; they are never stored in SQLite or in the repository, and all requests go through a Rust proxy without exposing the key to the WebView.
- **Interactive side panel**: project summary, per-project custom instructions, a discreet button to copy structured context to the clipboard, code preview with Shiki, and direct file opening in your editor (`code`, `cursor`, etc.).
- **Drill-down / per-subsystem Mini-Wiki**: sub-diagram plus Markdown documentation cached in SQLite.
- **Sequence Diagram mode ("Trace flow")**: step through the flow of a specific process.
- **Structural health mode**: deterministic diagnosis over the cached graph (no LLM) — circular dependencies via Tarjan strongly connected components, god modules by high coupling degree, and orphan nodes — shown directly on the React Flow canvas with badges and a clickable findings card that focuses each node or cycle group; localized EN/ES.
- **Local agent chat (`src/harness/`)**: **Ask** tab in the right panel with read-only local tools (`search_code`, `read_file`, `get_references`), quick provider/model picker (**Mistral AI** / **OpenRouter**) inside the chat itself, a 3-turn window with compact memory persisted in SQLite, clickable citations to the editor, and a **Trace** drawer with local metrics (tools, latency, files read, redacted secrets, and tokens).
- **Pre-send privacy audit**: `AuditModal` with tabs showing the exact payload and automatic secret redaction (`redactSecrets`). SQLite cache with automatic invalidation via `tree_hash`.
- **Quick search `Ctrl+K`** with automatic zoom to the node, PNG export, and `.mmd` code copy.
- **Coding-agent integration (`arch-view-cli`, MCP, and Skill)**: read-only Rust binary on top of the SQLite cache (`~/.local/share/diagram-projects/cache.db`) exposing CLI subcommands (`projects`, `map`, `component`, `wiki`, `flows`, `health`), a JSON-RPC 2.0 MCP server over `stdio` (`arch-view-cli mcp`) with six tools — including `arch_health` for the same deterministic structural health report (`--god-threshold`, default 10) — and the ready-to-use skill at [`skills/arch-view/SKILL.md`](skills/arch-view/SKILL.md).

## Requirements

- Node.js ≥ 20
- Stable Rust (`rustup`)
- Tauri 2 system libraries

Quick example:

```bash
# Fedora
sudo dnf install webkit2gtk4.1-devel gtk3-devel libappindicator-gtk3-devel librsvg2-devel

# Ubuntu / Debian
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libappindicator3-dev librsvg2-dev
```

## Installation and usage

```bash
npm install
npm run tauri dev    # development
npm run tauri build  # build binary/installer
npm test             # 208 Vitest tests
cd src-tauri && cargo test  # 85 Rust tests
```

## CLI, MCP, and Skill for agents

Build and install the helper binary (no GTK/WebKit dependencies):

```bash
cd src-tauri && cargo build --release --bin arch-view-cli
cp target/release/arch-view-cli ~/.local/bin/arch-view-cli
```

CLI usage (accepts `ARCHVIEW_DB_PATH` to point to another `cache.db`):

```bash
arch-view-cli projects
arch-view-cli map . [--format markdown|mermaid|json]
arch-view-cli component <path_or_name> .
arch-view-cli wiki [group_id] .
arch-view-cli flows [flow_key] . [--format markdown|mermaid]
arch-view-cli health [path] [--format markdown|json] [--god-threshold N]
arch-view-cli mcp    # JSON-RPC 2.0 MCP server over stdio (6 tools, incl. arch_health)
```

To have your coding agents use the CLI automatically, link the included skill:

```bash
ln -s "$(pwd)/skills/arch-view" ~/.agents/skills/arch-view
```

## Project structure

```
src/
├── App.tsx                  # Root component
├── components/              # UI: Sidebar, DiagramCanvas, AuditModal,
│                            #   SettingsModal, QuickSearchModal, CodeDrawer,
│                            #   ProjectSummaryPanel, ProjectChatPanel,
│                            #   SubsystemWikiPanel, SequenceFlowPanel
├── core/                    # Logic: source-index, graph-schema (Zod),
│                            #   mermaid-compiler, mistral-client,
│                            #   sequence-diagram, scoring, agent-context,
│                            #   arch-health, etc.
├── harness/                 # Local mini-agent: runner, tools, types, and compact memory
├── hooks/                   # use-diagram, use-project-chat, use-viewport
└── types.ts

skills/arch-view/
└── SKILL.md                 # Skill for coding agents (arch-view-cli CLI)

src-tauri/src/
├── lib.rs                   # Tauri commands and backend entry point
├── main.rs
├── bin/arch_view_cli.rs     # CLI binary + stdio MCP server
├── arch_query.rs            # Read-only query engine over cache.db
├── mcp.rs                   # JSON-RPC 2.0 MCP server over stdio
├── scanner.rs               # Code scanning and search respecting .gitignore
├── cache.rs                 # SQLite cache, chat history, and compact memory
├── files.rs                 # File access and opening in external editor
└── models.rs                # Rust data models
```

## License

[MIT](LICENSE)
