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
- **Coding-agent integration (`arch-view-cli`, MCP, and Skills)**: Rust binary on top of the SQLite cache (`~/.local/share/diagram-projects/cache.db`) exposing read-only queries (`projects`, `map`, `component`, `locate`, `wiki`, `flows`, `health`) and deterministic cache maintenance (`cache status/diff/validate/create/update`). The JSON-RPC 2.0 MCP server over `stdio` (`arch-view-cli mcp`) remains read-only with seven tools, including `arch_health` and `arch_locate`. Separate skills cover [architecture queries](skills/arch-view/SKILL.md) and [agent-driven incremental cache maintenance](skills/arch-view-cache/SKILL.md), with no external LLM calls required for maintenance.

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
arch-view-cli locate "export PNG" . --limit 5
arch-view-cli locate save_png_file . --format json
arch-view-cli locate save_png_file . --live   # bounded live-code fallback (opt-in)
arch-view-cli wiki [group_id] .
arch-view-cli flows [flow_key] . [--format markdown|mermaid]
arch-view-cli health [path] [--format markdown|json] [--god-threshold N]
arch-view-cli cache status [path]
arch-view-cli cache diff [path]
arch-view-cli cache validate [path] --input graph.json [--mermaid] [--graph]
arch-view-cli cache create [path] --input request.json
arch-view-cli cache update [path] --input request.json
arch-view-cli mcp    # read-only JSON-RPC 2.0 MCP server over stdio (7 tools)
```

Use `locate` to find a feature by keywords or symbol. It ranks matches across names, paths, summaries, groups, connections and indexed definitions, including files outside the main graph. Use `component` to inspect a known node and its neighbors. The read-only MCP tool `arch_locate` accepts `project_path`, `query`, optional `format` (Markdown or JSON), `limit` and `live_fallback`. Verify candidate lines in the source before editing. JSON reports also carry structured cache freshness (`cacheStatus`, `baselineRequired`, `changedFiles`) and a per-result `source`/`verification`, so a stale cache is never mistaken for the live code.

The local symbol index is maintained on cache writes. Older caches can still return graph matches. The extractor recognizes common declarations in Rust, TypeScript/JavaScript (including JSX and TSX) and Python. It indexes up to 5,000 definitions per file and skips files larger than 1 MiB. `locate` returns up to 20 candidates by default, with a maximum of 100. Queries never update the cache. With `--live` (or `live_fallback: true`), `locate` additionally extracts symbols from the current code under explicit caps (200 files / 4 MiB read), reading files changed since the last snapshot first and then files whose path matches the query, and marks them with `source: "live"`. Live reports carry `liveScanTruncated`, `liveFilesScanned` and `liveFilesSkipped`; when the scan hits a cap, `liveScanTruncated` is `true` and the warning states that live results are not exhaustive — narrow the query or update the cache instead of concluding absence. An empty cached result means "not mapped", not "does not exist".

To have your coding agents use the CLI automatically, link the included skill:

```bash
ln -s "$(pwd)/skills/arch-view" ~/.agents/skills/arch-view
ln -s "$(pwd)/skills/arch-view-cache" ~/.agents/skills/arch-view-cache
```

### Agent-created and incremental caches

The coding agent performs the architectural analysis; ArchView supplies deterministic scanning, per-file SHA-256 snapshots, bounded diffs, graph validation, Mermaid generation, and transactional SQLite writes. It does not call an LLM or read provider credentials for these commands.

```bash
# 1. Inspect state and save the returned review token.
arch-view-cli cache status . > /tmp/arch-status.json

# 2a. For a new cache, analyze the project and submit a full ArchitectureGraph
# wrapped with the exact review token (see skills/arch-view-cache/SKILL.md).
arch-view-cli cache validate . --input graph.json --mermaid
arch-view-cli cache create . --input create-request.json

# 2b. For an existing cache, inspect only the relevant impact.
arch-view-cli cache diff . > /tmp/arch-diff.json
arch-view-cli component api .

# 3. Validate and persist a small patch, a complete reviewed graph, or
# snapshotOnly after verifying that changes have no architectural impact.
arch-view-cli cache validate . --input update-request.json
arch-view-cli cache update . --input update-request.json
arch-view-cli cache status .
arch-view-cli health . --format json
```

`create` never overwrites an existing cache. `update` accepts `graph`, `patch`, or an explicit `snapshotOnly` / `mode: "snapshot"`; unknown fields, no-op patches, and unreviewed removals of existing node/group IDs (declare intentional removals in `removeIds`) are rejected without mutating SQLite. Every write requires the exact `review` returned by `status`/`diff`. The write re-scans inside `BEGIN IMMEDIATE` and rejects project edits or concurrent cache/artifact changes instead of overwriting them. Graph, generation, snapshot, and artifact invalidations commit or roll back together.

Snapshots store relative path, size, nanosecond mtime, and content SHA-256—never source text—and reuse `.gitignore`, sensitive-file, managed-directory, and symlink protections. They work with or without Git. `treeHash` remains legacy-compatible; `contentHash` detects real content edits and `scanHash` protects the review. Existing caches remain readable: `baselineRequired: true` means an initial `$arch-view-cache` review is needed before incremental diffs.

Wikis and flows are selectively marked invalidated, not deleted, and obsolete artifacts are flagged in `wiki` / `flows` CLI and MCP outputs without breaking Markdown or Mermaid formats. Unaffected or explicitly reviewed valid artifacts can be preserved with `artifacts.preserve` (already-obsolete or missing-evidence artifacts cannot be forced fresh); see the maintenance skill for `patch`, `removeIds`, `snapshotOnly`, `baselineReviewed`, input/output schemas, and limitations. MCP remains read-only in this version.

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

skills/
├── arch-view/SKILL.md       # Read-only architecture queries
└── arch-view-cache/SKILL.md # Agent-driven cache creation/incremental updates

src-tauri/src/
├── lib.rs                   # Tauri commands and backend entry point
├── main.rs
├── bin/arch_view_cli.rs     # CLI binary + stdio MCP server
├── cache_maintenance.rs     # Snapshots, diff, validation, atomic agent writes
├── arch_query.rs            # Read-only query engine over cache.db
├── mcp.rs                   # JSON-RPC 2.0 MCP server over stdio
├── scanner.rs               # Code scanning and search respecting .gitignore
├── cache.rs                 # SQLite cache, chat history, and compact memory
├── files.rs                 # File access and opening in external editor
└── models.rs                # Rust data models
```

## License

[MIT](LICENSE)
