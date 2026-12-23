---
name: arch-view-cache
description: Create and incrementally update ArchView's local architecture cache without external LLM calls. Use this skill when the user asks to create, review, or update the cached architecture, or when arch-view reports that the cache is stale.
---

# ArchView Cache Maintenance

The coding agent performs the architectural analysis. ArchView only provides deterministic operations: scanning, snapshots, local symbol indexing, diffs, impact analysis, validation, Mermaid compilation, and transactional persistence. Do not use LLM providers, API keys, or network calls.

## Rules

- Work on the current project only; do not switch projects or touch another project's cache.
- `ARCHVIEW_DB_PATH` selects the database. For tests, always use a temporary database and temporary projects; never write to the user's real cache.
- `arch-view` and MCP are read-only. Do not add MCP write tools.
- Do not update automatically after a normal query. Update only when requested by the user or at the end of a task if agreed.
- Preserve existing IDs, unaffected components, chat history, memory, and custom instructions.
- Never invent relationships. Read only the relevant files and verify paths and evidence against real source code.

## Mandatory Workflow

1. Run `arch-view-cli cache status [path]` and keep its `review` JSON token.
2. If `status` is `fresh` and there are no invalidated artifacts to review, stop without writing.
3. If `status` is `none`, analyze the project and create the full graph.
4. If `baselineRequired` is `true`, the cache is legacy: perform an initial review. No reliable file-level diff exists until the baseline is established.
5. If `status` is `stale`, run `cache diff`; query `arch-view-cli component <id> [path]` for affected components and read only their relevant files/evidence.
6. Decide whether there is real architectural impact. Purely internal changes may keep the existing graph and update only the snapshot after verification.
7. Build a small `patch` when sufficient; use a full `graph` when changes are broad or global structure shifts.
8. Run `cache validate` without writing. Fix all errors.
9. Submit `cache create` or `cache update` with the exact same `review` token. On conflict, do not retry blindly: re-run `status`/`diff` and review again.
10. Verify with `cache status`, `arch-view-cli map ... --format json`, and `arch-view-cli health ... --format json`.

## Commands

```bash
arch-view-cli cache status [path]
arch-view-cli cache diff [path]
arch-view-cli cache validate [path] --input FILE|- [--mermaid] [--graph]
arch-view-cli cache create [path] --input FILE|-
arch-view-cli cache update [path] --input FILE|-
```

`path` may be the project root or a subdirectory. Maintenance output is JSON; `cache` errors are also emitted as JSON on stderr with a non-zero exit code. `--input -` reads stdin. Maximum input size is 8 MiB.

### Symbol index for feature search

The CLI maintains the local symbol index during authorized cache writes. Keep the normal review workflow. Index entries are derived from eligible source files, including those outside the graph. Use `arch-view-cli locate "<symbol>" [path] --format json` after an update to spot-check a changed definition and confirm that old locations have disappeared. Verify the path and line in the source. Do not add a graph node for every function or mark an architectural change as snapshot-only to refresh symbols.

### status

Reports `exists`, `status` (`fresh|stale|none`), `updatedAt`, `generation`, previous/current fingerprints (`treeHash`, `contentHash`, `scanHash`), `snapshotAvailable`, `baselineRequired`, `changeSummary`, artifact counts, and `review`.

- `treeHash` preserves the legacy algorithm (path, size, and mtime in seconds) for backward compatibility.
- `contentHash` detects real content changes even when size and mtime do not change.
- `scanHash` includes content, size, and nanosecond mtime to detect changes during analysis.
- `review` is an optimistic concurrency token, not a credential. Pass it verbatim on write; do not edit it.

If the database does not exist, `status` returns `none` using an in-memory empty schema and does not create the file. `diff` and `validate` against a missing database do not create it either: `diff` reports no cache and `validate` validates a new graph in memory.

### diff

Returns bounded `added`, `modified`, `deleted`, `renamed`, and `unchangedPaths` lists; total counts (`totalAdded`, etc.); `truncated`; potentially affected components and neighbors; incoming/outgoing relationships; `evidencePaths`; subsystems; wikis/flows; and `recommendedMode` (`patch`, `full`, or `snapshot`). It never returns source code or the full graph.

Renames are detected only when hash and size have an unambiguous one-to-one match. Duplicates are treated as add/delete. Impact detection is conservative: also inspect imports and indirect references in code.

### validate

Accepts a bare `ArchitectureGraph` or a `SaveRequest`. Never modifies SQLite. Returns `valid`, `errors`, `warnings`, counts, and optionally `mermaidCode`/`graph`.

The schema matches the existing contract: `explanation`, `groups`, `nodes`, `edges`; IDs `^[a-z][a-z0-9_]*$`; shapes `box|database|queue|document|circle|hexagon`; styles `solid|dashed`; nullable `groupId`, `path`, and `evidencePath`. Limits: explanation 10–2000 chars, 15 groups, 60 nodes, 100 edges, label 1–96, summary 1–600, edge label ≤80. All paths must exist in the current scan and not be excluded; group/node references must exist and IDs must be unique.

## Write Formats

### Create with a full graph

First get `review` from `status` and analyze the project. Then:

