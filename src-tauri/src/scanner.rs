use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use ignore::{ParallelVisitor, ParallelVisitorBuilder, WalkBuilder, WalkState};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::files::ConfinedRoot;
use crate::models::{CacheStatus, CodeSearchHit, FileEntry, ProjectScan, ProjectSummary};

const README_MAX_BYTES: u64 = 750 * 1024;
const MAX_HASH_BYTES_PER_FILE: u64 = 16 * 1024 * 1024;
const MAX_SCAN_DURATION: Duration = Duration::from_secs(30);
const SEARCH_MAX_FILES_SCANNED: usize = 5_000;
const SEARCH_MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const SEARCH_MAX_DURATION: Duration = Duration::from_secs(10);
#[cfg(unix)]
const HARDLINK_SCAN_MAX_ENTRIES: usize = 25_000;

const IGNORED_SEGMENTS: [&str; 11] = [
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    ".cache",
    "vendor",
];

fn segments(rel_path: &str) -> Vec<String> {
    rel_path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .map(|s| s.to_string())
        .collect()
}

fn to_posix_rel(project_path: &Path, entry_path: &Path) -> Option<String> {
    let rel = entry_path.strip_prefix(project_path).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        parts.push(comp.as_os_str().to_string_lossy().into_owned());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub fn is_sensitive_path(rel_path: &str) -> bool {
    let segs = segments(rel_path);
    for seg in &segs {
        let lower = seg.to_lowercase();
        if lower == ".env"
            || lower.starts_with(".env.")
            || lower.ends_with(".env")
            || lower.contains("secret")
            || lower.contains("credential")
            || lower.contains("password")
        {
            return true;
        }
    }
    let Some(base) = segs.last() else {
        return false;
    };
    let lower = base.to_lowercase();
    if lower == ".npmrc"
        || lower == ".pypirc"
        || lower == ".netrc"
        || lower == "kubeconfig"
        || (lower.contains("private") && lower.contains("key"))
        || lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.starts_with("id_ecdsa")
    {
        return true;
    }
    for ext in [
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".crt",
        ".cer",
        ".der",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

pub fn is_ignored_segment(rel_path: &str) -> bool {
    segments(rel_path)
        .iter()
        .any(|seg| IGNORED_SEGMENTS.contains(&seg.as_str()))
}

fn is_gitignore_file(rel_path: &str) -> bool {
    segments(rel_path)
        .last()
        .map(|s| s == ".gitignore" || s == ".ignore")
        .unwrap_or(false)
}

/// Indica si el destino resuelto queda excluido por una regla de
/// `.gitignore`/`.ignore` del proyecto. Se evalúa el destino por prefijos,
/// de la raíz al archivo, igual que el recorrido con `WalkBuilder`: si un
/// directorio ancestro queda ignorado, el destino queda excluido aunque
/// una regla posterior re-incluya el archivo. Para cada prefijo decide el
/// matcher más profundo aplicable (en el mismo nivel, `.ignore` prevalece
/// sobre `.gitignore`).
pub(crate) fn is_resolved_gitignored(canonical_root: &Path, canonical: &Path) -> bool {
    let Ok(rel) = canonical.strip_prefix(canonical_root) else {
        return false;
    };
    let components: Vec<_> = rel.components().collect();
    let mut prefix = canonical_root.to_path_buf();
    for (idx, comp) in components.iter().enumerate() {
        prefix.push(comp.as_os_str());
        let is_dir = idx + 1 < components.len();
        let mut decision: Option<bool> = None;
        let mut dir = prefix.parent();
        while let Some(current) = dir {
            for name in [".ignore", ".gitignore"] {
                let candidate = current.join(name);
                if candidate.is_file() {
                    let (matcher, _) = ignore::gitignore::Gitignore::new(&candidate);
                    let matched = matcher.matched(&prefix, is_dir);
                    if matched.is_ignore() {
                        decision = Some(true);
                        break;
                    }
                    if matched.is_whitelist() {
                        decision = Some(false);
                        break;
                    }
                }
            }
            if decision.is_some() || current == canonical_root {
                break;
            }
            dir = current.parent();
        }
        if decision == Some(true) {
            return true;
        }
    }
    false
}

/// Política de exclusión sobre el destino efectivo de una ruta ya resuelta
/// (symlinks/alias incluidos): sensibilidad, segmento ignorado y reglas
/// `.gitignore`/`.ignore` del proyecto. Escaneo, búsqueda y lectura
/// comparten este criterio para que un objeto excluido lo quede tanto por
/// su nombre directo como a través de un alias interno.
pub(crate) fn is_excluded_resolved_path(canonical_root: &Path, canonical: &Path) -> bool {
    let Some(rel) = to_posix_rel(canonical_root, canonical) else {
        return true;
    };
    is_sensitive_path(&rel)
        || is_ignored_segment(&rel)
        || is_resolved_gitignored(canonical_root, canonical)
}

fn mtime_ns(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Recopila `(dev, ino)` de archivos excluidos (sensibles, en segmentos
/// ignorados, gitignored o en directorios gestionados) que tengan múltiples
/// enlaces duros (`nlink > 1`). Solo se invoca perezosamente cuando se encuentra
/// un archivo candidato con `nlink > 1`, evitando costo en proyectos normales.
#[cfg(unix)]
pub(crate) fn collect_excluded_hardlink_identities(
    canonical_root: &Path,
    managed_dirs: &[PathBuf],
) -> HashSet<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;

    let mut excluded = HashSet::new();
    let mut visited = 0usize;
    let walker = WalkBuilder::new(canonical_root)
        .hidden(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .ignore(false)
        .parents(false)
        .follow_links(false)
        .build();

    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        visited += 1;
        if visited > HARDLINK_SCAN_MAX_ENTRIES {
            break;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.nlink() <= 1 {
            continue;
        }
        let path = entry.path();
        let is_excluded = crate::cache::path_is_in_managed_dirs(path, managed_dirs)
            || is_excluded_resolved_path(canonical_root, path);
        if is_excluded {
            excluded.insert((meta.dev(), meta.ino()));
        }
    }
    excluded
}

#[cfg(unix)]
pub(crate) fn is_hardlink_to_excluded(
    metadata: &std::fs::Metadata,
    canonical_root: &Path,
    managed_dirs: &[PathBuf],
    cache: &mut Option<HashSet<(u64, u64)>>,
) -> bool {
    use std::os::unix::fs::MetadataExt;

    if metadata.nlink() <= 1 {
        return false;
    }
    let set = cache
        .get_or_insert_with(|| collect_excluded_hardlink_identities(canonical_root, managed_dirs));
    set.contains(&(metadata.dev(), metadata.ino()))
}

/// Hashes the opened, confined file rather than trusting a path reopened later.
/// No source bytes are returned or persisted; only the digest enters a snapshot.
pub fn hash_confined_file(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
) -> Option<String> {
    let mut file =
        crate::files::open_confined_file(canonical_root, canonical, managed_dirs, u64::MAX)?;
    let size = file.metadata().ok()?.len();
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut remaining = MAX_HASH_BYTES_PER_FILE;
    let mut truncated = false;
    while remaining > 0 {
        let to_read = (buffer.len() as u64).min(remaining) as usize;
        let count = file.read(&mut buffer[..to_read]).ok()?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        remaining = remaining.saturating_sub(count as u64);
    }
    if size > MAX_HASH_BYTES_PER_FILE {
        truncated = true;
    }
    if truncated {
        hasher.update(b"\0archview:truncated:");
        hasher.update(size.to_le_bytes());
    }
    Some(hex::encode(hasher.finalize()))
}

/// Abre el archivo confinado una sola vez, reutiliza el `Metadata` del
/// descriptor abierto (eliminando el `stat` previo, un segundo `fstat` y la
/// ventana TOCTOU) y calcula el SHA-256 sobre el mismo descriptor. El caller
/// ya aplicó las reglas de exclusión y `.gitignore` sobre el destino resuelto,
/// por eso se usa `open_confined_file_prechecked_with_metadata`.
/// Devuelve `(content_hash, size, mtime_ns, metadata)`.
fn hash_confined_file_with_metadata(
    root: &ConfinedRoot,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    buffer: &mut [u8],
) -> Option<(String, u64, i64, std::fs::Metadata)> {
    let (mut file, metadata) = crate::files::open_confined_file_prechecked_with_metadata(
        root,
        canonical,
        managed_dirs,
        u64::MAX,
    )?;
    let size = metadata.len();
    let mtime = mtime_ns(&metadata);
    let mut hasher = Sha256::new();
    let mut remaining = MAX_HASH_BYTES_PER_FILE;
    while remaining > 0 {
        let to_read = (buffer.len() as u64).min(remaining) as usize;
        let count = file.read(&mut buffer[..to_read]).ok()?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        remaining = remaining.saturating_sub(count as u64);
    }
    if size > MAX_HASH_BYTES_PER_FILE {
        hasher.update(b"\0archview:truncated:");
        hasher.update(size.to_le_bytes());
    }
    Some((hex::encode(hasher.finalize()), size, mtime, metadata))
}

fn compute_tree_hash(entries: &[FileEntry]) -> String {
    let mut hasher = Sha256::new();
    for file in entries {
        let mtime = file.mtime_ns / 1_000_000_000;
        hasher.update(file.path.as_bytes());
        hasher.update([0u8]);
        hasher.update(file.size.to_string().as_bytes());
        hasher.update([0u8]);
        hasher.update(mtime.to_string().as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn compute_content_hash(files: &[FileEntry]) -> String {
    let mut hasher = Sha256::new();
    for file in files {
        hasher.update(file.path.as_bytes());
        hasher.update([0u8]);
        hasher.update(file.content_hash.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn compute_scan_hash(files: &[FileEntry]) -> String {
    let mut hasher = Sha256::new();
    for file in files {
        hasher.update(file.path.as_bytes());
        hasher.update([0u8]);
        hasher.update(file.size.to_string().as_bytes());
        hasher.update([0u8]);
        hasher.update(file.mtime_ns.to_string().as_bytes());
        hasher.update([0u8]);
        hasher.update(file.content_hash.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn readme_priority(rel: &str) -> Option<usize> {
    if rel.contains('/') {
        return None;
    }
    let lower = rel.to_lowercase();
    if !lower.starts_with("readme") {
        return None;
    }
    const PRIORITY: [&str; 8] = [
        "readme.md",
        "readme.txt",
        "readme.rst",
        "readme",
        "readme.markdown",
        "readme.org",
        "readme.adoc",
        "readme.text",
    ];
    PRIORITY
        .iter()
        .position(|c| *c == lower)
        .or(Some(PRIORITY.len()))
}

pub fn compute_tree_hash_and_scan(project_path: &Path) -> Result<ProjectScan, String> {
    compute_tree_hash_and_scan_with_exclusions(
        project_path,
        &crate::cache::effective_managed_data_dirs(),
    )
}

#[derive(Default)]
struct ScanAccumulator {
    entries: Vec<FileEntry>,
    #[cfg(unix)]
    multi_link_identities: Vec<(String, u64, u64)>,
    excluded_sensitive_count: usize,
    total_files_scanned: usize,
}

#[derive(Clone, Copy)]
struct ScanContext<'a> {
    root: &'a ConfinedRoot,
    project_path: &'a Path,
    canonical_root: &'a Path,
    managed_dirs: &'a [PathBuf],
    started_at: Instant,
    output: &'a Mutex<ScanAccumulator>,
}

impl<'a> ParallelVisitorBuilder<'a> for ScanContext<'a> {
    fn build(&mut self) -> Box<dyn ParallelVisitor + 'a> {
        Box::new(WorkerState {
            context: *self,
            local: ScanAccumulator::default(),
            hash_buffer: vec![0; 64 * 1024],
        })
    }
}

struct WorkerState<'a> {
    context: ScanContext<'a>,
    local: ScanAccumulator,
    hash_buffer: Vec<u8>,
}

impl ParallelVisitor for WorkerState<'_> {
    fn visit(&mut self, entry: Result<ignore::DirEntry, ignore::Error>) -> WalkState {
        if self.context.started_at.elapsed() >= MAX_SCAN_DURATION {
            return WalkState::Quit;
        }
        if let Ok(entry) = entry {
            self.process_entry(&entry);
        }
        WalkState::Continue
    }
}

impl WorkerState<'_> {
    fn process_entry(&mut self, entry: &ignore::DirEntry) {
        if entry.depth() == 0 {
            return;
        }
        let Some(rel) = to_posix_rel(self.context.project_path, entry.path()) else {
            return;
        };
        if is_ignored_segment(&rel) {
            return;
        }
        let file_type = match entry.file_type() {
            Some(t) => t,
            None => return,
        };
        if file_type.is_dir() {
            return;
        }
        // Symlinks (and any entry) must stay inside the canonical root.
        let canonical = match entry.path().canonicalize() {
            Ok(c) => c,
            Err(_) => return,
        };
        if canonical == self.context.canonical_root
            || !canonical.starts_with(self.context.canonical_root)
        {
            return;
        }
        if crate::cache::path_is_in_managed_dirs(&canonical, self.context.managed_dirs) {
            return;
        }
        // La exclusión también se aplica al destino resuelto: un alias
        // interno hacia un archivo sensible, bajo un segmento ignorado,
        // ignorado por `.gitignore` o el propio `.gitignore` no entra.
        // Para archivos normales (ruta resuelta == ruta recorrida), WalkBuilder
        // ya aplicó `.gitignore`/`.ignore`, así que solo reconstruimos el
        // matcher cuando el destino difiere (p. ej. un alias/symlink).
        let canon_rel = to_posix_rel(self.context.canonical_root, &canonical);
        let resolved_differs = canon_rel.as_deref() != Some(rel.as_str());
        if is_gitignore_file(&rel)
            || canon_rel.as_deref().is_some_and(is_gitignore_file)
            || canon_rel.as_deref().is_some_and(is_ignored_segment)
            || (resolved_differs && is_resolved_gitignored(self.context.canonical_root, &canonical))
        {
            return;
        }
        self.local.total_files_scanned += 1;
        let canon_rel_sensitive = canon_rel.as_deref().is_some_and(is_sensitive_path);
        if is_sensitive_path(&rel) || canon_rel_sensitive {
            self.local.excluded_sensitive_count += 1;
            return;
        }
        let Some((content_hash, size, mtime, metadata)) = hash_confined_file_with_metadata(
            self.context.root,
            &canonical,
            self.context.managed_dirs,
            &mut self.hash_buffer,
        ) else {
            return;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if metadata.nlink() > 1 {
                self.local
                    .multi_link_identities
                    .push((rel.clone(), metadata.dev(), metadata.ino()));
            }
        }
        #[cfg(not(unix))]
        let _ = metadata;
        self.local.entries.push(FileEntry {
            path: rel,
            size,
            is_dir: false,
            mtime_ns: mtime,
            content_hash,
        });
    }
}

// Un único bloqueo por hilo, después de todas las lecturas.
impl Drop for WorkerState<'_> {
    fn drop(&mut self) {
        if let Ok(mut output) = self.context.output.lock() {
            output.entries.append(&mut self.local.entries);
            #[cfg(unix)]
            output
                .multi_link_identities
                .append(&mut self.local.multi_link_identities);
            output.excluded_sensitive_count += self.local.excluded_sensitive_count;
            output.total_files_scanned += self.local.total_files_scanned;
        }
    }
}

pub fn compute_tree_hash_and_scan_with_exclusions(
    project_path: &Path,
    managed_dirs: &[PathBuf],
) -> Result<ProjectScan, String> {
    compute_scan_with_exclusions_impl(project_path, managed_dirs, true)
}

/// Variante ligera para comparaciones de caché: realiza el mismo recorrido y
/// calcula los mismos hashes que `compute_tree_hash_and_scan_with_exclusions`,
/// pero no lee el contenido del README (`readme` y `readme_path` quedan en
/// `None`), que no interviene en ningún hash.
pub fn compute_light_scan_with_exclusions(
    project_path: &Path,
    managed_dirs: &[PathBuf],
) -> Result<ProjectScan, String> {
    compute_scan_with_exclusions_impl(project_path, managed_dirs, false)
}

fn compute_scan_with_exclusions_impl(
    project_path: &Path,
    managed_dirs: &[PathBuf],
    include_readme: bool,
) -> Result<ProjectScan, String> {
    if !project_path.is_dir() {
        return Err(format!("no es un directorio: {}", project_path.display()));
    }
    let canonical_root = project_path
        .canonicalize()
        .map_err(|e| format!("no se pudo resolver {}: {e}", project_path.display()))?;

    let root = ConfinedRoot::new(&canonical_root).ok_or_else(|| {
        format!(
            "no se pudo abrir la raíz confinada: {}",
            canonical_root.display()
        )
    })?;
    let num_threads = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4);

    let root_for_filter = project_path.to_path_buf();
    let managed_for_filter: Vec<PathBuf> = managed_dirs.to_vec();
    let mut binding = WalkBuilder::new(project_path);
    let builder = binding
        .hidden(false)
        .git_ignore(true)
        .require_git(false)
        .git_global(false)
        .git_exclude(false)
        .ignore(true)
        .parents(false)
        .follow_links(false)
        .threads(num_threads)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir {
                return true;
            }
            if crate::cache::path_is_in_managed_dirs(
                &crate::cache::resolve_effective_path(entry.path()),
                &managed_for_filter,
            ) {
                return false;
            }
            match to_posix_rel(&root_for_filter, entry.path()) {
                Some(rel) => !is_ignored_segment(&rel),
                None => true,
            }
        });

    let output = Mutex::new(ScanAccumulator::default());
    let started_at = Instant::now();
    builder.build_parallel().visit(&mut ScanContext {
        root: &root,
        project_path,
        canonical_root: &canonical_root,
        managed_dirs,
        started_at,
        output: &output,
    });

    let ScanAccumulator {
        entries: mut included,
        #[cfg(unix)]
        multi_link_identities,
        mut excluded_sensitive_count,
        total_files_scanned,
    } = output
        .into_inner()
        .map_err(|_| "lock envenenado".to_string())?;
    #[cfg(unix)]
    if !multi_link_identities.is_empty() {
        let excluded_ids = collect_excluded_hardlink_identities(&canonical_root, managed_dirs);
        if !excluded_ids.is_empty() {
            let blocked_paths: HashSet<String> = multi_link_identities
                .into_iter()
                .filter(|(_, dev, ino)| excluded_ids.contains(&(*dev, *ino)))
                .map(|(path, _, _)| path)
                .collect();
            if !blocked_paths.is_empty() {
                let before = included.len();
                included.retain(|entry| !blocked_paths.contains(&entry.path));
                excluded_sensitive_count += before.saturating_sub(included.len());
            }
        }
    }
    included.sort_by(|a, b| a.path.cmp(&b.path));
    included.dedup_by(|a, b| a.path == b.path);
    // Keep tree_hash byte-for-byte compatible with existing caches. New
    // generations additionally persist content_hash (content only) and
    // scan_hash (content + precise metadata for optimistic write reviews).
    let tree_hash = compute_tree_hash(&included);
    let content_hash = compute_content_hash(&included);
    let scan_hash = compute_scan_hash(&included);
    let files = included;

    let (readme, readme_path) = if include_readme {
        find_readme(project_path, &canonical_root, &files, managed_dirs)
    } else {
        (None, None)
    };

    let project_name = project_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| project_path.to_string_lossy().into_owned());

    Ok(ProjectScan {
        project_path: project_path.to_string_lossy().into_owned(),
        project_name,
        tree_hash,
        content_hash,
        scan_hash,
        files,
        readme,
        readme_path,
        excluded_sensitive_count,
        total_files_scanned,
    })
}

fn find_readme(
    project_path: &Path,
    canonical_root: &Path,
    files: &[FileEntry],
    managed_dirs: &[PathBuf],
) -> (Option<String>, Option<String>) {
    let mut candidates: Vec<&FileEntry> = files
        .iter()
        .filter(|f| readme_priority(&f.path).is_some())
        .collect();
    candidates.sort_by_key(|f| readme_priority(&f.path).unwrap_or(usize::MAX));
    let Some(candidate) = candidates.first() else {
        return (None, None);
    };
    if candidate.size > README_MAX_BYTES {
        return (None, None);
    }
    let full: PathBuf = project_path.join(&candidate.path);
    let canonical = match full.canonicalize() {
        Ok(c) if c.starts_with(canonical_root) => c,
        _ => return (None, None),
    };
    match crate::files::read_confined_file(
        canonical_root,
        &canonical,
        managed_dirs,
        README_MAX_BYTES,
    ) {
        Some(bytes) => match String::from_utf8(bytes) {
            Ok(text) => (Some(text), Some(candidate.path.clone())),
            Err(_) => (None, None),
        },
        None => (None, None),
    }
}

const PROJECT_MARKERS: [&str; 13] = [
    ".git",
    "package.json",
    "cargo.toml",
    "pyproject.toml",
    "requirements.txt",
    "go.mod",
    "pom.xml",
    "build.gradle",
    "composer.json",
    "gemfile",
    "cmakelists.txt",
    "makefile",
    "readme.md",
];

fn is_single_project_dir(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let lower = entry.file_name().to_string_lossy().to_lowercase();
        if PROJECT_MARKERS.contains(&lower.as_str()) {
            return true;
        }
    }
    false
}

pub fn list_projects_in_root(
    root_dir: &Path,
    conn: &Connection,
) -> Result<Vec<ProjectSummary>, String> {
    list_projects_in_root_with_exclusions(
        root_dir,
        conn,
        &crate::cache::effective_managed_data_dirs(),
    )
}

/// Fase 1 de `list_projects_in_root_with_exclusions`: recolecta los
/// directorios de proyecto bajo `root_dir` (o el propio `root_dir` si es un
/// proyecto único), excluyendo los directorios gestionados. Solo sistema de
/// archivos, sin acceso a la BD.
pub fn list_project_dirs_with_exclusions(
    root_dir: &Path,
    managed_dirs: &[PathBuf],
) -> Result<Vec<PathBuf>, String> {
    if !root_dir.is_dir() {
        return Err(format!("no es un directorio: {}", root_dir.display()));
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    if is_single_project_dir(root_dir) {
        if !crate::cache::path_is_in_managed_dirs(
            &crate::cache::resolve_effective_path(root_dir),
            managed_dirs,
        ) {
            dirs.push(root_dir.to_path_buf());
        }
    } else {
        let read_dir = std::fs::read_dir(root_dir)
            .map_err(|e| format!("no se pudo leer {}: {e}", root_dir.display()))?;
        for entry in read_dir {
            let entry = entry.map_err(|e| format!("error leyendo {}: {e}", root_dir.display()))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let is_dir = entry
                .file_type()
                .map(|t| t.is_dir())
                .unwrap_or_else(|_| path.is_dir());
            if is_dir
                && !crate::cache::path_is_in_managed_dirs(
                    &crate::cache::resolve_effective_path(&path),
                    managed_dirs,
                )
            {
                dirs.push(path);
            }
        }
        dirs.sort();
    }
    Ok(dirs)
}

/// Filas mínimas de caché que necesita la comparación de estado: el
/// `tree_hash` legacy y `updated_at` de `diagrams_cache`, y el `content_hash`
/// de `cache_generations` cuando esa tabla existe. No lee grafos, mermaid ni
/// explicaciones.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectCacheHint {
    pub tree_hash: String,
    pub content_hash: Option<String>,
    pub updated_at: i64,
}

/// Fase 2: lee todas las filas de SQLite antes de cualquier escaneo, en el
/// mismo orden que `dirs` (`None` cuando no hay fila de caché). El caller
/// puede así liberar el lock de la BD antes de escanear.
pub fn read_project_cache_hints(
    conn: &Connection,
    dirs: &[PathBuf],
) -> Result<Vec<Option<ProjectCacheHint>>, String> {
    let has_generations = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cache_generations')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map(|value| value != 0)
        .map_err(|e| format!("error comprobando tabla cache_generations: {e}"))?;
    let sql = if has_generations {
        "SELECT d.tree_hash, d.updated_at, g.content_hash \
         FROM diagrams_cache d \
         LEFT JOIN cache_generations g ON g.project_path = d.project_path \
         WHERE d.project_path = ?1"
    } else {
        "SELECT tree_hash, updated_at, NULL FROM diagrams_cache WHERE project_path = ?1"
    };
    let mut hints = Vec::with_capacity(dirs.len());
    for dir in dirs {
        let path_str = dir.to_string_lossy().into_owned();
        let row = conn
            .query_row(sql, params![path_str], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()
            .map_err(|e| format!("error leyendo caché de {path_str}: {e}"))?;
        hints.push(
            row.map(|(tree_hash, updated_at, content_hash)| ProjectCacheHint {
                tree_hash,
                content_hash,
                updated_at,
            }),
        );
    }
    Ok(hints)
}

/// Fase 3: construye los resúmenes conservando el orden de `dirs`. Sin fila de
/// caché no hay escaneo (`CacheStatus::None`); con fila se usa la variante
/// ligera (sin leer el README) y se compara por `content_hash` o, en filas
/// legacy sin generación, por `tree_hash`.
pub fn summarize_projects_with_cache_hints(
    dirs: Vec<PathBuf>,
    hints: Vec<Option<ProjectCacheHint>>,
    managed_dirs: &[PathBuf],
) -> Result<Vec<ProjectSummary>, String> {
    debug_assert_eq!(dirs.len(), hints.len());
    let mut summaries = Vec::with_capacity(dirs.len());
    for (path, hint) in dirs.into_iter().zip(hints) {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let path_str = path.to_string_lossy().into_owned();
        let (cache_status, updated_at) = match hint {
            None => (CacheStatus::None, None),
            Some(hint) => {
                let current = compute_light_scan_with_exclusions(&path, managed_dirs)?;
                let status = if let Some(content_hash) = hint.content_hash.as_deref() {
                    if content_hash == current.content_hash {
                        CacheStatus::Fresh
                    } else {
                        CacheStatus::Stale
                    }
                } else if current.tree_hash == hint.tree_hash {
                    // Legacy row: retain the old freshness behavior. The
                    // maintenance status separately reports baselineRequired.
                    CacheStatus::Fresh
                } else {
                    CacheStatus::Stale
                };
                (status, Some(hint.updated_at))
            }
        };
        summaries.push(ProjectSummary {
            name,
            path: path_str,
            cache_status,
            updated_at,
        });
    }
    Ok(summaries)
}

pub fn list_projects_in_root_with_exclusions(
    root_dir: &Path,
    conn: &Connection,
    managed_dirs: &[PathBuf],
) -> Result<Vec<ProjectSummary>, String> {
    let dirs = list_project_dirs_with_exclusions(root_dir, managed_dirs)?;
    // Todas las filas de SQLite se leen antes de escanear nada.
    let hints = read_project_cache_hints(conn, &dirs)?;
    summarize_projects_with_cache_hints(dirs, hints, managed_dirs)
}

const SEARCH_MAX_FILE_BYTES: u64 = 512 * 1024;
const SEARCH_MAX_LINE_CHARS: usize = 240;

/// Indica si la línea contiene un marcador `-----BEGIN ... PRIVATE KEY-----`
/// (o `END`), espejo del patrón multilínea que redacta el frontend. Detectarlo
/// aquí evita que un fragmento del bloque llegue como coincidencia suelta.
fn is_pem_private_key_marker(line: &str, kind: &str) -> bool {
    let prefix = format!("-----{kind} ");
    let Some(start) = line.find(&prefix) else {
        return false;
    };
    let rest = &line[start + prefix.len()..];
    let Some(end) = rest.find("-----") else {
        return false;
    };
    let label = &rest[..end];
    label.contains("PRIVATE KEY")
        && label
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == ' ')
}

/// Detecta si un identificador en minúsculas corresponde a una clave de secreto
/// equivalente al patrón `secretKeyCore` de TypeScript.
fn is_secret_key_identifier(ident: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        "api_key",
        "api-key",
        "apikey",
        "secret",
        "secret_access_key",
        "secret-access-key",
        "password",
        "passwd",
        "access_token",
        "access-token",
        "auth_token",
        "auth-token",
        "refresh_token",
        "refresh-token",
        "private_key",
        "private-key",
        "client_secret",
        "client-secret",
        "signing_key",
        "signing-key",
        "encryption_key",
        "encryption-key",
        "token",
    ];
    let lower = ident.to_ascii_lowercase();
    SUFFIXES.iter().any(|suffix| {
        if lower == *suffix {
            return true;
        }
        lower
            .strip_suffix(suffix)
            .is_some_and(|prefix| prefix.ends_with('_') || prefix.ends_with('-'))
    })
}

/// Si la línea inicia una asignación de secreto entrecomillada (`key = "..."` o
/// `"key": '...'`) cuyo valor continúa en la línea siguiente (sin cierre en esta
/// línea), devuelve la comilla de apertura para rastrear las líneas continuadas.
fn opens_multiline_quoted_secret(line: &str) -> Option<char> {
    let bytes = line.as_bytes();
    for (sep_idx, &b) in bytes.iter().enumerate() {
        if b != b':' && b != b'=' {
            continue;
        }
        let left = line[..sep_idx].trim_end();
        let unquoted = left
            .strip_suffix('"')
            .or_else(|| left.strip_suffix('\''))
            .unwrap_or(left);
        let key_start = unquoted
            .char_indices()
            .rev()
            .find(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        let key = &unquoted[key_start..];
        if key.is_empty() || !is_secret_key_identifier(key) {
            continue;
        }
        let right = line[sep_idx + 1..].trim_start();
        let mut chars = right.chars();
        let Some(quote) = chars.next().filter(|&c| c == '"' || c == '\'') else {
            continue;
        };
        if !chars.any(|c| c == quote) {
            return Some(quote);
        }
    }
    None
}

/// Busca texto (case-insensitive) en archivos de texto del proyecto respetando .gitignore y rutas sensibles.
pub fn search_project_code(
    project_path: &Path,
    query: &str,
    max_results: usize,
) -> Result<Vec<CodeSearchHit>, String> {
    search_project_code_with_exclusions(
        project_path,
        query,
        max_results,
        &crate::cache::effective_managed_data_dirs(),
    )
}

pub fn search_project_code_with_exclusions(
    project_path: &Path,
    query: &str,
    max_results: usize,
    managed_dirs: &[PathBuf],
) -> Result<Vec<CodeSearchHit>, String> {
    if !project_path.is_dir() {
        return Err(format!("no es un directorio: {}", project_path.display()));
    }
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let limit = max_results.clamp(1, 30);
    let canonical_root = project_path
        .canonicalize()
        .map_err(|e| format!("no se pudo resolver {}: {e}", project_path.display()))?;
    let confined_root = ConfinedRoot::new(&canonical_root).ok_or_else(|| {
        format!(
            "no se pudo abrir la raíz confinada: {}",
            canonical_root.display()
        )
    })?;

    let root_for_filter = project_path.to_path_buf();
    let managed_for_filter: Vec<PathBuf> = managed_dirs.to_vec();
    let mut binding = WalkBuilder::new(project_path);
    let builder = binding
        .hidden(false)
        .git_ignore(true)
        .require_git(false)
        .git_global(false)
        .git_exclude(false)
        .ignore(true)
        .parents(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir {
                return true;
            }
            if crate::cache::path_is_in_managed_dirs(
                &crate::cache::resolve_effective_path(entry.path()),
                &managed_for_filter,
            ) {
                return false;
            }
            match to_posix_rel(&root_for_filter, entry.path()) {
                Some(rel) => !is_ignored_segment(&rel),
                None => true,
            }
        });

    let mut hits: Vec<CodeSearchHit> = Vec::new();
    let started_at = Instant::now();
    let mut files_scanned: usize = 0;
    let mut bytes_scanned: u64 = 0;
    #[cfg(unix)]
    let mut excluded_hardlinks: Option<HashSet<(u64, u64)>> = None;
    for result in builder.build() {
        if hits.len() >= limit
            || files_scanned >= SEARCH_MAX_FILES_SCANNED
            || bytes_scanned >= SEARCH_MAX_TOTAL_BYTES
            || started_at.elapsed() >= SEARCH_MAX_DURATION
        {
            break;
        }
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(rel) = to_posix_rel(project_path, entry.path()) else {
            continue;
        };
        if is_ignored_segment(&rel) || is_sensitive_path(&rel) {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            continue;
        }
        let Ok(canonical) = entry.path().canonicalize() else {
            continue;
        };
        if !canonical.starts_with(&canonical_root) {
            continue;
        }
        // Misma exclusión sobre el destino resuelto que en escaneo y lectura:
        // para archivos normales (ruta resuelta == ruta recorrida), WalkBuilder
        // ya filtró `.gitignore`/`.ignore` y ya validamos `rel`; solo evaluamos
        // la política completa sobre el destino cuando difiere (p. ej. alias).
        let canon_rel = to_posix_rel(&canonical_root, &canonical);
        let resolved_differs = canon_rel.as_deref() != Some(rel.as_str());
        if resolved_differs && is_excluded_resolved_path(&canonical_root, &canonical) {
            continue;
        }
        if crate::cache::path_is_in_managed_dirs(&canonical, managed_dirs) {
            continue;
        }
        let Some((file, metadata)) = crate::files::open_confined_file_prechecked_with_metadata(
            &confined_root,
            &canonical,
            managed_dirs,
            SEARCH_MAX_FILE_BYTES,
        ) else {
            continue;
        };
        #[cfg(unix)]
        if is_hardlink_to_excluded(
            &metadata,
            &canonical_root,
            managed_dirs,
            &mut excluded_hardlinks,
        ) {
            continue;
        }
        #[cfg(not(unix))]
        let _ = metadata;
        let Some(bytes) = crate::files::read_confined_from_open_file(file, SEARCH_MAX_FILE_BYTES)
        else {
            continue;
        };
        files_scanned += 1;
        bytes_scanned = bytes_scanned.saturating_add(bytes.len() as u64);
        if bytes.contains(&0) {
            continue;
        }
        let Ok(content) = String::from_utf8(bytes) else {
            continue;
        };
        let mut in_private_key_block = false;
        let mut open_secret_quote: Option<char> = None;
        for (idx, line) in content.lines().enumerate() {
            let begins_block = is_pem_private_key_marker(line, "BEGIN");
            let opens_quoted = if open_secret_quote.is_none() {
                opens_multiline_quoted_secret(line)
            } else {
                None
            };
            let sensitive_line = in_private_key_block
                || begins_block
                || open_secret_quote.is_some()
                || opens_quoted.is_some();
            if begins_block {
                in_private_key_block = true;
            }
            if is_pem_private_key_marker(line, "END") {
                in_private_key_block = false;
            }
            if let Some(q) = open_secret_quote {
                if line.contains(q) {
                    open_secret_quote = None;
                }
            } else if let Some(q) = opens_quoted {
                open_secret_quote = Some(q);
            }
            if line.to_lowercase().contains(&needle) {
                let snippet: String = if sensitive_line {
                    "[REDACTED_SECRET]".to_string()
                } else {
                    line.trim().chars().take(SEARCH_MAX_LINE_CHARS).collect()
                };
                hits.push(CodeSearchHit {
                    path: rel.clone(),
                    line: idx + 1,
                    text: snippet,
                });
                if hits.len() >= limit {
                    break;
                }
            }
        }
    }

    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::{init_db, put_diagram};
    use crate::models::CachedDiagram;
    use std::fs;

    fn write(path: &Path, content: impl AsRef<[u8]>) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn list_projects_detects_single_project_root() {
        let dir = tempfile::tempdir().unwrap();
        let single = dir.path().join("mi-app");
        write(&single.join("package.json"), r#"{"name":"mi-app"}"#);
        write(&single.join("src/index.ts"), "export const x = 1;\n");
        write(&single.join("docs/guide.md"), "# Doc\n");

        let conn = init_db(Path::new(":memory:")).unwrap();
        let projects = list_projects_in_root(&single, &conn).unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "mi-app");
        assert_eq!(projects[0].path, single.to_string_lossy());
    }

    fn paths(scan: &ProjectScan) -> HashSet<String> {
        scan.files.iter().map(|f| f.path.clone()).collect()
    }

    #[test]
    fn sensitive_and_ignored_predicates() {
        assert!(is_sensitive_path(".env"));
        assert!(is_sensitive_path("config/.env.local"));
        assert!(is_sensitive_path("certs/server.pem"));
        assert!(is_sensitive_path("app_secret.txt"));
        assert!(is_sensitive_path("id_rsa"));
        assert!(is_sensitive_path("private_key.key"));
        assert!(!is_sensitive_path("src/main.rs"));
        assert!(!is_sensitive_path("src/env_utils.rs"));

        assert!(is_ignored_segment("node_modules/pkg/index.js"));
        assert!(is_ignored_segment(".git/config"));
        assert!(is_ignored_segment("target/debug/app"));
        assert!(!is_ignored_segment("src/main.rs"));
    }

    #[test]
    fn scan_respects_gitignore_and_excludes_sensitive() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join(".gitignore"), "ignored.txt\n");
        write(&proj.join("ignored.txt"), "ignorame\n");
        write(&proj.join(".env"), "API_KEY=secreto\n");
        write(&proj.join("certs/server.pem"), "-----BEGIN-----\n");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&proj.join("README.md"), "# Demo\n");
        write(&proj.join("node_modules/pkg/index.js"), "x\n");

        let scan = compute_tree_hash_and_scan(&proj).unwrap();
        let found = paths(&scan);
        assert!(found.contains("src/main.rs"), "{found:?}");
        assert!(found.contains("README.md"), "{found:?}");
        assert!(!found.contains("ignored.txt"), "{found:?}");
        assert!(!found.contains(".env"), "{found:?}");
        assert!(!found.contains("certs/server.pem"), "{found:?}");
        assert!(
            !found.iter().any(|p| p.starts_with("node_modules")),
            "{found:?}"
        );
        assert_eq!(scan.excluded_sensitive_count, 2);
        assert_eq!(scan.total_files_scanned, scan.files.len() + 2);
        assert_eq!(scan.readme_path.as_deref(), Some("README.md"));
        assert_eq!(scan.readme.as_deref(), Some("# Demo\n"));
        assert_eq!(scan.project_name, "demo");
        assert!(scan.files.iter().all(|f| !f.is_dir));
    }

    #[test]
    fn tree_hash_changes_when_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");

        let before = compute_tree_hash_and_scan(&proj).unwrap();
        write(
            &proj.join("src/main.rs"),
            "fn main() { println!(\"hola\"); }\n",
        );
        let after = compute_tree_hash_and_scan(&proj).unwrap();

        assert_ne!(before.tree_hash, after.tree_hash);
        assert_eq!(before.tree_hash.len(), 64);
    }

    #[test]
    fn list_projects_reports_fresh_stale_and_none() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let proj_a = root.join("proj-a");
        let proj_b = root.join("proj-b");
        write(&proj_a.join("src/main.rs"), "fn main() {}\n");
        write(&proj_b.join("src/lib.rs"), "pub fn x() {}\n");
        write(&root.join(".oculta/src/main.rs"), "fn main() {}\n");

        let conn = init_db(&dir.path().join("cache.db")).unwrap();
        let scan_a = compute_tree_hash_and_scan(&proj_a).unwrap();
        put_diagram(
            &conn,
            &CachedDiagram {
                project_path: proj_a.to_string_lossy().into_owned(),
                tree_hash: scan_a.tree_hash.clone(),
                model: "mistral-large-latest".to_string(),
                explanation: "demo".to_string(),
                graph_json: "{}".to_string(),
                mermaid_code: "flowchart TD".to_string(),
                source_paths_json: "[]".to_string(),
                updated_at: 42,
                ..Default::default()
            },
        )
        .unwrap();

        let summaries = list_projects_in_root(&root, &conn).unwrap();
        assert_eq!(summaries.len(), 2, "{summaries:?}");
        let a = summaries.iter().find(|s| s.name == "proj-a").unwrap();
        assert_eq!(a.cache_status, CacheStatus::Fresh);
        assert_eq!(a.updated_at, Some(42));
        let b = summaries.iter().find(|s| s.name == "proj-b").unwrap();
        assert_eq!(b.cache_status, CacheStatus::None);
        assert_eq!(b.updated_at, None);

        write(
            &proj_a.join("src/main.rs"),
            "fn main() { println!(\"cambio\"); }\n",
        );
        let summaries = list_projects_in_root(&root, &conn).unwrap();
        let a = summaries.iter().find(|s| s.name == "proj-a").unwrap();
        assert_eq!(a.cache_status, CacheStatus::Stale);
        assert_eq!(a.updated_at, Some(42));
    }

    #[test]
    fn search_project_code_finds_matches_and_skips_sensitive() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(
            &proj.join("src/auth.ts"),
            "export function loginUser() {\n  return true;\n}\n",
        );
        write(&proj.join(".env"), "LOGIN_SECRET=loginUser\n");
        write(&proj.join("src/bin.dat"), "loginUser\0binary");

        let hits = search_project_code(&proj, "LOGINUSER", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "src/auth.ts");
        assert_eq!(hits[0].line, 1);
        assert!(hits[0].text.contains("loginUser"));
    }

    #[test]
    fn search_redacts_private_key_block_fragments() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(
            &proj.join("src/key.ts"),
            "export const antes = 1;\n\
             -----BEGIN RSA PRIVATE KEY-----\n\
             SYNTHETICBODYLINE\n\
             -----END RSA PRIVATE KEY-----\n\
             export const despues = 2;\n",
        );
        write(
            &proj.join("src/open.ts"),
            "-----BEGIN PRIVATE KEY-----\nSYNTHETICOPENLINE\n",
        );

        let hits = search_project_code(&proj, "SYNTHETICBODYLINE", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 3);
        assert_eq!(hits[0].text, "[REDACTED_SECRET]");

        let hits = search_project_code(&proj, "BEGIN RSA", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 2);
        assert_eq!(hits[0].text, "[REDACTED_SECRET]");

        let hits = search_project_code(&proj, "despues", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 5);
        assert!(hits[0].text.contains("despues"));

        let hits = search_project_code(&proj, "SYNTHETICOPENLINE", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].text, "[REDACTED_SECRET]");
    }

    #[test]
    fn multiline_secret_detection_preserves_ascii_and_handles_multibyte_delimiters() {
        // Reproduce el corte en el byte 568, dentro del espacio no separable.
        let ordinary = format!("{}\u{a0}name = 1", "a".repeat(567));
        assert_eq!(opens_multiline_quoted_secret(&ordinary), None);
        assert_eq!(
            opens_multiline_quoted_secret("const api_key = \"sin cierre"),
            Some('"')
        );
        assert_eq!(
            opens_multiline_quoted_secret("\"api_key\": 'sin cierre"),
            Some('\'')
        );
        assert_eq!(
            opens_multiline_quoted_secret("const\u{a0}api_key = \"sin cierre"),
            Some('"')
        );
        assert_eq!(
            opens_multiline_quoted_secret("const\u{a0}api_key = \"cerrado\""),
            None
        );
    }

    #[test]
    fn search_redacts_multiline_quoted_secret_assignments() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(
            &proj.join("src/config.ts"),
            "export const antes = 1;\n\
             const api_key = \"primera-parte\n\
             SYNTHETIC_CONTINUATION_LINE\n\
             cierre-parte\";\n\
             export const despues = 2;\n",
        );

        let hits = search_project_code(&proj, "SYNTHETIC_CONTINUATION_LINE", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 3);
        assert_eq!(hits[0].text, "[REDACTED_SECRET]");

        let hits = search_project_code(&proj, "primera-parte", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 2);
        assert_eq!(hits[0].text, "[REDACTED_SECRET]");

        let hits = search_project_code(&proj, "despues", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].line, 5);
        assert!(hits[0].text.contains("despues"));
    }

    #[test]
    fn search_redacts_multiline_secret_after_multibyte_delimiter() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(
            &proj.join("src/config.ts"),
            "const\u{a0}api_key = \"marker-start\n\
             marker-body\n\
             marker-end\";\n\
             export const marker = 2;\n",
        );

        let hits = search_project_code(&proj, "marker", 10).unwrap();
        assert_eq!(hits.len(), 4, "{hits:?}");
        for (index, hit) in hits.iter().enumerate() {
            assert_eq!(hit.line, index + 1);
        }
        for hit in &hits[..3] {
            assert_eq!(hit.text, "[REDACTED_SECRET]");
        }
        assert_eq!(hits[3].text, "export const marker = 2;");
    }

    fn synthetic_store(proj: &Path) -> PathBuf {
        proj.join("app-data/diagram-projects")
    }

    #[test]
    fn scan_excludes_managed_dir_inside_broader_root() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join(".mistral_key"), "SYNTHETIC-STORE-MARKER\n");
        write(&store.join(".openrouter_key"), "SYNTHETIC-STORE-MARKER\n");
        write(&store.join("cache.db"), "SYNTHETIC-STORE-MARKER\n");

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let scan = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        let found = paths(&scan);
        assert_eq!(
            found,
            HashSet::from(["src/main.rs".to_string()]),
            "{found:?}"
        );

        // Cambiar solo el almacén no altera el hash; cambiar el proyecto sí.
        let before = scan.tree_hash.clone();
        write(&store.join(".mistral_key"), "SYNTHETIC-STORE-MARKER-2\n");
        let after_store = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        assert_eq!(after_store.tree_hash, before);
        write(
            &proj.join("src/main.rs"),
            "fn main() { println!(\"x\"); }\n",
        );
        let after_src = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        assert_ne!(after_src.tree_hash, before);
    }

    #[cfg(unix)]
    #[test]
    fn scan_excludes_symlink_resolving_into_managed_dir() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join(".mistral_key"), "SYNTHETIC-STORE-MARKER\n");
        std::os::unix::fs::symlink(store.join(".mistral_key"), proj.join("src/alias.rs")).unwrap();

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let scan = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        let found = paths(&scan);
        assert!(!found.contains("src/alias.rs"), "{found:?}");
        assert!(found.contains("src/main.rs"), "{found:?}");
    }

    #[test]
    fn scan_with_unrelated_managed_dir_preserves_project_files() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&proj.join("README.md"), "# Demo\n");

        let elsewhere = dir.path().join("otro/diagram-projects/.mistral_key");
        let managed = crate::cache::effective_managed_data_dirs_for_secret(&elsewhere);
        let with_exclusion = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        let without = compute_tree_hash_and_scan_with_exclusions(&proj, &[]).unwrap();
        assert_eq!(paths(&with_exclusion), paths(&without));
        assert_eq!(with_exclusion.tree_hash, without.tree_hash);
    }

    #[test]
    fn search_excludes_managed_dir_files() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/auth.ts"), "ManagedNeedleSynthetic\n");
        write(&store.join("notas.txt"), "ManagedNeedleSynthetic\n");

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let hits =
            search_project_code_with_exclusions(&proj, "ManagedNeedleSynthetic", 10, &managed)
                .unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "src/auth.ts");
        assert!(
            !hits.iter().any(|h| h.path.contains("app-data")),
            "{hits:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn search_excludes_symlink_resolving_into_managed_dir() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/auth.ts"), "ManagedNeedleSynthetic\n");
        write(&store.join("notas.txt"), "ManagedNeedleSynthetic\n");
        std::os::unix::fs::symlink(store.join("notas.txt"), proj.join("src/alias.ts")).unwrap();

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let hits =
            search_project_code_with_exclusions(&proj, "ManagedNeedleSynthetic", 10, &managed)
                .unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "src/auth.ts");
    }

    #[test]
    fn list_projects_with_exclusions_skips_managed_child_of_broader_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        write(&root.join("proj-a/src/main.rs"), "fn main() {}\n");
        write(&root.join("proj-b/src/lib.rs"), "pub fn x() {}\n");
        let store = root.join("diagram-projects");
        write(&store.join("cache.db"), "SYNTHETIC-STORE-MARKER\n");

        let conn = init_db(Path::new(":memory:")).unwrap();
        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let summaries = list_projects_in_root_with_exclusions(&root, &conn, &managed).unwrap();
        let names: Vec<&str> = summaries.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["proj-a", "proj-b"], "{summaries:?}");
    }

    #[test]
    fn provider_config_survives_and_store_excluded_from_scan() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        let secret_path = store.join(".mistral_key");
        write(&proj.join("src/main.rs"), "fn main() {}\n");

        let conn = init_db(&store.join("cache.db")).unwrap();
        let custom = crate::models::AppConfig {
            provider: "openrouter".to_string(),
            mistral_api_key: Some("synthetic-provider-key-4242".to_string()),
            ..crate::models::AppConfig::default()
        };
        let saved = crate::cache::set_config(&conn, &secret_path, &custom).unwrap();
        assert_eq!(saved.provider, "openrouter");
        assert!(saved.has_api_key);
        assert_eq!(saved.api_key_last4.as_deref(), Some("4242"));
        assert_eq!(
            crate::cache::read_api_key(&crate::cache::secret_path_for_provider(
                &secret_path,
                "openrouter"
            ))
            .unwrap()
            .as_deref(),
            Some("synthetic-provider-key-4242")
        );
        assert_eq!(crate::cache::read_api_key(&secret_path).unwrap(), None);

        let managed = crate::cache::effective_managed_data_dirs_for_secret(&secret_path);
        let scan = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        let found = paths(&scan);
        assert_eq!(
            found,
            HashSet::from(["src/main.rs".to_string()]),
            "{found:?}"
        );
    }

    #[test]
    fn list_projects_skips_when_root_itself_is_managed_dir() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("diagram-projects");
        write(&store.join("package.json"), r#"{"name":"synthetic"}"#);
        write(&store.join("cache.db"), "SYNTHETIC-STORE-MARKER\n");

        let conn = init_db(Path::new(":memory:")).unwrap();
        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let summaries = list_projects_in_root_with_exclusions(&store, &conn, &managed).unwrap();
        assert!(summaries.is_empty(), "{summaries:?}");
    }

    #[test]
    fn scan_excludes_readme_inside_managed_dir_and_keeps_project_readme() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("README.md"), "# Project Readme\n");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join("README.md"), "# SYNTHETIC-STORE-README\n");

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let scan = compute_tree_hash_and_scan_with_exclusions(&proj, &managed).unwrap();
        let found = paths(&scan);
        assert!(found.contains("README.md"), "{found:?}");
        assert!(
            !found.iter().any(|p| p.contains("diagram-projects")),
            "{found:?}"
        );
        assert_eq!(scan.readme.as_deref(), Some("# Project Readme\n"));
    }

    #[test]
    fn search_skips_oversize_file_and_preserves_ordinary_matches() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/auth.ts"), "ConfinedNeedleSynthetic\n");
        let mut big = b"ConfinedNeedleSynthetic\n".to_vec();
        big.resize(SEARCH_MAX_FILE_BYTES as usize + 1, b'a');
        write(&proj.join("src/big.txt"), big);

        let hits = search_project_code(&proj, "ConfinedNeedleSynthetic", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "src/auth.ts");
    }

    #[cfg(unix)]
    #[test]
    fn search_skips_fifo_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/auth.ts"), "ConfinedNeedleSynthetic\n");
        let status = std::process::Command::new("mkfifo")
            .arg(proj.join("fifo.txt"))
            .status()
            .unwrap();
        assert!(status.success());

        let hits = search_project_code(&proj, "ConfinedNeedleSynthetic", 10).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "src/auth.ts");
    }

    #[cfg(unix)]
    #[test]
    fn search_reads_internal_symlink_via_confined_open() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let real = proj.join("src/real.ts");
        write(&real, "ConfinedNeedleSynthetic\n");
        std::os::unix::fs::symlink(&real, proj.join("src/link.ts")).unwrap();

        let hits = search_project_code(&proj, "ConfinedNeedleSynthetic", 10).unwrap();
        assert!(hits.iter().any(|h| h.path == "src/link.ts"), "{hits:?}");
    }

    #[cfg(unix)]
    #[test]
    fn scan_readme_via_internal_symlink_and_outside_symlink_rejected() {
        // README interno mediante alias: se lee el destino confinado.
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("docs/real.md"), "# Real\n");
        std::os::unix::fs::symlink(proj.join("docs/real.md"), proj.join("README.md")).unwrap();

        let scan = compute_tree_hash_and_scan(&proj).unwrap();
        assert_eq!(scan.readme_path.as_deref(), Some("README.md"));
        assert_eq!(scan.readme.as_deref(), Some("# Real\n"));

        // README con alias hacia fuera del proyecto: no se lee.
        let dir2 = tempfile::tempdir().unwrap();
        let proj2 = dir2.path().join("demo");
        let outside = dir2.path().join("outside.md");
        write(&outside, "# Fuera\n");
        write(&proj2.join("src/main.rs"), "fn main() {}\n");
        std::os::unix::fs::symlink(&outside, proj2.join("README.md")).unwrap();

        let scan2 = compute_tree_hash_and_scan(&proj2).unwrap();
        assert_eq!(scan2.readme, None);
        assert_eq!(scan2.readme_path, None);
    }

    #[cfg(unix)]
    #[test]
    fn alias_to_excluded_targets_is_excluded_in_scan_search_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join(".gitignore"), "ignored.txt\n");
        write(&proj.join(".env"), "EnvPolicyNeedleSynthetic\n");
        write(
            &proj.join("node_modules/pkg/data.txt"),
            "NodePolicyNeedleSynthetic\n",
        );
        write(&proj.join("ignored.txt"), "IgnoredPolicyNeedleSynthetic\n");
        write(&proj.join("src/real.txt"), "RealPolicyNeedleSynthetic\n");
        std::os::unix::fs::symlink(proj.join(".env"), proj.join("src/alias-env.txt")).unwrap();
        std::os::unix::fs::symlink(
            proj.join("node_modules/pkg/data.txt"),
            proj.join("src/alias-node.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(proj.join("ignored.txt"), proj.join("src/alias-ignored.txt"))
            .unwrap();
        std::os::unix::fs::symlink(proj.join("src/real.txt"), proj.join("src/alias-real.txt"))
            .unwrap();

        // Escaneo: el destino excluido no aparece directo ni por alias.
        let scan = compute_tree_hash_and_scan(&proj).unwrap();
        let found = paths(&scan);
        assert!(found.contains("src/real.txt"), "{found:?}");
        assert!(found.contains("src/alias-real.txt"), "{found:?}");
        for excluded in [
            ".env",
            "src/alias-env.txt",
            "ignored.txt",
            "src/alias-ignored.txt",
            "src/alias-node.txt",
        ] {
            assert!(!found.contains(excluded), "{excluded} en {found:?}");
        }
        assert!(
            !found.iter().any(|p| p.starts_with("node_modules")),
            "{found:?}"
        );

        // Búsqueda: solo coinciden el archivo permitido y su alias interno.
        let hits = search_project_code(&proj, "PolicyNeedleSynthetic", 30).unwrap();
        let mut hit_paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        hit_paths.sort_unstable();
        assert_eq!(
            hit_paths,
            vec!["src/alias-real.txt", "src/real.txt"],
            "{hits:?}"
        );

        // Lectura explícita: misma política, directo y por alias.
        let requested: Vec<String> = [
            ".env",
            "src/alias-env.txt",
            "ignored.txt",
            "src/alias-ignored.txt",
            "node_modules/pkg/data.txt",
            "src/alias-node.txt",
            "src/real.txt",
            "src/alias-real.txt",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let files = crate::files::read_project_files_impl(&proj, &requested).unwrap();
        let keys: HashSet<&str> = files.keys().map(String::as_str).collect();
        assert_eq!(keys, HashSet::from(["src/real.txt", "src/alias-real.txt"]));
        assert!(
            !files.values().any(|v| v.contains("EnvPolicyNeedle")
                || v.contains("NodePolicyNeedle")
                || v.contains("IgnoredPolicyNeedle")),
            "{files:?}"
        );
        assert_eq!(
            files.get("src/alias-real.txt").map(String::as_str),
            Some("RealPolicyNeedleSynthetic\n")
        );
    }

    #[test]
    fn resolved_gitignore_keeps_walker_semantics_for_whitelists() {
        // Un archivo bajo un directorio ignorado no se re-incluye con `!`,
        // igual que el recorrido directo; un `!` sobre el propio archivo sí.
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(
            &proj.join(".gitignore"),
            "ignored_dir/\n!ignored_dir/file.txt\n*.log\n!keep.log\n",
        );
        write(&proj.join("ignored_dir/file.txt"), "x\n");
        write(&proj.join("trace.log"), "x\n");
        write(&proj.join("keep.log"), "x\n");
        let canonical_root = proj.canonicalize().unwrap();
        for (target, expected) in [
            ("ignored_dir/file.txt", true),
            ("trace.log", true),
            ("keep.log", false),
        ] {
            let canonical = proj.join(target).canonicalize().unwrap();
            assert_eq!(
                is_resolved_gitignored(&canonical_root, &canonical),
                expected,
                "{target}"
            );
        }
    }

    /// Regresión de determinismo y seguridad del escaneo paralelo: múltiples
    /// ejecuciones sobre un árbol con symlinks, alias, archivos sensibles,
    /// `.gitignore` y FIFOs deben producir hashes y contadores idénticos.
    #[cfg(unix)]
    #[test]
    fn parallel_scan_is_deterministic_and_security_preserving() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join(".gitignore"), "ignored.txt\n*.log\n");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&proj.join("src/lib.rs"), "pub fn x() {}\n");
        write(&proj.join("README.md"), "# Demo\n");
        write(&proj.join(".env"), "API_KEY=secreto\n");
        write(&proj.join("certs/server.pem"), "-----BEGIN-----\n");
        write(&proj.join("ignored.txt"), "ignorame\n");
        write(&proj.join("trace.log"), "log\n");
        write(&proj.join("node_modules/pkg/index.js"), "x\n");
        // Alias interno válido y alias hacia destinos excluidos.
        std::os::unix::fs::symlink(proj.join("src/main.rs"), proj.join("src/alias-main.rs"))
            .unwrap();
        std::os::unix::fs::symlink(proj.join(".env"), proj.join("src/alias-env.txt")).unwrap();
        std::os::unix::fs::symlink(proj.join("ignored.txt"), proj.join("src/alias-ignored.txt"))
            .unwrap();
        // Symlink hacia fuera del proyecto: debe rechazarse.
        let outside = dir.path().join("outside.txt");
        write(&outside, "fuera\n");
        std::os::unix::fs::symlink(&outside, proj.join("src/alias-outside.txt")).unwrap();
        // FIFO: no debe bloquear ni incluirse.
        let status = std::process::Command::new("mkfifo")
            .arg(proj.join("fifo.txt"))
            .status()
            .unwrap();
        assert!(status.success());

        let mut reference: Option<ProjectScan> = None;
        for run in 0..5 {
            let scan = compute_tree_hash_and_scan(&proj).unwrap();
            if let Some(ref ref_scan) = reference {
                assert_eq!(scan.tree_hash, ref_scan.tree_hash, "run {run}: tree_hash");
                assert_eq!(
                    scan.content_hash, ref_scan.content_hash,
                    "run {run}: content_hash"
                );
                assert_eq!(scan.scan_hash, ref_scan.scan_hash, "run {run}: scan_hash");
                assert_eq!(scan.files, ref_scan.files, "run {run}: files");
                assert_eq!(
                    scan.excluded_sensitive_count, ref_scan.excluded_sensitive_count,
                    "run {run}: excluded_sensitive_count"
                );
                assert_eq!(
                    scan.total_files_scanned, ref_scan.total_files_scanned,
                    "run {run}: total_files_scanned"
                );
                assert_eq!(scan.readme, ref_scan.readme, "run {run}: readme");
                assert_eq!(
                    scan.readme_path, ref_scan.readme_path,
                    "run {run}: readme_path"
                );
            } else {
                reference = Some(scan);
            }
        }

        // Verificaciones de seguridad sobre el resultado de referencia.
        let scan = reference.unwrap();
        let found = paths(&scan);
        assert!(found.contains("src/main.rs"), "{found:?}");
        assert!(found.contains("src/lib.rs"), "{found:?}");
        assert!(found.contains("src/alias-main.rs"), "{found:?}");
        assert!(found.contains("README.md"), "{found:?}");
        for excluded in [
            ".env",
            "certs/server.pem",
            "ignored.txt",
            "trace.log",
            "src/alias-env.txt",
            "src/alias-ignored.txt",
            "src/alias-outside.txt",
            "fifo.txt",
        ] {
            assert!(!found.contains(excluded), "{excluded} en {found:?}");
        }
        assert!(
            !found.iter().any(|p| p.starts_with("node_modules")),
            "{found:?}"
        );
        // .env, certs/server.pem y src/alias-env.txt (alias hacia .env).
        assert_eq!(scan.excluded_sensitive_count, 3);
        assert_eq!(scan.readme_path.as_deref(), Some("README.md"));
    }

    /// Referencia secuencial e independiente del escaneo paralelo: recalcula
    /// `tree_hash` legacy, `content_hash` y `scan_hash` leyendo los archivos
    /// reales con `std::fs` y SHA-256 propio (sin reutilizar `compute_tree_hash`,
    /// `compute_content_hash` ni `compute_scan_hash` del módulo), sobre un
    /// fixture con negaciones en `.gitignore` y `.ignore`.
    #[test]
    fn sequential_reference_hashes_match_scan_with_ignore_negations() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join(".gitignore"), "*.log\n!keep.log\n");
        write(&proj.join(".ignore"), "*.tmp\n!keep.tmp\n");
        write(&proj.join("README.md"), "# Demo\n");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&proj.join("src/lib.rs"), "pub fn x() {}\n");
        write(&proj.join("keep.log"), "keep log\n");
        write(&proj.join("keep.tmp"), "keep tmp\n");
        write(&proj.join("trace.log"), "trace\n");
        write(&proj.join("scratch.tmp"), "scratch\n");
        write(&proj.join(".env"), "API_KEY=secreto\n");
        write(&proj.join("node_modules/pkg/index.js"), "x\n");

        let scan = compute_tree_hash_and_scan_with_exclusions(&proj, &[]).unwrap();

        // Las negaciones re-incluyen keep.log (!keep.log en .gitignore) y
        // keep.tmp (!keep.tmp en .ignore); el resto de reglas excluye
        // trace.log, scratch.tmp, .env y node_modules.
        let expected_paths = [
            "README.md",
            "keep.log",
            "keep.tmp",
            "src/lib.rs",
            "src/main.rs",
        ];
        let found = paths(&scan);
        let expected_set: HashSet<String> = expected_paths.iter().map(|p| p.to_string()).collect();
        assert_eq!(found, expected_set, "{found:?}");
        assert_eq!(scan.excluded_sensitive_count, 1, "{scan:?}");
        assert_eq!(scan.total_files_scanned, 6, "{scan:?}");

        // Referencia secuencial independiente: lee cada archivo real y
        // recalcula los tres hashes aquí mismo.
        let mut reference: Vec<(String, u64, i64, String)> = Vec::new();
        for rel in expected_paths {
            let full = proj.join(rel);
            let metadata = fs::metadata(&full).unwrap();
            let bytes = fs::read(&full).unwrap();
            let mtime_ns = metadata
                .modified()
                .unwrap()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos() as i64;
            let mut file_hasher = Sha256::new();
            file_hasher.update(&bytes);
            reference.push((
                rel.to_string(),
                metadata.len(),
                mtime_ns,
                hex::encode(file_hasher.finalize()),
            ));
        }
        reference.sort_by(|a, b| a.0.cmp(&b.0));

        let mut tree_hasher = Sha256::new();
        let mut content_hasher = Sha256::new();
        let mut scan_hasher = Sha256::new();
        for (path, size, mtime_ns, content_hash) in &reference {
            tree_hasher.update(path.as_bytes());
            tree_hasher.update([0u8]);
            tree_hasher.update(size.to_string().as_bytes());
            tree_hasher.update([0u8]);
            tree_hasher.update((mtime_ns / 1_000_000_000).to_string().as_bytes());
            tree_hasher.update(b"\n");

            content_hasher.update(path.as_bytes());
            content_hasher.update([0u8]);
            content_hasher.update(content_hash.as_bytes());
            content_hasher.update(b"\n");

            scan_hasher.update(path.as_bytes());
            scan_hasher.update([0u8]);
            scan_hasher.update(size.to_string().as_bytes());
            scan_hasher.update([0u8]);
            scan_hasher.update(mtime_ns.to_string().as_bytes());
            scan_hasher.update([0u8]);
            scan_hasher.update(content_hash.as_bytes());
            scan_hasher.update(b"\n");
        }
        assert_eq!(scan.tree_hash, hex::encode(tree_hasher.finalize()));
        assert_eq!(scan.content_hash, hex::encode(content_hasher.finalize()));
        assert_eq!(scan.scan_hash, hex::encode(scan_hasher.finalize()));
    }

    #[test]
    fn light_scan_skips_readme_but_preserves_hashes() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("README.md"), "# Demo\n");
        write(&proj.join("src/main.rs"), "fn main() {}\n");

        let full = compute_tree_hash_and_scan_with_exclusions(&proj, &[]).unwrap();
        let light = compute_light_scan_with_exclusions(&proj, &[]).unwrap();

        assert_eq!(full.readme.as_deref(), Some("# Demo\n"));
        assert_eq!(full.readme_path.as_deref(), Some("README.md"));
        assert_eq!(light.readme, None);
        assert_eq!(light.readme_path, None);
        assert_eq!(light.tree_hash, full.tree_hash);
        assert_eq!(light.content_hash, full.content_hash);
        assert_eq!(light.scan_hash, full.scan_hash);
        assert_eq!(light.files, full.files);
    }

    #[test]
    fn list_projects_prefers_content_hash_and_preserves_order() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let proj_a = root.join("proj-a");
        let proj_b = root.join("proj-b");
        write(&proj_a.join("src/main.rs"), "fn main() {}\n");
        write(&proj_b.join("src/lib.rs"), "pub fn x() {}\n");

        let conn = init_db(&dir.path().join("cache.db")).unwrap();
        let scan_a = compute_tree_hash_and_scan_with_exclusions(&proj_a, &[]).unwrap();
        // Fila con tree_hash legacy deliberadamente distinto: si la comparación
        // usara tree_hash sería Stale; con el content_hash correcto debe ser
        // Fresh, porque el contenido manda sobre el legacy.
        put_diagram(
            &conn,
            &CachedDiagram {
                project_path: proj_a.to_string_lossy().into_owned(),
                tree_hash: "0".repeat(64),
                model: "mistral-large-latest".to_string(),
                explanation: "demo".to_string(),
                graph_json: "{}".to_string(),
                mermaid_code: "flowchart TD".to_string(),
                source_paths_json: "[]".to_string(),
                updated_at: 42,
                ..Default::default()
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO cache_generations \
             (project_path, generation, tree_hash, content_hash, scan_hash, created_at) \
             VALUES (?1, 1, ?2, ?3, ?4, 42)",
            params![
                proj_a.to_string_lossy().into_owned(),
                "0".repeat(64),
                scan_a.content_hash,
                scan_a.scan_hash
            ],
        )
        .unwrap();

        let summaries = list_projects_in_root_with_exclusions(&root, &conn, &[]).unwrap();
        let names: Vec<&str> = summaries.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["proj-a", "proj-b"], "{summaries:?}");
        assert_eq!(summaries[0].cache_status, CacheStatus::Fresh);
        assert_eq!(summaries[0].updated_at, Some(42));
        assert_eq!(summaries[1].cache_status, CacheStatus::None);
        assert_eq!(summaries[1].updated_at, None);

        // Cambiar el contenido del archivo stalen la caché.
        write(
            &proj_a.join("src/main.rs"),
            "fn main() { println!(\"x\"); }\n",
        );
        let summaries = list_projects_in_root_with_exclusions(&root, &conn, &[]).unwrap();
        assert_eq!(summaries[0].cache_status, CacheStatus::Stale);
        assert_eq!(summaries[1].cache_status, CacheStatus::None);
    }

    #[test]
    fn read_cache_hints_aligns_with_dirs_and_handles_legacy_db() {
        // BD legacy sin la tabla cache_generations: solo diagrams_cache.
        let conn = Connection::open(":memory:").unwrap();
        conn.execute(
            "CREATE TABLE diagrams_cache (\
             project_path TEXT PRIMARY KEY, tree_hash TEXT NOT NULL, updated_at INTEGER NOT NULL)",
            [],
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        conn.execute(
            "INSERT INTO diagrams_cache (project_path, tree_hash, updated_at) \
             VALUES (?1, ?2, 7)",
            params![proj.to_string_lossy().into_owned(), "abc"],
        )
        .unwrap();

        // La salida se alinea con los directorios de entrada, en su orden.
        let other = dir.path().join("otro");
        let hints = read_project_cache_hints(&conn, &[other.clone(), proj]).unwrap();
        assert_eq!(
            hints,
            vec![
                None,
                Some(ProjectCacheHint {
                    tree_hash: "abc".to_string(),
                    content_hash: None,
                    updated_at: 7,
                }),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn list_projects_without_cache_does_not_scan() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let proj_a = root.join("proj-a");
        let proj_b = root.join("proj-b");
        write(&proj_a.join("src/main.rs"), "fn main() {}\n");
        write(&proj_b.join("src/lib.rs"), "pub fn x() {}\n");

        let conn = init_db(&dir.path().join("cache.db")).unwrap();
        let scan_a = compute_tree_hash_and_scan_with_exclusions(&proj_a, &[]).unwrap();
        put_diagram(
            &conn,
            &CachedDiagram {
                project_path: proj_a.to_string_lossy().into_owned(),
                tree_hash: scan_a.tree_hash.clone(),
                model: "mistral-large-latest".to_string(),
                explanation: "demo".to_string(),
                graph_json: "{}".to_string(),
                mermaid_code: "flowchart TD".to_string(),
                source_paths_json: "[]".to_string(),
                updated_at: 7,
                ..Default::default()
            },
        )
        .unwrap();

        // proj-b no tiene fila de caché y queda sin permisos de lectura:
        // cualquier escaneo fallaría al abrir la raíz confinada. Si
        // list_projects escaneara proyectos sin caché, devolvería Err en
        // lugar de CacheStatus::None.
        fs::set_permissions(&proj_b, fs::Permissions::from_mode(0o000)).unwrap();
        let result = list_projects_in_root_with_exclusions(&root, &conn, &[]);
        fs::set_permissions(&proj_b, fs::Permissions::from_mode(0o755)).unwrap();
        let summaries = result.unwrap();
        let names: Vec<&str> = summaries.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["proj-a", "proj-b"], "{summaries:?}");
        assert_eq!(summaries[0].cache_status, CacheStatus::Fresh);
        assert_eq!(summaries[0].updated_at, Some(7));
        assert_eq!(summaries[1].cache_status, CacheStatus::None);
        assert_eq!(summaries[1].updated_at, None);
    }
}
