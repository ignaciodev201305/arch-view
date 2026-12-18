---
name: arch-view
description: Consulta la arquitectura cacheada de un proyecto antes de explorar su código.
---

Before reading many files, query the local cache with `arch-view-cli` from the project. If needed, set `ARCHVIEW_DB_PATH` to the path of `cache.db`.

- `arch-view-cli projects`: lists projects and available content.
- `arch-view-cli map [path]`: shows the map and connections; use `--format mermaid` or `--format json` for other formats.
- `arch-view-cli component <query> [path]`: searches by path, ID, or name and shows connections and evidence.
- `arch-view-cli wiki [group] [path]`: lists subsystems with a wiki or queries one by its ID.
- `arch-view-cli flows [key] [path]`: lists flows or shows their participants and steps; add `--format mermaid` for the diagram.
- `arch-view-cli health [path] [--format markdown|json] [--god-threshold N]`: deterministic structural health report from the cached graph (no LLM): circular dependencies (strongly connected components), god modules by coupling degree (`fan_in + fan_out`, default threshold 10), and orphan nodes, plus totals and any stale-cache warning. Call it before refactoring or when auditing structural debt, and again after regenerating the cache to compare. The MCP `arch_health` tool (`project_path`, optional `format` and `god_threshold`) returns the same report.

The default path is the current directory; project subdirectories are also accepted. The cache may be stale: verify the relevant paths and relationships in the actual files before modifying them.
