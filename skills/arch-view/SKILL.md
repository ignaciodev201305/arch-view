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

The default path is the current directory; project subdirectories are also accepted. The cache may be stale: verify the relevant paths and relationships in the actual files before modifying them.
