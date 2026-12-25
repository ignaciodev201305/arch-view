//! Deterministic, agent-driven maintenance of the architectural cache.
//!
//! This module deliberately contains no LLM client and never reads provider
//! credentials.  The coding agent supplies an ArchitectureGraph (or a small
//! patch); this module supplies scanning, snapshots, impact analysis,
//! validation, Mermaid generation and transactional persistence.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::cache;
use crate::models::{CacheGeneration, CacheReview, CachedDiagram, FileEntry, ProjectScan};
use crate::scanner;

const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_UNCHANGED_PATHS: usize = 100;
const MAX_DIFF_PATHS_PER_KIND: usize = 200;
const FULL_REGENERATION_FILE_THRESHOLD: usize = 25;
const FULL_REGENERATION_COMPONENT_THRESHOLD: usize = 30;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn sha256_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn sha256_text(text: &str) -> String {
    sha256_bytes(text.as_bytes())
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![table],
        |row| row.get::<_, i64>(0),
    )
    .map(|value| value != 0)
    .map_err(|e| format!("error comprobando la tabla {table}: {e}"))
}

/// The graph contract mirrors src/core/graph-schema.ts and src/types.ts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchitectureGraph {
    pub explanation: String,
    pub groups: Vec<DiagramGroup>,
    pub nodes: Vec<DiagramNode>,
    pub edges: Vec<DiagramEdge>,
    /// Metadatos de calidad/cobertura que la app persiste junto al grafo
    /// (espeja `quality?` en src/types.ts). Se conserva opaco al validar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagramGroup {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagramNode {
    pub id: String,
    pub label: String,
    pub group_id: Option<String>,
    pub shape: NodeShape,
    pub path: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeShape {
    Box,
    Database,
    Queue,
    Document,
    Circle,
    Hexagon,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagramEdge {
    pub from: String,
    pub to: String,
    pub label: String,
    pub style: EdgeStyle,
    pub evidence_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeStyle {
    Solid,
    Dashed,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactDecisions {
    /// Keys are `wiki:<group_id>` or `flow:<flow_key>`.  Preservation is an
    /// explicit agent attestation that the artifact was reviewed and remains
    /// valid; unaffected artifacts are preserved automatically.
    #[serde(default)]
    pub preserve: Vec<String>,
    #[serde(default)]
    pub invalidate: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    deny_unknown_fields,
    bound(serialize = "T: Serialize", deserialize = "T: Deserialize<'de>")
)]
pub struct PatchCollection<T> {
    #[serde(default)]
    pub upsert: Vec<T>,
    #[serde(default)]
    pub remove: Vec<String>,
}

impl<T> Default for PatchCollection<T> {
    fn default() -> Self {
        Self {
            upsert: Vec::new(),
            remove: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EdgeRemove {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EdgePatchCollection {
    #[serde(default)]
    pub upsert: Vec<DiagramEdge>,
    #[serde(default)]
    pub remove: Vec<EdgeRemove>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphPatch {
    #[serde(default)]
    pub explanation: Option<String>,
    #[serde(default)]
    pub groups: PatchCollection<DiagramGroup>,
    #[serde(default)]
    pub nodes: PatchCollection<DiagramNode>,
    #[serde(default)]
    pub edges: EdgePatchCollection,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveRequest {
    #[serde(default)]
    pub graph: Option<ArchitectureGraph>,
    #[serde(default)]
    pub patch: Option<GraphPatch>,
    #[serde(default)]
    pub review: Option<CacheReview>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub source_paths: Option<Vec<String>>,
    /// `full`, `patch`, or `snapshot`.  Presence of `patch`/`snapshotOnly`
    /// selects the corresponding mode when this field is omitted.
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub snapshot_only: bool,
    /// Required only when establishing a snapshot for a legacy cache without
    /// changing its graph.  It records that the agent performed the initial
    /// full review rather than silently trusting an old tree hash.
    #[serde(default)]
    pub baseline_reviewed: bool,
    #[serde(default)]
    pub artifacts: ArtifactDecisions,
    /// Exactly the existing IDs intentionally removed in this review.
    #[serde(default)]
    pub remove_ids: RemovedIds,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemovedIds {
    #[serde(default)]
    pub nodes: Vec<String>,
    #[serde(default)]
    pub groups: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheOperation {
    Create,
    Update,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSummary {
    pub available: bool,
    pub truncated: bool,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub unchanged: usize,
    pub current_files: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStatusSummary {
    pub wikis: usize,
    pub flows: usize,
    pub invalidated_wikis: usize,
    pub invalidated_flows: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStatusReport {
    pub project_path: String,
    pub exists: bool,
    /// `fresh`, `stale`, or `none`.
    pub status: String,
    pub updated_at: Option<i64>,
    pub generation: Option<i64>,
    pub previous_tree_hash: Option<String>,
    pub current_tree_hash: String,
    pub previous_content_hash: Option<String>,
    pub current_content_hash: String,
    pub previous_scan_hash: Option<String>,
    pub current_scan_hash: String,
    pub snapshot_available: bool,
    pub baseline_required: bool,
    pub change_summary: ChangeSummary,
    pub review: CacheReview,
    pub artifacts: ArtifactStatusSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub size: u64,
    pub mtime_ns: i64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameChange {
    pub from: String,
    pub to: String,
    pub size: u64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChanges {
    /// Total counts are computed before output bounds are applied.
    pub total_added: usize,
    pub total_modified: usize,
    pub total_deleted: usize,
    pub total_renamed: usize,
    pub added: Vec<FileChange>,
    pub modified: Vec<FileChange>,
    pub deleted: Vec<FileChange>,
    pub renamed: Vec<RenameChange>,
    pub truncated: bool,
    pub unchanged_count: usize,
    /// A bounded list keeps diffs useful for agents on large repositories.
    pub unchanged_paths: Vec<String>,
    pub unchanged_truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedComponent {
    pub id: String,
    pub label: String,
    pub group_id: Option<String>,
    pub shape: NodeShape,
    pub path: Option<String>,
    pub summary: String,
    /// `direct`, `neighbor`, or `graph-change`.
    pub impact: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedEdge {
    pub from: String,
    pub to: String,
    pub label: String,
    pub style: EdgeStyle,
    pub evidence_path: Option<String>,
    /// `incoming`, `outgoing`, or `internal` relative to affected components.
    pub impact: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubsystemRef {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactInfo {
    pub kind: String,
    pub key: String,
    pub potentially_affected: bool,
    pub invalidated: bool,
    pub content_hash: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactDiff {
    pub wikis: Vec<ArtifactInfo>,
    pub flows: Vec<ArtifactInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheDiffReport {
    pub project_path: String,
    pub status: String,
    pub baseline_required: bool,
    pub message: Option<String>,
    pub previous_generation: Option<i64>,
    pub previous_tree_hash: Option<String>,
    pub current_tree_hash: String,
    pub previous_content_hash: Option<String>,
    pub current_content_hash: String,
    pub changes: FileChanges,
    pub unmapped_paths: Vec<String>,
    pub affected_components: Vec<AffectedComponent>,
    pub affected_edges: Vec<AffectedEdge>,
    pub evidence_paths: Vec<String>,
    pub affected_subsystems: Vec<SubsystemRef>,
    pub artifacts: ArtifactDiff,
    pub recommended_mode: String,
    pub review: CacheReview,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationReport {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub groups: usize,
    pub nodes: usize,
    pub edges: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mermaid_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<ArchitectureGraph>,
}

#[derive(Debug, Clone)]
struct ResolvedProject {
    path: String,
    scan: ProjectScan,
    cached: Option<CachedDiagram>,
    generation: Option<CacheGeneration>,
}

fn managed_dirs_for_connection(conn: &Connection, project_path: &str) -> Vec<PathBuf> {
    let project_effective = cache::resolve_effective_path(Path::new(project_path));
    let mut managed = cache::effective_managed_data_dirs();
    let db_path = conn
        .path()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::arch_query::resolve_db_path().ok());
    if let Some(db_path) = db_path {
        let db = cache::resolve_effective_path(&db_path);
        if let Some(parent) = db.parent() {
            if project_effective.starts_with(parent) {
                // A DB alongside sources must not put the project or its siblings
                // in the managed store. Exclude the DB and its SQLite sidecars.
                for suffix in ["", "-journal", "-shm", "-wal"] {
                    let mut path = db.clone().into_os_string();
                    path.push(suffix);
                    managed.push(cache::resolve_effective_path(Path::new(&path)));
                }
            } else if !managed.iter().any(|existing| existing == parent) {
                managed.push(parent.to_owned());
            }
        }
    }
    managed
}

pub(crate) fn scan_project(conn: &Connection, project_path: &str) -> Result<ProjectScan, String> {
    scanner::compute_tree_hash_and_scan_with_exclusions(
        Path::new(project_path),
        &managed_dirs_for_connection(conn, project_path),
    )
}

pub fn resolve_project_path(conn: &Connection, requested_path: &str) -> Result<String, String> {
    match crate::arch_query::project(conn, requested_path) {
        Ok(path) => Ok(path),
        Err(_) => Ok(crate::arch_query::normalize(Path::new(requested_path))?
            .to_string_lossy()
            .into_owned()),
    }
}

fn resolve_project(conn: &Connection, requested_path: &str) -> Result<ResolvedProject, String> {
    // arch_query's resolver selects the longest cached ancestor, so a
    // subdirectory works exactly as it does for map/component/health.
    let path = resolve_project_path(conn, requested_path)?;
    let scan = scan_project(conn, &path)?;
    let cached = if table_exists(conn, "diagrams_cache")? {
        cache::get_diagram(conn, &path)?
    } else {
        None
    };
    let generation = cache::get_cache_generation(conn, &path)?;
    Ok(ResolvedProject {
        path,
        scan,
        cached,
        generation,
    })
}

fn file_change(file: &FileEntry) -> FileChange {
    FileChange {
        path: file.path.clone(),
        size: file.size,
        mtime_ns: file.mtime_ns,
        content_hash: file.content_hash.clone(),
    }
}

fn empty_changes(current_files: usize) -> FileChanges {
    FileChanges {
        total_added: 0,
        total_modified: 0,
        total_deleted: 0,
        total_renamed: 0,
        added: Vec::new(),
        modified: Vec::new(),
        deleted: Vec::new(),
        renamed: Vec::new(),
        truncated: false,
        unchanged_count: current_files,
        unchanged_paths: Vec::new(),
        unchanged_truncated: false,
    }
}

fn load_snapshot(
    conn: &Connection,
    project_path: &str,
    generation: i64,
) -> Result<Option<Vec<FileEntry>>, String> {
    if !table_exists(conn, "cache_snapshots")? {
        return Ok(None);
    }
    let mut stmt = conn
        .prepare(
            "SELECT path, size, mtime_ns, content_hash FROM cache_snapshots \
             WHERE project_path = ?1 AND generation = ?2 ORDER BY path ASC",
        )
        .map_err(|e| format!("error preparando snapshot: {e}"))?;
    let rows = stmt
        .query_map(params![project_path, generation], |row| {
            Ok(FileEntry {
                path: row.get(0)?,
                size: row.get::<_, i64>(1)?.max(0) as u64,
                is_dir: false,
                mtime_ns: row.get(2)?,
                content_hash: row.get(3)?,
            })
        })
        .map_err(|e| format!("error leyendo snapshot: {e}"))?;
    let mut files = Vec::new();
    for row in rows {
        files.push(row.map_err(|e| format!("error leyendo archivo de snapshot: {e}"))?);
    }
    Ok(Some(files))
}

/// Paths of files added, modified, or renamed (destination side) since the
/// saved snapshot of the current generation, for read-only prioritization
/// such as the `locate --live` fallback.  A rename with identical content
/// appears as a new path, so the set equals `added ∪ modified ∪ renamed.to`
/// without recomputing rename pairs.  Strictly read-only; a legacy cache
/// without a generation or snapshot (or any read error) yields an empty set.
pub(crate) fn changed_paths_since_snapshot(
    conn: &Connection,
    project_path: &str,
    scan: &ProjectScan,
) -> HashSet<String> {
    let compute = || -> Result<HashSet<String>, String> {
        let Some(generation) = cache::get_cache_generation(conn, project_path)? else {
            return Ok(HashSet::new());
        };
        let Some(previous) = load_snapshot(conn, project_path, generation.generation)? else {
            return Ok(HashSet::new());
        };
        let old: HashMap<&str, &FileEntry> = previous
            .iter()
            .map(|file| (file.path.as_str(), file))
            .collect();
        Ok(scan
            .files
            .iter()
            .filter(|file| match old.get(file.path.as_str()) {
                None => true,
                Some(before) => before.content_hash != file.content_hash,
            })
            .map(|file| file.path.clone())
            .collect())
    };
    compute().unwrap_or_default()
}

fn diff_files(previous: &[FileEntry], current: &[FileEntry]) -> FileChanges {
    let old: HashMap<&str, &FileEntry> = previous
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let new: HashMap<&str, &FileEntry> = current
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut deleted = Vec::new();
    let mut unchanged = Vec::new();

    for file in current {
        match old.get(file.path.as_str()) {
            None => added.push(file.clone()),
            Some(before) if before.content_hash != file.content_hash => modified.push(file.clone()),
            Some(_) => unchanged.push(file.path.clone()),
        }
    }
    for file in previous {
        if !new.contains_key(file.path.as_str()) {
            deleted.push(file.clone());
        }
    }

    // A rename is reported only for an unambiguous one-to-one content+size
    // match.  Ambiguous duplicates remain add/delete, never a guessed rename.
    let mut old_by_identity: BTreeMap<(String, u64), Vec<&FileEntry>> = BTreeMap::new();
    let mut new_by_identity: BTreeMap<(String, u64), Vec<&FileEntry>> = BTreeMap::new();
    for file in &deleted {
        old_by_identity
            .entry((file.content_hash.clone(), file.size))
            .or_default()
            .push(file);
    }
    for file in &added {
        new_by_identity
            .entry((file.content_hash.clone(), file.size))
            .or_default()
            .push(file);
    }
    let mut renamed = Vec::new();
    let mut renamed_old: HashSet<String> = HashSet::new();
    let mut renamed_new: HashSet<String> = HashSet::new();
    for (identity, old_files) in &old_by_identity {
        let Some(new_files) = new_by_identity.get(identity) else {
            continue;
        };
        if old_files.len() == 1 && new_files.len() == 1 {
            let before = old_files[0];
            let after = new_files[0];
            renamed_old.insert(before.path.clone());
            renamed_new.insert(after.path.clone());
            renamed.push(RenameChange {
                from: before.path.clone(),
                to: after.path.clone(),
                size: after.size,
                content_hash: after.content_hash.clone(),
            });
        }
    }
    added.retain(|file| !renamed_new.contains(&file.path));
    deleted.retain(|file| !renamed_old.contains(&file.path));
    added.sort_by(|a, b| a.path.cmp(&b.path));
    modified.sort_by(|a, b| a.path.cmp(&b.path));
    deleted.sort_by(|a, b| a.path.cmp(&b.path));
    renamed.sort_by(|a, b| a.from.cmp(&b.from).then_with(|| a.to.cmp(&b.to)));
    unchanged.sort();
    let unchanged_count = unchanged.len();
    let unchanged_truncated = unchanged.len() > MAX_UNCHANGED_PATHS;
    unchanged.truncate(MAX_UNCHANGED_PATHS);

    let total_added = added.len();
    let total_modified = modified.len();
    let total_deleted = deleted.len();
    let total_renamed = renamed.len();
    let truncated = total_added > MAX_DIFF_PATHS_PER_KIND
        || total_modified > MAX_DIFF_PATHS_PER_KIND
        || total_deleted > MAX_DIFF_PATHS_PER_KIND
        || total_renamed > MAX_DIFF_PATHS_PER_KIND;
    added.truncate(MAX_DIFF_PATHS_PER_KIND);
    modified.truncate(MAX_DIFF_PATHS_PER_KIND);
    deleted.truncate(MAX_DIFF_PATHS_PER_KIND);
    renamed.truncate(MAX_DIFF_PATHS_PER_KIND);
    FileChanges {
        total_added,
        total_modified,
        total_deleted,
        total_renamed,
        added: added.iter().map(file_change).collect(),
        modified: modified.iter().map(file_change).collect(),
        deleted: deleted.iter().map(file_change).collect(),
        renamed,
        truncated,
        unchanged_count,
        unchanged_paths: unchanged,
        unchanged_truncated,
    }
}

fn all_changed_paths(previous: &[FileEntry], current: &[FileEntry]) -> BTreeSet<String> {
    let old: HashMap<&str, &FileEntry> = previous
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let new: HashMap<&str, &FileEntry> = current
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let mut paths = BTreeSet::new();
    for file in current {
        if old
            .get(file.path.as_str())
            .is_none_or(|before| before.content_hash != file.content_hash)
        {
            paths.insert(file.path.clone());
        }
    }
    for file in previous {
        if !new.contains_key(file.path.as_str()) {
            paths.insert(file.path.clone());
        }
    }
    paths
}

fn summary_for(changes: &FileChanges, current_files: usize) -> ChangeSummary {
    ChangeSummary {
        available: true,
        truncated: changes.truncated,
        added: changes.total_added,
        modified: changes.total_modified,
        deleted: changes.total_deleted,
        renamed: changes.total_renamed,
        unchanged: changes.unchanged_count,
        current_files,
    }
}

pub fn graph_hash(graph_json: &str) -> String {
    sha256_text(graph_json)
}

fn artifact_fingerprint(conn: &Connection, project_path: &str) -> Result<String, String> {
    cache::artifact_fingerprint(conn, project_path)
}

fn artifact_summary(
    conn: &Connection,
    project_path: &str,
) -> Result<ArtifactStatusSummary, String> {
    let mut result = ArtifactStatusSummary {
        wikis: 0,
        flows: 0,
        invalidated_wikis: 0,
        invalidated_flows: 0,
    };
    if table_exists(conn, "subsystem_wikis")? {
        for group_id in cache::list_subsystem_wikis(conn, project_path)? {
            result.wikis += 1;
            if cache::get_subsystem_wiki(conn, project_path, &group_id)?
                .is_some_and(|wiki| wiki.invalidated)
            {
                result.invalidated_wikis += 1;
            }
        }
    }
    if table_exists(conn, "sequence_flows")? {
        for flow in cache::list_sequence_flows(conn, project_path)? {
            result.flows += 1;
            if flow.invalidated {
                result.invalidated_flows += 1;
            }
        }
    }
    Ok(result)
}

fn make_review(conn: &Connection, resolved: &ResolvedProject) -> Result<CacheReview, String> {
    let cached = resolved.cached.as_ref();
    Ok(CacheReview {
        base_generation: cached.and_then(|item| item.generation),
        base_updated_at: cached.map(|item| item.updated_at),
        base_tree_hash: cached.map(|item| item.tree_hash.clone()),
        base_graph_hash: cached.map(|item| sha256_text(&item.graph_json)),
        expected_artifacts_hash: if cached.is_some() {
            Some(artifact_fingerprint(conn, &resolved.path)?)
        } else {
            None
        },
        expected_tree_hash: Some(resolved.scan.tree_hash.clone()),
        expected_content_hash: Some(resolved.scan.content_hash.clone()),
        expected_scan_hash: Some(resolved.scan.scan_hash.clone()),
    })
}

fn status_for_resolved(
    conn: &Connection,
    resolved: &ResolvedProject,
    changes: Option<&FileChanges>,
) -> Result<CacheStatusReport, String> {
    let cached = resolved.cached.as_ref();
    let exists = cached.is_some();
    let snapshot_available = exists && resolved.generation.is_some();
    let baseline_required = exists && !snapshot_available;
    let changed = match cached {
        None => false,
        Some(item) => match item.content_hash.as_deref() {
            Some(hash) => hash != resolved.scan.content_hash,
            None => item.tree_hash != resolved.scan.tree_hash,
        },
    };
    let status = if !exists {
        "none"
    } else if changed {
        "stale"
    } else {
        "fresh"
    };
    let change_summary = match changes {
        Some(changes) => summary_for(changes, resolved.scan.files.len()),
        None => ChangeSummary {
            available: false,
            truncated: false,
            added: 0,
            modified: 0,
            deleted: 0,
            renamed: 0,
            unchanged: 0,
            current_files: resolved.scan.files.len(),
        },
    };
    Ok(CacheStatusReport {
        project_path: resolved.path.clone(),
        exists,
        status: status.to_string(),
        updated_at: cached.map(|item| item.updated_at),
        generation: resolved.generation.as_ref().map(|item| item.generation),
        previous_tree_hash: cached.map(|item| item.tree_hash.clone()),
        current_tree_hash: resolved.scan.tree_hash.clone(),
        previous_content_hash: cached.and_then(|item| item.content_hash.clone()),
        current_content_hash: resolved.scan.content_hash.clone(),
        previous_scan_hash: cached.and_then(|item| item.scan_hash.clone()),
        current_scan_hash: resolved.scan.scan_hash.clone(),
        snapshot_available,
        baseline_required,
        change_summary,
        review: make_review(conn, resolved)?,
        artifacts: artifact_summary(conn, &resolved.path)?,
    })
}

/// Returns cache state and a review token.  This function only reads SQLite.
pub fn status(conn: &Connection, requested_path: &str) -> Result<CacheStatusReport, String> {
    let resolved = resolve_project(conn, requested_path)?;
    let changes = match (&resolved.cached, &resolved.generation) {
        (Some(_), Some(generation)) => {
            let previous = load_snapshot(conn, &resolved.path, generation.generation)?;
            previous
                .as_ref()
                .map(|files| diff_files(files, &resolved.scan.files))
        }
        _ => None,
    };
    status_for_resolved(conn, &resolved, changes.as_ref())
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

fn normalize_relative_path(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(format!("ruta relativa inválida: {path}"));
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return Err(format!("la ruta debe ser relativa: {path}"));
    }
    let mut parts = Vec::new();
    for component in candidate.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            _ => {
                return Err(format!(
                    "la ruta contiene componentes no permitidos: {path}"
                ))
            }
        }
    }
    if parts.is_empty() {
        return Err(format!("ruta relativa vacía: {path}"));
    }
    Ok(parts.join("/"))
}

fn validate_graph(graph: &ArchitectureGraph, scan: &ProjectScan) -> ValidationReport {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let known: HashSet<&str> = scan.files.iter().map(|file| file.path.as_str()).collect();
    let explanation_len = graph.explanation.chars().count();
    if !(10..=2000).contains(&explanation_len) {
        errors.push("explanation debe tener entre 10 y 2000 caracteres".into());
    }
    if graph.groups.len() > 15 {
        errors.push("máximo 15 grupos".into());
    }
    if graph.nodes.len() > 60 {
        errors.push("máximo 60 nodos".into());
    }
    if graph.edges.len() > 100 {
        errors.push("máximo 100 aristas".into());
    }

    let mut group_ids = HashSet::new();
    for group in &graph.groups {
        if !valid_id(&group.id) {
            errors.push(format!("group id inválido: {}", group.id));
        }
        if group.label.is_empty() || group.label.chars().count() > 96 {
            errors.push(format!("label de grupo inválida: {}", group.id));
        }
        if !group_ids.insert(group.id.as_str()) {
            errors.push(format!("Duplicate group id: {}", group.id));
        }
    }
    let mut node_ids = HashSet::new();
    for node in &graph.nodes {
        if !valid_id(&node.id) {
            errors.push(format!("node id inválido: {}", node.id));
        }
        if node.label.is_empty() || node.label.chars().count() > 96 {
            errors.push(format!("label de nodo inválida: {}", node.id));
        }
        if node.summary.is_empty() || node.summary.chars().count() > 600 {
            errors.push(format!("summary inválido para nodo {}", node.id));
        }
        if !node_ids.insert(node.id.as_str()) {
            errors.push(format!("Duplicate node id: {}", node.id));
        }
        if let Some(group) = &node.group_id {
            if !group_ids.contains(group.as_str()) {
                errors.push(format!(
                    "Node {} references non-existent groupId: {}",
                    node.id, group
                ));
            }
        }
        if let Some(path) = &node.path {
            match normalize_relative_path(path) {
                Ok(normalized) if known.contains(normalized.as_str()) => {}
                Ok(normalized) => errors.push(format!(
                    "node.{}.path no existe o está excluido: {}",
                    node.id, normalized
                )),
                Err(error) => errors.push(format!("node.{}.path: {}", node.id, error)),
            }
        }
    }
    for edge in &graph.edges {
        if !valid_id(&edge.from) || !node_ids.contains(edge.from.as_str()) {
            errors.push(format!(
                "Edge references non-existent from node: {}",
                edge.from
            ));
        }
        if !valid_id(&edge.to) || !node_ids.contains(edge.to.as_str()) {
            errors.push(format!("Edge references non-existent to node: {}", edge.to));
        }
        if edge.label.chars().count() > 80 {
            errors.push(format!(
                "edge label demasiado largo: {} -> {}",
                edge.from, edge.to
            ));
        }
        if let Some(path) = &edge.evidence_path {
            match normalize_relative_path(path) {
                Ok(normalized) if known.contains(normalized.as_str()) => {}
                Ok(normalized) => errors.push(format!(
                    "edge.{}.{}.evidencePath no existe o está excluido: {}",
                    edge.from, edge.to, normalized
                )),
                Err(error) => errors.push(format!(
                    "edge.{}.{}.evidencePath: {}",
                    edge.from, edge.to, error
                )),
            }
        }
    }
    if graph.nodes.len() > 1 && !graph.edges.iter().any(|edge| edge.from != edge.to) {
        warnings.push("El grafo no tiene conexiones entre componentes distintos".into());
    }
    // Normalize valid paths in a clone only after all structural checks.  The
    // caller receives the normalized graph on a successful validation.
    let mut normalized = graph.clone();
    for node in &mut normalized.nodes {
        if let Some(path) = &node.path {
            if let Ok(path) = normalize_relative_path(path) {
                node.path = Some(path);
            }
        }
    }
    for edge in &mut normalized.edges {
        if let Some(path) = &edge.evidence_path {
            if let Ok(path) = normalize_relative_path(path) {
                edge.evidence_path = Some(path);
            }
        }
    }
    if graph.nodes.is_empty() {
        warnings.push("el grafo no contiene componentes; revisa que sea intencional".into());
    }
    let valid = errors.is_empty();
    ValidationReport {
        valid,
        errors,
        warnings,
        groups: graph.groups.len(),
        nodes: graph.nodes.len(),
        edges: graph.edges.len(),
        mermaid_code: None,
        graph: if valid { Some(normalized) } else { None },
    }
}

fn escape_mermaid_label(label: &str) -> String {
    label
        .replace(['\r', '\n'], " ")
        .replace('"', "'")
        .replace('`', "'")
        .replace('\\', "/")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn file_basename(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.chars().count() > 26 {
        format!("{}...", name.chars().take(23).collect::<String>())
    } else {
        name.to_string()
    }
}

fn compile_node(node: &DiagramNode) -> String {
    let id = format!("node_{}", node.id);
    let mut label = escape_mermaid_label(&node.label);
    if let Some(path) = &node.path {
        label = format!("{}\n{}", label, escape_mermaid_label(&file_basename(path)));
    }
    match node.shape {
        NodeShape::Box => format!("  {id}[\"{label}\"]"),
        NodeShape::Database => format!("  {id}[(\"{label}\")]"),
        NodeShape::Queue => format!("  {id}[[\"{label}\"]]"),
        NodeShape::Document => format!("  {id}[/\"{label}\"/]"),
        NodeShape::Circle => format!("  {id}((\"{label}\"))"),
        NodeShape::Hexagon => format!("  {id}{{\"{label}\"}}"),
    }
}

/// Deterministic Rust equivalent of compileGraphToMermaid.  The frontend
/// still compiles its own copy for display; persisted Mermaid is regenerated
/// here so agent-written caches do not depend on a particular JS runtime.
pub fn compile_graph_to_mermaid(graph: &ArchitectureGraph) -> String {
    let mut lines = vec!["flowchart TD".to_string(), String::new()];
    let group_map: HashMap<&str, &DiagramGroup> = graph
        .groups
        .iter()
        .map(|group| (group.id.as_str(), group))
        .collect();
    let mut nodes_by_group: BTreeMap<Option<String>, Vec<&DiagramNode>> = BTreeMap::new();
    let mut group_order: Vec<Option<String>> = Vec::new();
    for node in &graph.nodes {
        let key = node.group_id.clone();
        if !nodes_by_group.contains_key(&key) {
            group_order.push(key.clone());
        }
        nodes_by_group.entry(key).or_default().push(node);
    }
    for key in group_order {
        let nodes = nodes_by_group.get(&key).cloned().unwrap_or_default();
        if let Some(group_id) = key.as_deref() {
            if let Some(group) = group_map.get(group_id) {
                lines.push(format!(
                    "  subgraph group_{}[\"{}\"]",
                    group.id,
                    escape_mermaid_label(&group.label)
                ));
                lines.push("    direction TB".into());
                for node in nodes {
                    lines.push(format!("    {}", compile_node(node)));
                }
                lines.push("  end".into());
                lines.push(String::new());
                continue;
            }
        }
        for node in nodes {
            lines.push(compile_node(node));
        }
        lines.push(String::new());
    }
    for edge in &graph.edges {
        let style = match edge.style {
            EdgeStyle::Solid => "-->",
            EdgeStyle::Dashed => "-.->",
        };
        let label = if edge.label.is_empty() {
            String::new()
        } else {
            format!("|\"{}\"|", escape_mermaid_label(&edge.label))
        };
        // compileEdge in TypeScript always includes one space after the
        // style; an empty label therefore produces two spaces before `to`.
        lines.push(format!(
            "  node_{} {} {} node_{}",
            edge.from, style, label, edge.to
        ));
    }
    lines.push(String::new());
    for (index, group) in graph.groups.iter().enumerate() {
        for node in graph
            .nodes
            .iter()
            .filter(|node| node.group_id.as_deref() == Some(group.id.as_str()))
        {
            lines.push(format!("  class node_{} tone{};", node.id, index % 10));
        }
    }
    lines.push(String::new());
    let colors = [
        ("#1e3a5f", "#3b82f6", "#e0e7ff"),
        ("#14532d", "#22c55e", "#dcfce7"),
        ("#7c2d12", "#f97316", "#ffedd5"),
        ("#4c1d95", "#a855f7", "#f3e8ff"),
        ("#831843", "#ec4899", "#fce7f3"),
        ("#134e4a", "#14b8a6", "#ccfbf1"),
        ("#3f3f3f", "#a3a3a3", "#f5f5f5"),
        ("#7f1d1d", "#ef4444", "#fef2f2"),
        ("#713f12", "#eab308", "#fef9c3"),
        ("#0c4a6e", "#06b6d4", "#cffafe"),
    ];
    for (index, _) in graph.groups.iter().enumerate() {
        let (fill, stroke, color) = colors[index % colors.len()];
        lines.push(format!(
            "  classDef tone{} fill:{},stroke:{},color:{},stroke-width:2px;",
            index % 10,
            fill,
            stroke,
            color
        ));
    }
    lines.push(String::new());
    lines.push("  %% Clickable nodes: node_<id> for frontend interception".into());
    for node in &graph.nodes {
        lines.push(format!("  click node_{} callback \"{}\"", node.id, node.id));
    }
    lines.join("\n")
}

fn parse_graph_json(json: &str) -> Result<ArchitectureGraph, String> {
    serde_json::from_str(json).map_err(|e| format!("grafo JSON inválido: {e}"))
}

fn check_patch_ids<'a>(
    existing: impl Iterator<Item = &'a str>,
    upsert: impl Iterator<Item = &'a str>,
    remove: &'a [String],
    kind: &str,
) -> Result<(), String> {
    let existing: HashSet<_> = existing.collect();
    let mut touched = HashSet::new();
    for id in upsert.chain(remove.iter().map(String::as_str)) {
        if !touched.insert(id) {
            return Err(format!("operaciones ambiguas en patch.{kind}: {id}"));
        }
    }
    for id in remove {
        if !existing.contains(id.as_str()) {
            return Err(format!(
                "patch.{kind}.remove referencia un ID inexistente: {id}"
            ));
        }
    }
    Ok(())
}

fn edge_key(edge: &DiagramEdge) -> (&str, &str, &str) {
    (&edge.from, &edge.to, &edge.label)
}

fn apply_patch(base: &ArchitectureGraph, patch: &GraphPatch) -> Result<ArchitectureGraph, String> {
    check_patch_ids(
        base.groups.iter().map(|group| group.id.as_str()),
        patch.groups.upsert.iter().map(|group| group.id.as_str()),
        &patch.groups.remove,
        "groups",
    )?;
    check_patch_ids(
        base.nodes.iter().map(|node| node.id.as_str()),
        patch.nodes.upsert.iter().map(|node| node.id.as_str()),
        &patch.nodes.remove,
        "nodes",
    )?;
    let mut removed_edges = HashSet::new();
    for remove in &patch.edges.remove {
        let mut matched = false;
        for (index, edge) in base.edges.iter().enumerate() {
            if edge.from == remove.from
                && edge.to == remove.to
                && remove
                    .label
                    .as_ref()
                    .is_none_or(|label| edge.label == *label)
            {
                matched = true;
                if !removed_edges.insert(index) {
                    return Err("operaciones de borrado solapadas en patch.edges".into());
                }
            }
        }
        if !matched {
            return Err(format!(
                "arista inexistente en patch.edges.remove: {} -> {}",
                remove.from, remove.to
            ));
        }
    }
    let mut upserted_edges = HashSet::new();
    for edge in &patch.edges.upsert {
        let key = edge_key(edge);
        let mut existing = base
            .edges
            .iter()
            .enumerate()
            .filter(|(_, item)| edge_key(item) == key);
        let removed = existing
            .next()
            .is_some_and(|(index, _)| removed_edges.contains(&index));
        if removed || existing.next().is_some() || !upserted_edges.insert(key) {
            return Err(format!(
                "operaciones ambiguas en patch.edges: {} -> {} ({})",
                edge.from, edge.to, edge.label
            ));
        }
    }
    let mut graph = base.clone();
    if let Some(explanation) = &patch.explanation {
        graph.explanation = explanation.clone();
    }
    let removed_groups: HashSet<&str> = patch.groups.remove.iter().map(String::as_str).collect();
    graph
        .groups
        .retain(|group| !removed_groups.contains(group.id.as_str()));
    for group in &patch.groups.upsert {
        if let Some(existing) = graph.groups.iter_mut().find(|item| item.id == group.id) {
            *existing = group.clone();
        } else {
            graph.groups.push(group.clone());
        }
    }
    let removed_nodes: HashSet<&str> = patch.nodes.remove.iter().map(String::as_str).collect();
    graph
        .nodes
        .retain(|node| !removed_nodes.contains(node.id.as_str()));
    for node in &patch.nodes.upsert {
        if let Some(existing) = graph.nodes.iter_mut().find(|item| item.id == node.id) {
            *existing = node.clone();
        } else {
            graph.nodes.push(node.clone());
        }
    }
    if !removed_edges.is_empty() {
        graph.edges = graph
            .edges
            .into_iter()
            .enumerate()
            .filter_map(|(index, edge)| (!removed_edges.contains(&index)).then_some(edge))
            .collect();
    }
    for edge in &patch.edges.upsert {
        // Upsert identity is the directed endpoints plus label.  This keeps
        // parallel relationships with different labels intact.
        if let Some(existing) = graph
            .edges
            .iter_mut()
            .find(|item| item.from == edge.from && item.to == edge.to && item.label == edge.label)
        {
            *existing = edge.clone();
        } else {
            graph.edges.push(edge.clone());
        }
    }
    Ok(graph)
}

fn node_map(graph: &ArchitectureGraph) -> HashMap<&str, &DiagramNode> {
    graph
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect()
}

#[derive(Default)]
struct Impact {
    components: BTreeMap<String, String>,
    edges: BTreeMap<usize, String>,
    evidence: BTreeSet<String>,
    changed_evidence: BTreeSet<String>,
    subsystems: BTreeMap<String, String>,
    unmapped: BTreeSet<String>,
}

fn parent_dir(path: &str) -> &str {
    path.rsplit_once('/')
        .map(|(parent, _)| parent)
        .unwrap_or("")
}

fn compute_impact(
    graph: &ArchitectureGraph,
    changes: &FileChanges,
    all_paths: &BTreeSet<String>,
    new_graph: Option<&ArchitectureGraph>,
) -> Impact {
    let mut impact = Impact::default();
    let paths = all_paths;
    let mut direct = BTreeSet::new();
    for node in &graph.nodes {
        let node_path_hit = node.path.as_ref().is_some_and(|path| paths.contains(path));
        if node_path_hit {
            direct.insert(node.id.clone());
        }
    }
    for (index, edge) in graph.edges.iter().enumerate() {
        if edge
            .evidence_path
            .as_ref()
            .is_some_and(|path| paths.contains(path))
        {
            direct.insert(edge.from.clone());
            direct.insert(edge.to.clone());
            impact.edges.insert(index, "internal".into());
            if let Some(path) = &edge.evidence_path {
                impact.evidence.insert(path.clone());
            }
        }
    }
    // New files have no old node to point at.  Associate them with the
    // nearest existing directory, while retaining an explicit unmapped list
    // so the agent must decide whether a new component is needed.
    for file in &changes.added {
        let mut matched = false;
        for node in &graph.nodes {
            if let Some(path) = &node.path {
                if parent_dir(path) == parent_dir(&file.path) {
                    direct.insert(node.id.clone());
                    matched = true;
                }
            }
        }
        if !matched {
            impact.unmapped.insert(file.path.clone());
        }
    }
    for rename in &changes.renamed {
        if !graph
            .nodes
            .iter()
            .any(|node| node.path.as_deref() == Some(rename.from.as_str()))
            && !graph
                .edges
                .iter()
                .any(|edge| edge.evidence_path.as_deref() == Some(rename.from.as_str()))
        {
            impact.unmapped.insert(rename.to.clone());
        }
    }
    for file in &changes.modified {
        if !graph
            .nodes
            .iter()
            .any(|node| node.path.as_deref() == Some(file.path.as_str()))
            && !graph
                .edges
                .iter()
                .any(|edge| edge.evidence_path.as_deref() == Some(file.path.as_str()))
        {
            impact.unmapped.insert(file.path.clone());
        }
    }
    for file in &changes.deleted {
        if !graph
            .nodes
            .iter()
            .any(|node| node.path.as_deref() == Some(file.path.as_str()))
            && !graph
                .edges
                .iter()
                .any(|edge| edge.evidence_path.as_deref() == Some(file.path.as_str()))
        {
            impact.unmapped.insert(file.path.clone());
        }
    }

    // Include graph edits even when the file snapshot is unchanged (for
    // example, an agent correcting a relationship during a review).
    if let Some(new_graph) = new_graph {
        let old_nodes = node_map(graph);
        let new_nodes = node_map(new_graph);
        for (id, old) in &old_nodes {
            if new_nodes.get(id).is_none_or(|new| *new != *old) {
                direct.insert((*id).to_string());
            }
        }
        for id in new_nodes.keys() {
            if !old_nodes.contains_key(id) {
                direct.insert((*id).to_string());
            }
        }
        let groups_before: HashMap<_, _> = graph
            .groups
            .iter()
            .map(|group| (&group.id, &group.label))
            .collect();
        let groups_after: HashMap<_, _> = new_graph
            .groups
            .iter()
            .map(|group| (&group.id, &group.label))
            .collect();
        for group in graph.groups.iter().chain(&new_graph.groups) {
            if groups_before.get(&group.id) != groups_after.get(&group.id) {
                impact
                    .subsystems
                    .insert(group.id.clone(), group.label.clone());
            }
        }
        for (before, after) in [
            (&graph.edges, &new_graph.edges),
            (&new_graph.edges, &graph.edges),
        ] {
            for edge in before {
                if !after.contains(edge) {
                    direct.insert(edge.from.clone());
                    direct.insert(edge.to.clone());
                    impact.changed_evidence.extend(edge.evidence_path.clone());
                }
            }
        }
    }

    for id in &direct {
        impact.components.insert(id.clone(), "direct".into());
    }
    // One-hop incoming and outgoing neighbors capture indirect impact without
    // returning the whole graph.  The agent can inspect further with component.
    for (index, edge) in graph.edges.iter().enumerate() {
        let from_direct = direct.contains(&edge.from);
        let to_direct = direct.contains(&edge.to);
        if from_direct || to_direct {
            if from_direct && to_direct {
                impact.edges.insert(index, "internal".into());
            } else if from_direct {
                impact.edges.insert(index, "outgoing".into());
                impact
                    .components
                    .entry(edge.to.clone())
                    .or_insert_with(|| "neighbor".into());
            } else {
                impact.edges.insert(index, "incoming".into());
                impact
                    .components
                    .entry(edge.from.clone())
                    .or_insert_with(|| "neighbor".into());
            }
            if let Some(path) = &edge.evidence_path {
                impact.evidence.insert(path.clone());
            }
        }
    }
    // If a new graph added an edge, include it in the impact report as well.
    if let Some(new_graph) = new_graph {
        for edge in &new_graph.edges {
            if direct.contains(&edge.from) || direct.contains(&edge.to) {
                impact.evidence.extend(edge.evidence_path.clone());
            }
        }
    }
    for candidate in std::iter::once(graph).chain(new_graph) {
        for node in &candidate.nodes {
            if !impact.components.contains_key(&node.id) {
                continue;
            }
            if let Some(group) = candidate
                .groups
                .iter()
                .find(|group| Some(&group.id) == node.group_id.as_ref())
            {
                impact
                    .subsystems
                    .insert(group.id.clone(), group.label.clone());
            }
            impact.evidence.extend(node.path.clone());
        }
    }
    impact
}

fn artifact_info(
    kind: &str,
    key: &str,
    potentially_affected: bool,
    invalidated: bool,
    content_hash: Option<String>,
    updated_at: i64,
) -> ArtifactInfo {
    ArtifactInfo {
        kind: kind.to_string(),
        key: key.to_string(),
        potentially_affected,
        invalidated,
        content_hash,
        updated_at,
    }
}

const MAX_ARTIFACT_DIFF_JSON_BYTES: usize = 512 * 1024;
const MAX_ARTIFACT_DIFF_ITEMS: usize = 200;

fn flow_impact(
    sequence_json: &str,
    paths: &BTreeSet<String>,
    known_paths: &HashSet<&str>,
    components: &BTreeMap<String, String>,
) -> (bool, bool) {
    if sequence_json.len() > MAX_ARTIFACT_DIFF_JSON_BYTES {
        return (true, true);
    }
    let Ok(sequence) = serde_json::from_str::<Value>(sequence_json) else {
        return (true, true);
    };
    let Some(participants) = sequence.get("participants").and_then(Value::as_array) else {
        return (true, true);
    };
    let Some(steps) = sequence.get("steps").and_then(Value::as_array) else {
        return (true, true);
    };
    if participants.len() > 64 || steps.len() > 200 {
        return (true, true);
    }
    let evidence = participants
        .iter()
        .filter_map(|item| item.get("path").and_then(Value::as_str))
        .chain(
            steps
                .iter()
                .filter_map(|item| item.get("evidencePath").and_then(Value::as_str)),
        );
    let (changed, missing) = evidence_impact(evidence, paths, known_paths);
    let affected = changed
        || participants.iter().any(|item| {
            item.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| components.contains_key(id))
        });
    (affected, missing)
}

fn evidence_impact<'a>(
    evidence: impl Iterator<Item = &'a str>,
    paths: &BTreeSet<String>,
    known_paths: &HashSet<&str>,
) -> (bool, bool) {
    let mut changed = false;
    let mut missing = false;
    for path in evidence {
        match normalize_relative_path(path) {
            Ok(path) => {
                changed |= paths.contains(&path);
                missing |= !known_paths.contains(path.as_str());
            }
            Err(_) => missing = true,
        }
    }
    (changed, missing)
}

fn artifact_diff(
    conn: &Connection,
    resolved: &ResolvedProject,
    graph: &ArchitectureGraph,
    all_paths: &BTreeSet<String>,
    impact: &Impact,
) -> Result<ArtifactDiff, String> {
    let project_path = &resolved.path;
    let paths = all_paths.union(&impact.changed_evidence).cloned().collect();
    let known_paths = resolved
        .scan
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect();
    let baseline = resolved.generation.is_none();
    let stale = |tree: &str, content: Option<&str>| match content {
        Some(hash) => {
            hash != resolved.scan.content_hash
                && !resolved
                    .generation
                    .as_ref()
                    .is_some_and(|base| base.content_hash == hash)
        }
        None => {
            baseline
                || (tree != resolved.scan.tree_hash
                    && !resolved
                        .cached
                        .as_ref()
                        .is_some_and(|base| base.tree_hash == tree))
        }
    };
    let mut wikis = Vec::new();
    if table_exists(conn, "subsystem_wikis")? {
        for group_id in cache::list_subsystem_wikis(conn, project_path)?
            .into_iter()
            .take(MAX_ARTIFACT_DIFF_ITEMS)
        {
            if let Some(wiki) = cache::get_subsystem_wiki(conn, project_path, &group_id)? {
                let (affected, missing) = if wiki.graph_json.len() > MAX_ARTIFACT_DIFF_JSON_BYTES {
                    (true, true)
                } else {
                    parse_graph_json(&wiki.graph_json)
                        .map(|wiki_graph| {
                            let evidence = wiki_graph
                                .nodes
                                .iter()
                                .filter_map(|node| node.path.as_deref())
                                .chain(
                                    wiki_graph
                                        .edges
                                        .iter()
                                        .filter_map(|edge| edge.evidence_path.as_deref()),
                                );
                            let (changed, missing) = evidence_impact(evidence, &paths, &known_paths);
                            let affected_nodes = wiki_graph
                                .nodes
                                .iter()
                                .any(|node| impact.components.contains_key(&node.id));
                            (changed || affected_nodes, missing)
                        })
                        .unwrap_or((true, true))
                };
                let missing_group = !graph.groups.iter().any(|group| group.id == group_id);
                let invalidated = wiki.invalidated
                    || missing
                    || missing_group
                    || stale(&wiki.tree_hash, wiki.content_hash.as_deref());
                wikis.push(artifact_info(
                    "wiki",
                    &group_id,
                    baseline
                        || affected
                        || missing
                        || missing_group
                        || impact.subsystems.contains_key(&group_id),
                    invalidated,
                    wiki.content_hash,
                    wiki.updated_at,
                ));
            }
        }
    }
    let mut flows = Vec::new();
    if table_exists(conn, "sequence_flows")? {
        for flow in cache::list_sequence_flows(conn, project_path)?
            .into_iter()
            .take(MAX_ARTIFACT_DIFF_ITEMS)
        {
            let (affected, missing) = flow_impact(
                &flow.sequence_json,
                &paths,
                &known_paths,
                &impact.components,
            );
            flows.push(artifact_info(
                "flow",
                &flow.flow_key,
                baseline || affected || missing,
                flow.invalidated || missing || stale(&flow.tree_hash, flow.content_hash.as_deref()),
                flow.content_hash,
                flow.updated_at,
            ));
        }
    }
    Ok(ArtifactDiff { wikis, flows })
}

/// Structured, bounded diff for an agent.  No source code or complete graph is
/// returned; only changed files and the directly/indirectly affected context.
pub fn diff(conn: &Connection, requested_path: &str) -> Result<CacheDiffReport, String> {
    let resolved = resolve_project(conn, requested_path)?;
    let cached = resolved
        .cached
        .as_ref()
        .ok_or_else(|| format!("no hay caché para {}; usa cache create", resolved.path))?;
    let graph = parse_graph_json(&cached.graph_json)?;
    let review = make_review(conn, &resolved)?;
    let baseline_required = resolved.generation.is_none();
    if baseline_required {
        return Ok(CacheDiffReport {
            project_path: resolved.path.clone(),
            status: if cached.tree_hash == resolved.scan.tree_hash { "fresh" } else { "stale" }.into(),
            baseline_required: true,
            message: Some("Caché antigua sin snapshot: realiza una revisión inicial con cache update (grafo completo o snapshot con baselineReviewed=true) para establecer la línea base.".into()),
            previous_generation: None,
            previous_tree_hash: Some(cached.tree_hash.clone()),
            current_tree_hash: resolved.scan.tree_hash.clone(),
            previous_content_hash: cached.content_hash.clone(),
            current_content_hash: resolved.scan.content_hash.clone(),
            changes: empty_changes(resolved.scan.files.len()),
            unmapped_paths: Vec::new(),
            affected_components: Vec::new(),
            affected_edges: Vec::new(),
            evidence_paths: Vec::new(),
            affected_subsystems: Vec::new(),
            artifacts: artifact_diff(conn, &resolved, &graph, &BTreeSet::new(), &Impact::default())?,
            recommended_mode: "full".into(),
            review,
        });
    }
    let generation = resolved
        .generation
        .as_ref()
        .expect("generation checked above");
    let previous = load_snapshot(conn, &resolved.path, generation.generation)?
        .ok_or_else(|| "la generación no tiene snapshot; requiere línea base".to_string())?;
    let changes = diff_files(&previous, &resolved.scan.files);
    let all_paths = all_changed_paths(&previous, &resolved.scan.files);
    let impact = compute_impact(&graph, &changes, &all_paths, None);
    let mut affected_components = Vec::new();
    let nodes = node_map(&graph);
    for (id, kind) in &impact.components {
        if let Some(node) = nodes.get(id.as_str()) {
            affected_components.push(AffectedComponent {
                id: node.id.clone(),
                label: node.label.clone(),
                group_id: node.group_id.clone(),
                shape: node.shape,
                path: node.path.clone(),
                summary: node.summary.clone(),
                impact: kind.clone(),
            });
        }
    }
    let affected_edges = impact
        .edges
        .iter()
        .filter_map(|(index, kind)| {
            graph.edges.get(*index).map(|edge| AffectedEdge {
                from: edge.from.clone(),
                to: edge.to.clone(),
                label: edge.label.clone(),
                style: edge.style,
                evidence_path: edge.evidence_path.clone(),
                impact: kind.clone(),
            })
        })
        .collect();
    let affected_subsystems = impact
        .subsystems
        .iter()
        .map(|(id, label)| SubsystemRef {
            id: id.clone(),
            label: label.clone(),
        })
        .collect();
    let artifacts = artifact_diff(conn, &resolved, &graph, &all_paths, &impact)?;
    let changed_count = changes.total_added
        + changes.total_modified
        + changes.total_deleted
        + changes.total_renamed;
    let recommended_mode = if changed_count == 0 && impact.components.is_empty() {
        "snapshot"
    } else if changed_count > FULL_REGENERATION_FILE_THRESHOLD
        || impact.components.len() > FULL_REGENERATION_COMPONENT_THRESHOLD
    {
        "full"
    } else {
        "patch"
    };
    let changes_for_summary = changes.clone();
    let status_report = status_for_resolved(conn, &resolved, Some(&changes_for_summary))?;
    Ok(CacheDiffReport {
        project_path: resolved.path.clone(),
        status: status_report.status,
        baseline_required: false,
        message: None,
        previous_generation: Some(generation.generation),
        previous_tree_hash: Some(cached.tree_hash.clone()),
        current_tree_hash: resolved.scan.tree_hash.clone(),
        previous_content_hash: cached.content_hash.clone(),
        current_content_hash: resolved.scan.content_hash.clone(),
        changes,
        unmapped_paths: impact.unmapped.into_iter().collect(),
        affected_components,
        affected_edges,
        evidence_paths: impact.evidence.into_iter().collect(),
        affected_subsystems,
        artifacts,
        recommended_mode: recommended_mode.into(),
        review,
    })
}

/// Validate a proposed graph without modifying the database.  `include_*`
/// options control the optionally larger response payload.
pub fn validate(
    conn: &Connection,
    requested_path: &str,
    request: &SaveRequest,
    include_mermaid: bool,
    include_graph: bool,
) -> Result<ValidationReport, String> {
    let resolved = resolve_project(conn, requested_path)?;
    let operation = if resolved.cached.is_some() {
        CacheOperation::Update
    } else {
        CacheOperation::Create
    };
    let mode = request_mode(request)?;
    check_operation(&resolved, operation, mode, request)?;
    if let Some(review) = &request.review {
        check_review(conn, &resolved, review, operation)?;
    }
    let (previous, mut report) = proposed_graph(&resolved, mode, request)?;
    if report.valid {
        prepare_metadata(
            conn,
            &resolved,
            previous.as_ref(),
            report.graph.as_ref().unwrap(),
            request,
        )?;
    }
    if report.valid {
        let normalized = report.graph.clone().expect("valid report contains graph");
        if include_mermaid {
            report.mermaid_code = Some(compile_graph_to_mermaid(&normalized));
        }
        if !include_graph {
            report.graph = None;
        }
    } else {
        report.graph = None;
    }
    Ok(report)
}

fn parse_artifact_key(key: &str) -> Result<(String, String), String> {
    let (kind, id) = key.split_once(':').ok_or_else(|| {
        format!("clave de artefacto inválida (usa wiki:grupo o flow:clave): {key}")
    })?;
    if !matches!(kind, "wiki" | "flow") || id.is_empty() {
        return Err(format!("clave de artefacto inválida: {key}"));
    }
    Ok((kind.to_string(), id.to_string()))
}

fn check_review(
    conn: &Connection,
    resolved: &ResolvedProject,
    review: &CacheReview,
    operation: CacheOperation,
) -> Result<(), String> {
    let current = resolved.cached.as_ref();
    match operation {
        CacheOperation::Create => {
            if current.is_some() {
                return Err("conflicto: ya existe una caché; usa cache update".into());
            }
            if review.base_generation.is_some()
                || review.base_updated_at.is_some()
                || review.base_tree_hash.is_some()
                || review.base_graph_hash.is_some()
            {
                return Err("conflicto: la revisión de creación tiene una base inesperada".into());
            }
        }
        CacheOperation::Update => {
            let current = current
                .ok_or_else(|| "conflicto: la caché fue eliminada; usa cache create".to_string())?;
            if review.base_updated_at != Some(current.updated_at)
                || review.base_tree_hash.as_deref() != Some(current.tree_hash.as_str())
                || review.base_generation != current.generation
            {
                return Err(
                    "conflicto: la caché base cambió; vuelve a consultar status/diff".into(),
                );
            }
            let expected_graph = review.base_graph_hash.as_deref().ok_or_else(|| {
                "conflicto: falta baseGraphHash; vuelve a consultar status/diff".to_string()
            })?;
            if expected_graph != sha256_text(&current.graph_json) {
                return Err("conflicto: el grafo base cambió durante la revisión".into());
            }
            let expected_artifacts =
                review.expected_artifacts_hash.as_deref().ok_or_else(|| {
                    "conflicto: falta expectedArtifactsHash; vuelve a consultar status/diff"
                        .to_string()
                })?;
            if expected_artifacts != artifact_fingerprint(conn, &resolved.path)? {
                return Err("conflicto: los artefactos base cambiaron durante la revisión".into());
            }
        }
    }
    let expected_scan = review.expected_scan_hash.as_deref().ok_or_else(|| {
        "conflicto: falta expectedScanHash; consulta status/diff y repite la revisión".to_string()
    })?;
    if expected_scan != resolved.scan.scan_hash {
        return Err("conflicto: el proyecto cambió mientras el agente trabajaba; repite status/diff y la revisión".into());
    }
    let expected_content = review.expected_content_hash.as_deref().ok_or_else(|| {
        "conflicto: falta expectedContentHash; consulta status/diff y repite la revisión"
            .to_string()
    })?;
    if expected_content != resolved.scan.content_hash {
        return Err("conflicto: el contenido del proyecto cambió durante la revisión".into());
    }
    let expected_tree = review.expected_tree_hash.as_deref().ok_or_else(|| {
        "conflicto: falta expectedTreeHash; consulta status/diff y repite la revisión".to_string()
    })?;
    if expected_tree != resolved.scan.tree_hash {
        return Err("conflicto: la huella del proyecto cambió durante la revisión".into());
    }
    Ok(())
}

fn request_mode(request: &SaveRequest) -> Result<&'static str, String> {
    match (
        request.mode.as_deref(),
        request.graph.is_some(),
        request.patch.is_some(),
        request.snapshot_only,
    ) {
        (None | Some("full"), true, false, false) => Ok("full"),
        (None | Some("patch"), false, true, false) => Ok("patch"),
        (None | Some("snapshot"), false, false, true) | (Some("snapshot"), false, false, false) => {
            Ok("snapshot")
        }
        _ => Err(
            "indica exactamente un graph, patch o snapshot explícito y un mode compatible".into(),
        ),
    }
}

fn check_operation(
    resolved: &ResolvedProject,
    operation: CacheOperation,
    mode: &str,
    request: &SaveRequest,
) -> Result<(), String> {
    match (operation, resolved.cached.is_some(), mode) {
        (CacheOperation::Create, true, _) => Err("conflicto: ya existe una caché; cache create no sobrescribe".into()),
        (CacheOperation::Update, false, _) => Err("conflicto: no existe una caché; usa cache create".into()),
        (CacheOperation::Create, false, "full") => Ok(()),
        (CacheOperation::Create, false, _) => Err("cache create solo admite el modo full".into()),
        (CacheOperation::Update, true, "full") => Ok(()),
        (CacheOperation::Update, true, "snapshot") if request.baseline_reviewed => Ok(()),
        (CacheOperation::Update, true, _) if resolved.generation.is_some() => Ok(()),
        _ => Err("caché antigua sin snapshot: haz una revisión inicial con grafo completo o snapshot con baselineReviewed=true".into()),
    }
}

fn check_removed_ids<'a>(
    before: impl Iterator<Item = &'a str>,
    after: impl Iterator<Item = &'a str>,
    reviewed: &[String],
    kind: &str,
) -> Result<(), String> {
    let after: HashSet<_> = after.collect();
    let removed: BTreeSet<_> = before.filter(|id| !after.contains(id)).collect();
    let reviewed_ids: BTreeSet<_> = reviewed.iter().map(String::as_str).collect();
    if removed != reviewed_ids || reviewed.len() != reviewed_ids.len() {
        return Err(format!("removeIds.{kind} debe enumerar exactamente los IDs existentes que se eliminan: {removed:?}"));
    }
    Ok(())
}

fn proposed_graph(
    resolved: &ResolvedProject,
    mode: &str,
    request: &SaveRequest,
) -> Result<(Option<ArchitectureGraph>, ValidationReport), String> {
    let previous = resolved
        .cached
        .as_ref()
        .map(|cached| parse_graph_json(&cached.graph_json))
        .transpose()?;
    let graph = match mode {
        "full" => request.graph.clone().unwrap(),
        "patch" => apply_patch(previous.as_ref().unwrap(), request.patch.as_ref().unwrap())?,
        "snapshot" => previous.clone().unwrap(),
        _ => unreachable!(),
    };
    check_removed_ids(
        previous
            .iter()
            .flat_map(|old| old.nodes.iter())
            .map(|node| node.id.as_str()),
        graph.nodes.iter().map(|node| node.id.as_str()),
        &request.remove_ids.nodes,
        "nodes",
    )?;
    check_removed_ids(
        previous
            .iter()
            .flat_map(|old| old.groups.iter())
            .map(|group| group.id.as_str()),
        graph.groups.iter().map(|group| group.id.as_str()),
        &request.remove_ids.groups,
        "groups",
    )?;
    let report = validate_graph(&graph, &resolved.scan);
    if mode == "patch" && report.valid && report.graph == previous {
        return Err(
            "patch vacío o sin cambios efectivos; usa snapshot explícito si revisaste el árbol"
                .into(),
        );
    }
    Ok((previous, report))
}

fn source_paths_for(
    request: &SaveRequest,
    graph: &ArchitectureGraph,
    resolved: &ResolvedProject,
    changed: &BTreeSet<String>,
) -> Result<Vec<String>, String> {
    let known: HashSet<_> = resolved
        .scan
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect();
    if let Some(paths) = &request.source_paths {
        return paths
            .iter()
            .map(|path| {
                let normalized = normalize_relative_path(path)?;
                if !known.contains(normalized.as_str()) {
                    return Err(format!("sourcePaths no existe o está excluido: {path}"));
                }
                Ok(normalized)
            })
            .collect();
    }
    let previous = resolved
        .cached
        .as_ref()
        .and_then(|cached| serde_json::from_str::<Vec<String>>(&cached.source_paths_json).ok())
        .unwrap_or_default();
    Ok(previous
        .iter()
        .chain(changed)
        .chain(graph.nodes.iter().filter_map(|node| node.path.as_ref()))
        .chain(
            graph
                .edges
                .iter()
                .filter_map(|edge| edge.evidence_path.as_ref()),
        )
        .filter_map(|path| normalize_relative_path(path).ok())
        .filter(|path| known.contains(path.as_str()))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect())
}

fn prepare_metadata(
    conn: &Connection,
    resolved: &ResolvedProject,
    previous: Option<&ArchitectureGraph>,
    graph: &ArchitectureGraph,
    request: &SaveRequest,
) -> Result<(Vec<String>, ArtifactDiff), String> {
    let snapshot = resolved
        .generation
        .as_ref()
        .map(|generation| load_snapshot(conn, &resolved.path, generation.generation))
        .transpose()?
        .flatten();
    let (changes, paths) = match &snapshot {
        Some(files) => (
            diff_files(files, &resolved.scan.files),
            all_changed_paths(files, &resolved.scan.files),
        ),
        None => (empty_changes(resolved.scan.files.len()), BTreeSet::new()),
    };
    let impact = compute_impact(previous.unwrap_or(graph), &changes, &paths, Some(graph));
    let artifacts = artifact_diff(conn, resolved, graph, &paths, &impact)?;
    decision_maps(&request.artifacts, &artifacts)?;
    Ok((
        source_paths_for(request, graph, resolved, &paths)?,
        artifacts,
    ))
}

fn decision_maps(
    decisions: &ArtifactDecisions,
    artifacts: &ArtifactDiff,
) -> Result<(HashMap<(String, String), bool>, HashSet<(String, String)>), String> {
    let by_key: HashMap<(String, String), bool> = artifacts
        .wikis
        .iter()
        .map(|item| (("wiki".to_string(), item.key.clone()), item.invalidated))
        .chain(
            artifacts
                .flows
                .iter()
                .map(|item| (("flow".to_string(), item.key.clone()), item.invalidated)),
        )
        .collect();
    let known: HashSet<(String, String)> = by_key.keys().cloned().collect();
    let mut explicit = HashMap::new();
    for key in decisions.preserve.iter().chain(decisions.invalidate.iter()) {
        let parsed = parse_artifact_key(key)?;
        if !known.contains(&parsed) {
            return Err(format!("artefacto desconocido en decisiones: {key}"));
        }
    }
    for key in &decisions.preserve {
        let parsed = parse_artifact_key(key)?;
        if by_key.get(&parsed).copied().unwrap_or(false) {
            return Err(format!(
                "no se puede preservar un artefacto ya obsoleto o sin evidencia suficiente: {key}"
            ));
        }
        explicit.insert(parsed, true);
    }
    for key in &decisions.invalidate {
        let parsed = parse_artifact_key(key)?;
        if explicit.insert(parsed.clone(), false).is_some() {
            return Err(format!("artefacto en preserve e invalidate: {key}"));
        }
    }
    Ok((explicit, known))
}

fn persist_artifact_reviews(
    tx: &Connection,
    project_path: &str,
    generation: i64,
    current_content_hash: &str,
    updated_at: i64,
    artifacts: &ArtifactDiff,
    decisions: &ArtifactDecisions,
) -> Result<(), String> {
    let (explicit, _) = decision_maps(decisions, artifacts)?;
    for artifact in artifacts.wikis.iter().chain(artifacts.flows.iter()) {
        let key = (artifact.kind.clone(), artifact.key.clone());
        let decision = explicit.get(&key).copied();
        let invalidated = artifact.invalidated
            || decision.map_or(artifact.potentially_affected, |preserve| !preserve);
        // A preserved artifact is marked with the new content fingerprint:
        // either it was deterministically unaffected or the agent explicitly
        // attested its review.  Invalidated artifacts retain their old hash.
        let content_hash = if invalidated {
            artifact.content_hash.clone()
        } else {
            Some(current_content_hash.to_string())
        };
        cache::review_artifact(
            tx,
            project_path,
            &artifact.kind,
            &artifact.key,
            generation,
            invalidated,
            content_hash.as_deref(),
            updated_at,
        )?;
    }
    Ok(())
}

pub fn preflight_new_database(
    conn: &Connection,
    requested_path: &str,
    operation: CacheOperation,
    request: &SaveRequest,
) -> Result<(), String> {
    let mode = request_mode(request)?;
    let resolved = resolve_project(conn, requested_path)?;
    check_operation(&resolved, operation, mode, request)?;
    let review = request
        .review
        .as_ref()
        .ok_or("falta review: consulta cache status/diff")?;
    check_review(conn, &resolved, review, operation)?;
    let (previous, report) = proposed_graph(&resolved, mode, request)?;
    let graph = report
        .graph
        .ok_or_else(|| format!("grafo inválido: {}", report.errors.join("; ")))?;
    prepare_metadata(conn, &resolved, previous.as_ref(), &graph, request)?;
    Ok(())
}

/// Validate and persist a create/update request.  The graph and its snapshot
/// are written in one IMMEDIATE transaction; any error rolls both back.
pub fn save(
    conn: &Connection,
    requested_path: &str,
    operation: CacheOperation,
    request: &SaveRequest,
) -> Result<CachedDiagram, String> {
    let review = request.review.as_ref().ok_or_else(|| {
        "falta review: consulta cache status/diff y envía su token de revisión".to_string()
    })?;
    let mode = request_mode(request)?;
    let initial = resolve_project(conn, requested_path)?;
    check_operation(&initial, operation, mode, request)?;
    check_review(conn, &initial, review, operation)?;

    let build = |resolved: &ResolvedProject| {
        let (previous, report) = proposed_graph(resolved, mode, request)?;
        let graph = report
            .graph
            .ok_or_else(|| format!("grafo inválido: {}", report.errors.join("; ")))?;
        let (source_paths, artifacts) =
            prepare_metadata(conn, resolved, previous.as_ref(), &graph, request)?;
        Ok::<_, String>((graph, source_paths, artifacts))
    };
    build(&initial)?;

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("no se pudo iniciar la transacción de caché: {e}"))?;
    let result = (|| -> Result<CachedDiagram, String> {
        // Re-resolve using the same connection while the write lock is held.
        // This catches both project edits and another agent/desktop writer.
        let current = resolve_project(&tx, requested_path)?;
        check_review(&tx, &current, review, operation)?;
        check_operation(&current, operation, mode, request)?;
        let (graph, source_paths, artifacts) = build(&current)?;
        let previous = current.cached.as_ref();
        let generation = match operation {
            CacheOperation::Create => 1,
            CacheOperation::Update => current
                .generation
                .as_ref()
                .map(|item| item.generation + 1)
                .unwrap_or(1),
        };
        let updated_at = now_millis().max(
            previous
                .map(|item| item.updated_at.saturating_add(1))
                .unwrap_or(0),
        );
        let model = request
            .model
            .clone()
            .or_else(|| previous.map(|item| item.model.clone()))
            .unwrap_or_else(|| "coding-agent".to_string());
        let source_paths_json = serde_json::to_string(&source_paths)
            .map_err(|e| format!("no se pudo serializar sourcePaths: {e}"))?;
        let graph_json = serde_json::to_string(&graph)
            .map_err(|e| format!("no se pudo serializar el grafo: {e}"))?;
        let mermaid_code = compile_graph_to_mermaid(&graph);
        let item = CachedDiagram {
            project_path: current.path.clone(),
            tree_hash: current.scan.tree_hash.clone(),
            model,
            explanation: graph.explanation.clone(),
            graph_json,
            mermaid_code,
            source_paths_json,
            updated_at,
            generation: Some(generation),
            content_hash: Some(current.scan.content_hash.clone()),
            scan_hash: Some(current.scan.scan_hash.clone()),
            ..Default::default()
        };
        cache::ensure_schema(&tx)?;
        cache::put_diagram(&tx, &item)?;
        tx.execute(
            "INSERT INTO cache_generations \
             (project_path, generation, tree_hash, content_hash, scan_hash, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(project_path) DO UPDATE SET \
               generation = excluded.generation, tree_hash = excluded.tree_hash, \
               content_hash = excluded.content_hash, scan_hash = excluded.scan_hash, \
               created_at = excluded.created_at",
            params![
                current.path,
                generation,
                current.scan.tree_hash,
                current.scan.content_hash,
                current.scan.scan_hash,
                updated_at
            ],
        )
        .map_err(|e| format!("error guardando la generación de caché: {e}"))?;
        // Only the current snapshot is needed for the next incremental diff;
        // old rows are removed in the same transaction, never before commit.
        tx.execute(
            "DELETE FROM cache_snapshots WHERE project_path = ?1",
            params![current.path],
        )
        .map_err(|e| format!("error limpiando snapshots anteriores: {e}"))?;
        for file in &current.scan.files {
            tx.execute(
                "INSERT INTO cache_snapshots \
                 (project_path, generation, path, size, mtime_ns, content_hash) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    current.path,
                    generation,
                    file.path,
                    file.size as i64,
                    file.mtime_ns,
                    file.content_hash
                ],
            )
            .map_err(|e| format!("error guardando snapshot de {}: {e}", file.path))?;
        }
        persist_artifact_reviews(
            &tx,
            &current.path,
            generation,
            &current.scan.content_hash,
            updated_at,
            &artifacts,
            &request.artifacts,
        )?;
        // El índice de símbolos se mantiene en la misma transacción usando
        // los content hashes del escaneo que alimenta el snapshot: se
        // reextrae solo lo cambiado y se mantiene la atomicidad del guardado.
        crate::symbol_index::update_index(
            &tx,
            &current.path,
            &current.scan,
            &managed_dirs_for_connection(&tx, &current.path),
        )?;
        Ok(item)
    })();
    match result {
        Ok(item) => {
            tx.commit()
                .map_err(|e| format!("error confirmando la caché: {e}"))?;
            Ok(item)
        }
        Err(error) => {
            let _ = tx.rollback();
            Err(error)
        }
    }
}

/// Persist a full architecture graph generated by the desktop app.
///
/// Desktop generation performs a full source review and privacy audit; the LLM
/// may legitimately replace existing component/group IDs on full regeneration.
/// Concurrency safety is still enforced by checking the review token captured
/// before generation against the current cache and tree inside the transaction.
pub fn save_desktop_diagram(
    conn: &Connection,
    item: &CachedDiagram,
) -> Result<CachedDiagram, String> {
    let graph: ArchitectureGraph =
        serde_json::from_str(&item.graph_json).map_err(|e| format!("grafo JSON inválido: {e}"))?;
    if graph.nodes.is_empty() {
        return Err("No se puede guardar un diagrama sin componentes".into());
    }
    let disconnected = graph.nodes.len() > 1 && !graph.edges.iter().any(|e| e.from != e.to);
    let existing = cache::get_diagram(conn, &item.project_path)?;
    let (operation, remove_ids) = match existing {
        Some(prev) => {
            let mut removed = RemovedIds::default();
            if let Ok(prev_graph) = parse_graph_json(&prev.graph_json) {
                if disconnected && prev_graph.edges.iter().any(|e| e.from != e.to) {
                    return Err("La regeneración perdió todas las conexiones. Se conservó el diagrama anterior.".into());
                }
                let next_nodes: HashSet<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
                let next_groups: HashSet<&str> =
                    graph.groups.iter().map(|g| g.id.as_str()).collect();
                removed.nodes = prev_graph
                    .nodes
                    .into_iter()
                    .map(|n| n.id)
                    .filter(|id| !next_nodes.contains(id.as_str()))
                    .collect();
                removed.groups = prev_graph
                    .groups
                    .into_iter()
                    .map(|g| g.id)
                    .filter(|id| !next_groups.contains(id.as_str()))
                    .collect();
            }
            (CacheOperation::Update, removed)
        }
        None => (CacheOperation::Create, RemovedIds::default()),
    };
    let review = cache::models_review_for_desktop(item);
    let request = SaveRequest {
        graph: Some(graph),
        review: Some(review),
        model: Some(item.model.clone()),
        source_paths: serde_json::from_str(&item.source_paths_json).ok(),
        baseline_reviewed: true,
        remove_ids,
        ..SaveRequest::default()
    };
    save(conn, &item.project_path, operation, &request)
}

/// Parse either a wrapped save request or a bare ArchitectureGraph.  Bare
/// graphs are convenient for `cache validate` and `cache create`.
pub fn parse_save_request(input: &str) -> Result<SaveRequest, String> {
    if input.len() as u64 > MAX_INPUT_BYTES {
        return Err(format!(
            "la entrada supera el límite de {MAX_INPUT_BYTES} bytes"
        ));
    }
    let value: Value =
        serde_json::from_str(input).map_err(|e| format!("JSON de entrada inválido: {e}"))?;
    if value.get("explanation").is_some()
        || value.get("groups").is_some()
        || value.get("nodes").is_some()
        || value.get("edges").is_some()
    {
        let graph: ArchitectureGraph =
            serde_json::from_str(input).map_err(|e| format!("ArchitectureGraph inválido: {e}"))?;
        Ok(SaveRequest {
            graph: Some(graph),
            ..SaveRequest::default()
        })
    } else {
        serde_json::from_str(input).map_err(|e| format!("solicitud de caché inválida: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn graph() -> ArchitectureGraph {
        serde_json::from_value(serde_json::json!({
            "explanation": "Arquitectura de prueba suficientemente descriptiva",
            "groups": [{"id": "core", "label": "Core"}, {"id": "other", "label": "Other"}],
            "nodes": [
                {"id": "api", "label": "API", "groupId": "core", "shape": "box", "path": "src/api.rs", "summary": "API de prueba"},
                {"id": "db", "label": "DB", "groupId": "core", "shape": "database", "path": "src/db.rs", "summary": "Base de datos"}
            ],
            "edges": [{"from": "api", "to": "db", "label": "reads", "style": "solid", "evidencePath": "src/api.rs"}]
        })).unwrap()
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        write(&project.join("src/api.rs"), "pub fn api() {}\n");
        write(&project.join("src/db.rs"), "pub fn db() {}\n");
        let db = dir.path().join("cache.db");
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        let path = project.to_string_lossy().into_owned();
        (dir, project, conn, path)
    }

    fn request_for(conn: &Connection, path: &str, graph: ArchitectureGraph) -> SaveRequest {
        let status = status(conn, path).unwrap();
        SaveRequest {
            graph: Some(graph),
            review: Some(status.review),
            ..SaveRequest::default()
        }
    }

    #[test]
    fn create_status_diff_and_snapshot_are_incremental() {
        let (_dir, project, conn, path) = fixture();
        let created = save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        assert_eq!(created.generation, Some(1));
        assert_eq!(status(&conn, &path).unwrap().status, "fresh");
        assert!(status(&conn, &path).unwrap().snapshot_available);

        write(
            &project.join("src/api.rs"),
            "pub fn api() { println!(\"new\"); }\n",
        );
        write(&project.join("src/new.rs"), "pub fn new() {}\n");
        let diff = diff(&conn, &path).unwrap();
        assert_eq!(diff.changes.modified.len(), 1);
        assert_eq!(diff.changes.added.len(), 1);
        assert!(diff.affected_components.iter().any(|node| node.id == "api"));
        assert!(diff.affected_edges.iter().any(|edge| edge.from == "api"));

        let mut update = request_for(&conn, &path, graph());
        update.review = Some(diff.review.clone());
        let updated = save(&conn, &path, CacheOperation::Update, &update).unwrap();
        assert_eq!(updated.generation, Some(2));
        assert_eq!(status(&conn, &path).unwrap().status, "fresh");
    }

    #[test]
    fn rename_is_unambiguous_and_content_touch_is_unchanged() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        fs::rename(project.join("src/db.rs"), project.join("src/store.rs")).unwrap();
        let diff = diff(&conn, &path).unwrap();
        assert_eq!(diff.changes.renamed.len(), 1);
        assert_eq!(diff.changes.renamed[0].from, "src/db.rs");
        assert_eq!(diff.changes.renamed[0].to, "src/store.rs");
        assert!(diff.changes.added.is_empty());
        assert!(diff.changes.deleted.is_empty());
    }

    #[test]
    fn invalid_graph_and_stale_review_do_not_destroy_previous_cache() {
        let (_dir, project, conn, path) = fixture();
        let original = save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        let mut bad = graph();
        bad.edges[0].to = "missing".into();
        let request = request_for(&conn, &path, bad);
        assert!(save(&conn, &path, CacheOperation::Update, &request).is_err());
        assert_eq!(
            cache::get_diagram(&conn, &path)
                .unwrap()
                .unwrap()
                .graph_json,
            original.graph_json
        );

        let status = status(&conn, &path).unwrap();
        let mut request = request_for(&conn, &path, graph());
        request.review = Some(status.review);
        write(&project.join("src/api.rs"), "changed during review\n");
        assert!(save(&conn, &path, CacheOperation::Update, &request).is_err());
        assert_eq!(
            cache::get_diagram(&conn, &path)
                .unwrap()
                .unwrap()
                .graph_json,
            original.graph_json
        );
    }

    #[test]
    fn patch_preserves_untouched_ids_and_snapshot_only_preserves_graph() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        write(
            &project.join("src/api.rs"),
            "pub fn api() { /* internal */ }\n",
        );
        let diff = diff(&conn, &path).unwrap();
        let patch = GraphPatch {
            nodes: PatchCollection {
                upsert: vec![DiagramNode {
                    id: "api".into(),
                    label: "API actualizada".into(),
                    group_id: Some("core".into()),
                    shape: NodeShape::Box,
                    path: Some("src/api.rs".into()),
                    summary: "API actualizada".into(),
                }],
                remove: vec![],
            },
            ..GraphPatch::default()
        };
        let request = SaveRequest {
            patch: Some(patch),
            review: Some(diff.review),
            ..SaveRequest::default()
        };
        let updated = save(&conn, &path, CacheOperation::Update, &request).unwrap();
        let saved_graph = parse_graph_json(&updated.graph_json).unwrap();
        assert_eq!(saved_graph.nodes.len(), 2);
        assert!(saved_graph.nodes.iter().any(|node| node.id == "db"));

        let status = status(&conn, &path).unwrap();
        let request = SaveRequest {
            snapshot_only: true,
            review: Some(status.review),
            ..SaveRequest::default()
        };
        let snapshot = save(&conn, &path, CacheOperation::Update, &request).unwrap();
        assert_eq!(snapshot.graph_json, updated.graph_json);
    }

    #[test]
    fn legacy_cache_requires_baseline_and_validate_is_read_only() {
        let (_dir, project, conn, path) = fixture();
        let scan = scanner::compute_tree_hash_and_scan(&project).unwrap();
        cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: path.clone(),
                tree_hash: scan.tree_hash,
                model: "old".into(),
                explanation: graph().explanation,
                graph_json: serde_json::to_string(&graph()).unwrap(),
                mermaid_code: "flowchart TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 42,
                ..Default::default()
            },
        )
        .unwrap();
        let legacy_status = status(&conn, &path).unwrap();
        assert!(legacy_status.baseline_required);
        assert!(!legacy_status.snapshot_available);
        assert!(diff(&conn, &path).unwrap().baseline_required);
        let request = SaveRequest {
            snapshot_only: true,
            review: Some(legacy_status.review),
            ..SaveRequest::default()
        };
        assert!(save(&conn, &path, CacheOperation::Update, &request).is_err());
        let request = SaveRequest {
            snapshot_only: true,
            baseline_reviewed: true,
            review: Some(status(&conn, &path).unwrap().review),
            ..SaveRequest::default()
        };
        save(&conn, &path, CacheOperation::Update, &request).unwrap();
        assert!(status(&conn, &path).unwrap().snapshot_available);
    }

    #[test]
    fn changes_without_architectural_impact_can_update_only_snapshot() {
        let (_dir, project, conn, path) = fixture();
        let created = save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        // An unmapped documentation change is visible to the agent, but does
        // not mutate any existing component or relationship by itself.
        write(&project.join("docs/internal.md"), "internal notes\n");
        let diff = diff(&conn, &path).unwrap();
        assert_eq!(diff.changes.added.len(), 1);
        assert!(diff.affected_components.is_empty());
        let review = diff.review;
        let request = SaveRequest {
            snapshot_only: true,
            review: Some(review),
            ..SaveRequest::default()
        };
        let updated = save(&conn, &path, CacheOperation::Update, &request).unwrap();
        assert_eq!(updated.graph_json, created.graph_json);
        assert_eq!(updated.generation, Some(2));
        assert_eq!(status(&conn, &path).unwrap().status, "fresh");
    }

    #[test]
    fn multi_component_change_reports_neighbors_and_evidence() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        write(&project.join("src/api.rs"), "pub fn api() { db(); }\n");
        write(&project.join("src/db.rs"), "pub fn db() { api(); }\n");
        let diff = diff(&conn, &path).unwrap();
        assert_eq!(diff.changes.modified.len(), 2);
        assert!(diff.affected_components.iter().any(|node| node.id == "api"));
        assert!(diff.affected_components.iter().any(|node| node.id == "db"));
        assert!(diff
            .affected_edges
            .iter()
            .any(|edge| edge.from == "api" && edge.to == "db"));
        assert!(diff.evidence_paths.contains(&"src/api.rs".to_string()));
        assert!(diff
            .affected_subsystems
            .iter()
            .any(|group| group.id == "core"));
    }

    #[test]
    fn concurrent_agent_with_same_review_is_rejected_without_losing_winner() {
        let (dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        write(
            &project.join("src/api.rs"),
            "pub fn api() { /* reviewed */ }\n",
        );
        let review = diff(&conn, &path).unwrap().review;
        let request = SaveRequest {
            snapshot_only: true,
            review: Some(review),
            ..SaveRequest::default()
        };
        // A separate SQLite connection represents another agent/desktop.
        let other = cache::init_db_for_maintenance(&dir.path().join("cache.db")).unwrap();
        save(&other, &path, CacheOperation::Update, &request).unwrap();
        let error = save(&conn, &path, CacheOperation::Update, &request).unwrap_err();
        assert!(error.contains("conflicto"), "{error}");
        let current = cache::get_diagram(&conn, &path).unwrap().unwrap();
        assert_eq!(current.generation, Some(2));
        assert_eq!(status(&conn, &path).unwrap().status, "fresh");
        drop(project);
    }

    #[test]
    fn artifact_invalidation_is_selective_and_preserves_chat_and_instructions() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        let scan = scanner::compute_tree_hash_and_scan(&project).unwrap();
        cache::put_subsystem_wiki(
            &conn,
            &crate::models::SubsystemWiki {
                project_path: path.clone(),
                group_id: "core".into(),
                tree_hash: scan.tree_hash.clone(),
                model: "test".into(),
                markdown: "wiki".into(),
                graph_json: serde_json::to_string(&graph()).unwrap(),
                mermaid_code: "flowchart TD".into(),
                updated_at: 10,
                content_hash: Some(scan.content_hash.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        cache::put_subsystem_wiki(&conn, &crate::models::SubsystemWiki {
            project_path: path.clone(), group_id: "other".into(), tree_hash: scan.tree_hash.clone(),
            model: "test".into(), markdown: "other wiki".into(), graph_json: "{\"explanation\":\"other subsystem explanation\",\"groups\":[],\"nodes\":[],\"edges\":[]}".into(),
            mermaid_code: "flowchart TD".into(), updated_at: 11,
            content_hash: Some(scan.content_hash.clone()), ..Default::default()
        }).unwrap();
        cache::put_sequence_flow(&conn, &crate::models::SequenceFlowRecord {
            project_path: path.clone(), flow_key: "request".into(), query: "request".into(), tree_hash: scan.tree_hash.clone(),
            model: "test".into(), sequence_json: "{\"title\":\"Request\",\"summary\":\"flow\",\"participants\":[{\"id\":\"api\",\"label\":\"API\",\"path\":\"src/api.rs\"},{\"id\":\"db\",\"label\":\"DB\",\"path\":\"src/db.rs\"}],\"steps\":[{\"from\":\"api\",\"to\":\"db\",\"message\":\"read\",\"style\":\"solid\",\"evidencePath\":\"src/api.rs\"}]}".into(),
            mermaid_code: "sequenceDiagram".into(), updated_at: 12,
            content_hash: Some(scan.content_hash.clone()), ..Default::default()
        }).unwrap();
        cache::set_instructions(&conn, &path, "keep these instructions").unwrap();
        cache::append_chat_message(&conn, &path, "user", "keep this chat", None, 1, 0).unwrap();
        write(&project.join("src/api.rs"), "pub fn api() { db(); }\n");
        let diff = diff(&conn, &path).unwrap();
        let request = SaveRequest {
            snapshot_only: true,
            review: Some(diff.review),
            ..SaveRequest::default()
        };
        save(&conn, &path, CacheOperation::Update, &request).unwrap();
        assert!(
            cache::get_subsystem_wiki(&conn, &path, "core")
                .unwrap()
                .unwrap()
                .invalidated
        );
        assert!(
            !cache::get_subsystem_wiki(&conn, &path, "other")
                .unwrap()
                .unwrap()
                .invalidated
        );
        assert!(
            cache::get_sequence_flow(&conn, &path, "request")
                .unwrap()
                .unwrap()
                .invalidated
        );
        assert_eq!(
            cache::get_instructions(&conn, &path).unwrap(),
            "keep these instructions"
        );
        assert_eq!(cache::list_chat_messages(&conn, &path).unwrap().len(), 1);
    }

    #[test]
    fn mermaid_matches_frontend_contract_and_validation_rejects_bad_refs() {
        let graph = graph();
        let mermaid = compile_graph_to_mermaid(&graph);
        assert!(
            mermaid.contains("    direction TB\n      node_api[\"API\napi.rs\"]"),
            "{mermaid}"
        );
        assert!(
            mermaid.contains("  node_api --> |\"reads\"| node_db"),
            "{mermaid}"
        );
        assert!(mermaid.contains(
            "classDef tone0 fill:#1e3a5f,stroke:#3b82f6,color:#e0e7ff,stroke-width:2px;"
        ));
        let (_dir, _project, conn, path) = fixture();
        let mut invalid = graph.clone();
        invalid.nodes[0].group_id = Some("missing".into());
        let report = validate(
            &conn,
            &path,
            &SaveRequest {
                graph: Some(invalid),
                ..Default::default()
            },
            false,
            false,
        )
        .unwrap();
        assert!(!report.valid);
        assert!(report.errors.iter().any(|error| error.contains("groupId")));
    }

    #[test]
    fn bounded_diff_keeps_total_counts_and_all_impact_paths() {
        let previous = (0..(MAX_DIFF_PATHS_PER_KIND + 5))
            .map(|index| FileEntry {
                path: format!("src/file{index}.rs"),
                size: 1,
                is_dir: false,
                mtime_ns: index as i64,
                content_hash: format!("old{index}"),
            })
            .collect::<Vec<_>>();
        let current = previous
            .iter()
            .map(|file| FileEntry {
                content_hash: format!("new{}", file.path),
                ..file.clone()
            })
            .collect::<Vec<_>>();
        let changes = diff_files(&previous, &current);
        assert!(changes.truncated);
        assert_eq!(changes.total_modified, MAX_DIFF_PATHS_PER_KIND + 5);
        assert_eq!(changes.modified.len(), MAX_DIFF_PATHS_PER_KIND);
        assert_eq!(
            all_changed_paths(&previous, &current).len(),
            MAX_DIFF_PATHS_PER_KIND + 5
        );
        assert_eq!(
            summary_for(&changes, current.len()).modified,
            MAX_DIFF_PATHS_PER_KIND + 5
        );
    }

    #[test]
    fn desktop_rejects_lost_connections_without_replacing_cache() {
        let (_dir, _project, conn, path) = fixture();
        let before = save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        let mut item = cache::get_diagram(&conn, &path).unwrap().unwrap();
        let mut candidate = graph();
        candidate.edges[0].to = candidate.edges[0].from.clone();
        for _ in 0..2 {
            item.graph_json = serde_json::to_string(&candidate).unwrap();
            let error = save_desktop_diagram(&conn, &item).unwrap_err();
            assert!(error.contains("perdió todas las conexiones"), "{error}");
            let current = cache::get_diagram(&conn, &path).unwrap().unwrap();
            assert_eq!(current.generation, before.generation);
            assert_eq!(current.graph_json, before.graph_json);
            candidate.edges.clear();
        }
        candidate.nodes.clear();
        item.graph_json = serde_json::to_string(&candidate).unwrap();
        assert!(save_desktop_diagram(&conn, &item)
            .unwrap_err()
            .contains("sin componentes"));
    }

    #[test]
    fn graph_with_persisted_quality_round_trips() {
        // La app persiste metadatos de calidad dentro del graphJson
        // (Fase 0 del plan de diagramas); el contrato estricto debe aceptarlos.
        let mut value = serde_json::to_value(graph()).unwrap();
        value["quality"] = serde_json::json!({
            "report": {"nodeCount": 2},
            "coverage": {"knownCount": 2, "coveredCount": 2},
            "attempts": 1,
            "tier": 2,
            "generationVersion": 1
        });
        let json = serde_json::to_string(&value).unwrap();
        let parsed = parse_graph_json(&json).unwrap();
        let reparsed = serde_json::to_value(&parsed).unwrap();
        assert_eq!(reparsed["quality"]["generationVersion"], 1);
        assert_eq!(reparsed["quality"]["tier"], 2);
        // Sin quality (grafos legacy), la serialización no cambia.
        let legacy = serde_json::to_string(&graph()).unwrap();
        assert!(!legacy.contains("\"quality\""));
    }

    #[test]
    fn desktop_review_uses_captured_base_and_rejects_later_cache_write() {
        let (dir, project, conn, path) = fixture();
        let scan = scanner::compute_tree_hash_and_scan(&project).unwrap();
        let status = status(&conn, &path).unwrap();
        let item = CachedDiagram {
            project_path: path.clone(),
            tree_hash: scan.tree_hash.clone(),
            content_hash: Some(scan.content_hash.clone()),
            scan_hash: Some(scan.scan_hash.clone()),
            model: "desktop-model".into(),
            explanation: graph().explanation,
            graph_json: serde_json::to_string(&graph()).unwrap(),
            mermaid_code: "flowchart TD".into(),
            source_paths_json: "[]".into(),
            updated_at: 100,
            base_generation: status.review.base_generation,
            base_updated_at: status.review.base_updated_at,
            base_tree_hash: status.review.base_tree_hash.clone(),
            base_graph_hash: status.review.base_graph_hash.clone(),
            expected_artifacts_hash: status.review.expected_artifacts_hash.clone(),
            ..Default::default()
        };
        let review = cache::models_review_for_desktop(&item);
        let request = SaveRequest {
            graph: Some(graph()),
            review: Some(review),
            model: Some("desktop-model".into()),
            ..Default::default()
        };
        let saved = save(&conn, &path, CacheOperation::Create, &request).unwrap();
        assert_eq!(saved.generation, Some(1));
        assert_eq!(saved.model, "desktop-model");

        // A second desktop/agent writer using the captured base must fail.
        let other = cache::init_db_for_maintenance(&dir.path().join("cache.db")).unwrap();
        let mut stale_item = item.clone();
        stale_item.base_generation = Some(1);
        stale_item.base_updated_at = Some(saved.updated_at);
        stale_item.base_tree_hash = Some(saved.tree_hash.clone());
        stale_item.base_graph_hash = Some(graph_hash(&saved.graph_json));
        stale_item.expected_artifacts_hash =
            Some(cache::artifact_fingerprint(&other, &path).unwrap());
        let stale_review = cache::models_review_for_desktop(&stale_item);
        let stale_request = SaveRequest {
            graph: Some(graph()),
            review: Some(stale_review),
            ..Default::default()
        };
        // The first request is still a create and must not overwrite.
        assert!(save(&other, &path, CacheOperation::Create, &request).is_err());
        // Even a correctly formed update with an old scan is rejected if the
        // project changed after its review.
        write(
            &project.join("src/api.rs"),
            "changed after desktop review\n",
        );
        assert!(save(&other, &path, CacheOperation::Update, &stale_request).is_err());
        assert_eq!(
            cache::get_diagram(&conn, &path)
                .unwrap()
                .unwrap()
                .generation,
            Some(1)
        );
    }

    #[test]
    fn sensitive_and_ignored_files_never_enter_snapshots() {
        let (_dir, project, conn, path) = fixture();
        write(&project.join(".gitignore"), "ignored.txt\n");
        write(&project.join("ignored.txt"), "ignored\n");
        write(&project.join(".env"), "SECRET=synthetic\n");
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path, graph()),
        )
        .unwrap();
        let generation = cache::get_cache_generation(&conn, &path).unwrap().unwrap();
        let snapshot = load_snapshot(&conn, &path, generation.generation)
            .unwrap()
            .unwrap();
        assert!(!snapshot
            .iter()
            .any(|file| file.path == ".env" || file.path == "ignored.txt"));
        assert!(!snapshot.iter().any(|file| file.content_hash.is_empty()));
    }
}
