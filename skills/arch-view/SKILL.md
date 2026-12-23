---
name: arch-view
description: Query cached architecture or locate a feature by keywords, path or symbol before exploring source code. Read-only; use arch-view-cache to create or update the cache.
---

Before reading many files, query the local cache with `arch-view-cli` from the project. If needed, set `ARCHVIEW_DB_PATH` to the path of `cache.db`.

- `arch-view-cli projects`: lists projects and available content.
- `arch-view-cli map [path]`: shows the map and connections; use `--format mermaid` or `--format json` for other formats.
- `arch-view-cli locate "<query>" [path] [--format markdown|json] [--limit N] [--live]`: find where a feature might be implemented. MCP `arch_locate` takes `project_path`, `query`, optional `format`, `limit` and `live_fallback` (default false).
- `arch-view-cli component <query> [path]`: searches cached graph nodes by path, ID, or name and shows connections and evidence. Many files have no node. If the search misses, check local source before concluding a file or behavior is absent.
- `arch-view-cli wiki [group] [path]`: lists subsystems with a wiki or queries one by its ID.
- `arch-view-cli flows [key] [path]`: lists flows or shows their participants and steps; add `--format mermaid` for the diagram.
- `arch-view-cli health [path] [--format markdown|json] [--god-threshold N]`: deterministic structural health report from the cached graph (no LLM): circular dependencies (strongly connected components), god modules by coupling degree (`fan_in + fan_out`, default threshold 10), and orphan nodes, plus totals and any stale-cache warning. Call it before refactoring or when auditing structural debt, and again after regenerating the cache to compare. The MCP `arch_health` tool (`project_path`, optional `format` and `god_threshold`) returns the same report.

The default path is the current directory; project subdirectories are also accepted. The cache may be stale: verify the relevant paths and relationships in the actual files before modifying them.

## Locate a feature

For a specific behavior, start with `locate` using a short phrase such as `"Exportar PNG"`. Inspect the match reasons and the strongest paths. Try a concrete symbol such as `save_png_file` when you know one. For translated labels, follow the translation key to its caller in local source.

The search ranks lexical matches in graph metadata and indexed symbols, including files without a node. The index covers common Rust, TS/JS (including TSX/JSX) and Python declarations. In JSON, check `cacheStatus` (`fresh` / `stale` / `unknown`), `baselineRequired`, `changedFiles`, `symbolIndexAvailable`, `warning` and `truncated` before interpreting a result; with `--live`, also check the scan coverage fields `liveScanTruncated`, `liveFilesScanned` and `liveFilesSkipped`. Markdown always shows a cache status line. A match is a lead. Verify the implementation at the reported line before citing it. Use `component` on a matching node for its neighbors.

Operational contract — never infer absence from the cache:

- If `cacheStatus` is not `fresh`, the symbol index is missing (`symbolIndexAvailable: false`), or the report returns zero matches, search the live code with a bounded scope (targeted paths or symbol names) before concluding that a feature or symbol does not exist. The bounded way is `locate --live` (MCP `live_fallback: true`): it scans the current project under explicit file and byte caps and returns fresh symbols as `source: "live"`, `verification: "verified"`, never writing the cache. It reads files changed since the saved snapshot first, then files whose path matches the query.
- When `--live` reports `liveScanTruncated: true` (`liveFilesScanned` files read, `liveFilesSkipped` left unread), the scan hit its caps and the live results are not exhaustive. Treat them as partial evidence: narrow the query, search the likely paths directly, or update the cache with `$arch-view-cache`; do not conclude that a symbol does not exist from a truncated live scan.
- "Not mapped" is not "does not exist": `locate` only reflects the last saved generation and never updates the cache during queries.
- Stale reports may cite moved lines or deleted files; treat every cached location as a lead to confirm against the current source.
- Each JSON result carries `source` (`cache` or `live`) and `verification`: `verified` (the cached line was re-read from the live file), `stale_line` (the file changed and the line no longer defines the symbol), `missing_file` (the file is gone), or `unverified` (graph results in this phase), with a human-readable `verificationReason` when not verified.

## Trace one operation across a native interface

Skip this step for general repository overviews. When exploring a subsystem before a change, use `map` and `component` to identify any relevant native interface (FFI). If you find one, trace the requested operation across it, or choose one that drives the subsystem's main flow if none was named.

- Follow the caller's import and call site in local source. Look for a matching type declaration (e.g. a Python `.pyi` stub), even if it has no graph node. Treat it as contract evidence only.
- Follow the native module's registration or export to the method that implements the call. Stop there unless the task requires deeper inspection.
- Cite `file:line` for the caller, contract when available, registration and implementation. Mark unresolved links as unverified. A shared name alone cannot establish a call.

## Cache freshness and maintenance

This skill is **read-only**. Do not update the cache during normal architecture queries and do not call providers or API keys.

If a command warns that the cache is stale, or you need to know exactly what changed, tell the user that `$arch-view-cache` can review and update it incrementally. For an explicit maintenance request, use that independent skill rather than adding write behavior here.

For a read-only freshness summary you may run:

```bash
arch-view-cli cache status [path]
arch-view-cli cache diff [path]
```

`status` reports `fresh`, `stale`, or `none`, the current/previous fingerprints, snapshot availability, change summary, affected artifact counts, and the review token used by the maintenance skill. `diff` reports changed files and potentially affected components/relationships/evidence/subsystems without returning all source code or the whole graph.

A legacy cache without a snapshot has `baselineRequired: true`: its existing queries remain usable, but an initial review through `$arch-view-cache` is required before reliable incremental diffs. A stale legacy cache also displays a warning during normal queries.

Wikis and sequence flows can be selectively marked as invalidated after a cache update. Their content is preserved for later regeneration, and `wiki` / `flows` (both CLI and MCP, including Mermaid comments `%% ⚠️`) flag obsolete or invalidated artifacts with a warning. MCP tools remain read-only.