```json
{
  "graph": {
    "explanation": "Architectural overview of at least 10 characters",
    "groups": [{"id": "core", "label": "Core"}],
    "nodes": [
      {"id": "api", "label": "API", "groupId": "core", "shape": "box", "path": "src/api.rs", "summary": "HTTP entrypoint"}
    ],
    "edges": []
  },
  "review": { "...": "exact copy of status.review" },
  "model": "coding-agent",
  "sourcePaths": ["src/api.rs"]
}
```

`cache create` never overwrites an existing cache. A bare `ArchitectureGraph` is accepted for `validate`, while `create` requires `review`. Unknown fields or keys in `SaveRequest`, `GraphPatch`, or `ArchitectureGraph` are strictly rejected (never ignored or allowed to advance the snapshot). Any explicit `sourcePaths` must exist in the current scan and not be excluded.

### Incremental update with patch

```json
{
  "patch": {
    "explanation": "Optional updated global explanation",
    "groups": {"upsert": [], "remove": []},
    "nodes": {
      "upsert": [
        {"id": "api", "label": "API", "groupId": "core", "shape": "box", "path": "src/api.rs", "summary": "Updated HTTP entrypoint"}
      ],
      "remove": []
    },
    "edges": {
      "upsert": [
        {"from": "api", "to": "db", "label": "reads", "style": "solid", "evidencePath": "src/api.rs"}
      ],
      "remove": [{"from": "old", "to": "db", "label": "optional"}]
    }
  },
  "review": { "...": "exact copy of diff.review or status.review" }
}
```

`upsert` preserves unmentioned items. Node/group identity is `id`; edge identity is `(from, to, label)`. Omitting `remove.label` deletes all edges between those endpoints. Remove stale references in the same patch. Empty, ambiguous, or no-op patches are rejected; to confirm no architectural changes, use explicit `snapshotOnly: true` (or `"mode": "snapshot"`).

### Protecting existing IDs (`removeIds`)

In both `patch` and full `graph` (`cache update`), any existing node or group ID that is intentionally removed must be explicitly listed in `removeIds` to prevent accidental drops or renames:

```json
{
  "patch": {
    "nodes": { "remove": ["legacy_worker"] }
  },
  "removeIds": {
    "nodes": ["legacy_worker"],
    "groups": []
  },
  "review": { "...": "current token" }
}
```

Do not use a patch to rename an ID without explicit review: keep the ID and update `path`, or declare the removal in `removeIds`.

### Updated full graph

Use the same format as creation with `cache update`. Appropriate when `recommendedMode` is `full`, changes are extensive, or an incremental patch is not reliable. Avoid full rewrites for small changes.

### Snapshot-only (no architectural impact)

After reading and verifying that changes do not alter components, groups, relationships, evidence, or explanations:

```json
{
  "snapshotOnly": true,
  "review": { "...": "current token" }
}
```

Preserves the graph and advances generation/snapshot. Never use this mode to hide real architectural changes.

### Legacy cache without snapshot

Perform a full initial review. Submit either a reviewed full graph with `cache update`, or preserve the existing graph after verifying it:

```json
{
  "snapshotOnly": true,
  "baselineReviewed": true,
  "review": { "...": "current token" }
}
```

`baselineReviewed` is an agent attestation, not automatic proof that analysis occurred. Do not set it without reviewing. When establishing a baseline for a legacy cache without a snapshot, obsolete or unverified wikis and flows remain marked as invalidated.

## Wikis and Flows

`diff.artifacts` lists `wiki:<groupId>` and `flow:<flowKey>` with `potentiallyAffected`, `invalidated`, `contentHash`, and `updatedAt`.

- Unaffected artifacts are preserved and receive the new content fingerprint.
- Potentially affected artifacts are marked `invalidated: true` without deleting their content.
- If you reviewed an artifact that was not already obsolete and it remains valid, include its key in `artifacts.preserve`. Already-obsolete artifacts or those with missing evidence/groups cannot be forced fresh via `preserve`.
- To invalidate an artifact even if automatic analysis did not flag it, include its key in `artifacts.invalidate`.

```json
{
  "snapshotOnly": true,
  "review": { "...": "current token" },
  "artifacts": {
    "preserve": ["wiki:core"],
    "invalidate": ["flow:login"]
  }
}
```

Do not list the same key in both `preserve` and `invalidate`. The desktop app displays obsolete status and lets the user regenerate later; this skill does not regenerate wikis/flows with an LLM.

## Security and Concurrency

Writes run inside `BEGIN IMMEDIATE`, re-scanning and re-checking the base row, base graph, artifacts, and project fingerprints inside the transaction. Graph, generation, snapshot, and artifact reviews commit or roll back atomically. An invalid graph, a concurrent file edit, or another writer using the same token triggers a conflict and leaves the previous cache intact.

Scanning reuses `.gitignore`/`.ignore`, ignored directories, sensitive-file exclusions, managed directories, and symlink confinement. Snapshots store only relative path, size, `mtimeNs`, and SHA-256—never source content. Works with or without Git.

## Limitations

- Impact analysis is a deterministic guide, not full semantic analysis: verify imports and indirect effects in source code.
- `diff` bounds per-kind file lists (200) and `unchangedPaths` (100), while preserving exact totals and computing impact across all changed paths.
- No MCP write operations exist in this version.
- Artifact invalidation does not regenerate wikis or flows; regeneration uses the existing desktop workflow or a later explicit review.
- When changes exceed heuristic thresholds (`>25` files or `>30` affected components), full regeneration is recommended; the agent may choose it earlier if incremental review is unreliable.
