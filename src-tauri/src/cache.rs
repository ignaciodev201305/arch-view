use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use crate::models::{
    AppConfig, CacheGeneration, CacheReview, CachedDiagram, ChatFailureRecord, ChatMemoryRecord,
    ChatMessageRecord, ChatStateRecord, SequenceFlowRecord, SubsystemWiki,
};

pub struct DbState {
    pub conn: std::sync::Arc<Mutex<Connection>>,
    pub secret_path: PathBuf,
}

pub fn managed_data_dir() -> Result<PathBuf, String> {
    let base = dirs::data_local_dir()
        .ok_or_else(|| "no se pudo resolver el directorio de datos local".to_string())?;
    Ok(base.join("diagram-projects"))
}

pub fn default_db_path() -> Result<PathBuf, String> {
    Ok(managed_data_dir()?.join("cache.db"))
}

pub fn default_secret_path() -> Result<PathBuf, String> {
    Ok(managed_data_dir()?.join(".mistral_key"))
}

/// Resuelve la ruta efectiva: limpia `.`/`..` y canonicaliza el prefijo existente más largo.
pub fn resolve_effective_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => path.to_path_buf(),
        }
    };
    let mut clean = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other.as_os_str()),
        }
    }
    let mut prefix = clean.as_path();
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    while !prefix.exists() {
        match (prefix.file_name(), prefix.parent()) {
            (Some(name), Some(parent)) => {
                suffix.push(name.to_os_string());
                prefix = parent;
            }
            _ => break,
        }
    }
    let mut result = std::fs::canonicalize(prefix).unwrap_or_else(|_| prefix.to_path_buf());
    for part in suffix.into_iter().rev() {
        result.push(part);
    }
    result
}

/// Directorios gestionados efectivos: unión deduplicada del directorio predeterminado
/// y del directorio padre de `path` (p. ej. el almacén de claves o la base de datos).
pub fn effective_managed_data_dirs_for_path(path: &Path) -> Vec<PathBuf> {
    let mut dirs = effective_managed_data_dirs();
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let resolved = resolve_effective_path(parent);
            if !dirs.iter().any(|existing| existing == &resolved) {
                dirs.push(resolved);
            }
        }
    }
    dirs
}

/// Directorios gestionados efectivos derivados del almacén de claves configurado
/// unidos con la ubicación predeterminada de la aplicación.
pub fn effective_managed_data_dirs_for_secret(secret_path: &Path) -> Vec<PathBuf> {
    effective_managed_data_dirs_for_path(secret_path)
}

/// Directorios gestionados efectivos según la ubicación predeterminada de la aplicación.
pub fn effective_managed_data_dirs() -> Vec<PathBuf> {
    match managed_data_dir() {
        Ok(dir) => vec![resolve_effective_path(&dir)],
        Err(_) => Vec::new(),
    }
}

/// `true` si una ruta ya resuelta pertenece al directorio gestionado o a un subdirectorio.
pub fn path_is_in_managed_dirs(candidate_effective: &Path, managed_dirs: &[PathBuf]) -> bool {
    managed_dirs
        .iter()
        .any(|dir| candidate_effective == dir || candidate_effective.starts_with(dir))
}

pub fn read_api_key(secret_path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(secret_path) {
        Ok(content) => {
            let trimmed = content.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "no se pudo leer la API key ({}): {e}",
            secret_path.display()
        )),
    }
}

pub fn write_api_key(secret_path: &Path, key: &str) -> Result<(), String> {
    if let Some(parent) = secret_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("no se pudo crear {}: {e}", parent.display()))?;
        }
    }
    let trimmed = key.trim();
    #[cfg(unix)]
    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(secret_path)
            .map_err(|e| {
                format!(
                    "no se pudo escribir la API key ({}): {e}",
                    secret_path.display()
                )
            })?;
        file.write_all(trimmed.as_bytes()).map_err(|e| {
            format!(
                "no se pudo escribir la API key ({}): {e}",
                secret_path.display()
            )
        })?;
        std::fs::set_permissions(secret_path, std::fs::Permissions::from_mode(0o600)).map_err(
            |e| {
                format!(
                    "no se pudieron fijar permisos 0600 en {}: {e}",
                    secret_path.display()
                )
            },
        )?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(secret_path, trimmed).map_err(|e| {
            format!(
                "no se pudo escribir la API key ({}): {e}",
                secret_path.display()
            )
        })?;
    }
    Ok(())
}

pub fn mask_api_key(key: Option<&str>) -> (bool, Option<String>) {
    let Some(key) = key else {
        return (false, None);
    };
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return (false, None);
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let start = chars.len().saturating_sub(4);
    (true, Some(chars[start..].iter().collect()))
}

pub fn migrate_api_key(conn: &Connection, secret_path: &Path) -> Result<(), String> {
    let Some(legacy) = get_raw(conn, "mistral_api_key")? else {
        return Ok(());
    };
    if !legacy.trim().is_empty() && read_api_key(secret_path)?.is_none() {
        write_api_key(secret_path, &legacy)?;
    }
    conn.execute_batch("PRAGMA secure_delete = ON;")
        .map_err(|e| format!("no se pudo activar secure_delete en SQLite: {e}"))?;
    conn.execute("DELETE FROM app_config WHERE key = 'mistral_api_key'", [])
        .map_err(|e| format!("no se pudo eliminar la API key legacy de SQLite: {e}"))?;
    conn.execute_batch("VACUUM;")
        .map_err(|e| format!("no se pudo compactar SQLite tras migrar la API key: {e}"))?;
    Ok(())
}

pub fn init_db(path: &Path) -> Result<Connection, String> {
    init_db_internal(path, true)
}

/// Opens/creates a database for agent maintenance without reading or migrating
/// provider credentials. The desktop uses `init_db`; both share the schema.
pub fn init_db_for_maintenance(path: &Path) -> Result<Connection, String> {
    init_db_internal(path, false)
}

fn init_db_internal(path: &Path, migrate_secrets: bool) -> Result<Connection, String> {
    let conn = open_writable_cache(path)?;
    ensure_schema(&conn)?;
    if migrate_secrets && path != Path::new(":memory:") {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                let secret_path = parent.join(".mistral_key");
                migrate_api_key(&conn, &secret_path)?;
            }
        }
    }
    Ok(conn)
}
pub(crate) fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS app_config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS diagrams_cache (
            project_path TEXT PRIMARY KEY,
            tree_hash TEXT NOT NULL,
            model TEXT NOT NULL,
            explanation TEXT NOT NULL,
            graph_json TEXT NOT NULL,
            mermaid_code TEXT NOT NULL,
            source_paths_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_instructions (
            project_path TEXT PRIMARY KEY,
            instructions TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS subsystem_wikis (
            project_path TEXT NOT NULL,
            group_id TEXT NOT NULL,
            tree_hash TEXT NOT NULL,
            model TEXT NOT NULL,
            markdown TEXT NOT NULL,
            graph_json TEXT NOT NULL,
            mermaid_code TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (project_path, group_id)
        );
        CREATE TABLE IF NOT EXISTS sequence_flows (
            project_path TEXT NOT NULL,
            flow_key TEXT NOT NULL,
            query TEXT NOT NULL,
            tree_hash TEXT NOT NULL,
            model TEXT NOT NULL,
            sequence_json TEXT NOT NULL,
            mermaid_code TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (project_path, flow_key)
        );
        CREATE TABLE IF NOT EXISTS project_chats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_path TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            trace_json TEXT,
            created_at INTEGER NOT NULL,
            conversation_generation INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_project_chats_path_id
            ON project_chats (project_path, id);
        CREATE TABLE IF NOT EXISTS project_chat_memory (
            project_path TEXT PRIMARY KEY,
            summary TEXT NOT NULL,
            summarized_until_id INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            conversation_generation INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS project_chat_generations (
            project_path TEXT PRIMARY KEY,
            generation INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_chat_failures (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_path TEXT NOT NULL,
            kind TEXT NOT NULL,
            outcome TEXT,
            model TEXT NOT NULL,
            provider TEXT,
            content_shape TEXT,
            reasoning_present INTEGER NOT NULL DEFAULT 0,
            finish_reason TEXT,
            attempts_count INTEGER NOT NULL DEFAULT 0,
            files_read_json TEXT NOT NULL DEFAULT '[]',
            total_tokens INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_chat_failures_path_id
            ON project_chat_failures (project_path, id);
        CREATE TABLE IF NOT EXISTS cache_generations (
            project_path TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            tree_hash TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            scan_hash TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cache_snapshots (
            project_path TEXT NOT NULL,
            generation INTEGER NOT NULL,
            path TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY (project_path, generation, path)
        );
        CREATE INDEX IF NOT EXISTS idx_cache_snapshots_current
            ON cache_snapshots (project_path, generation, path);
        CREATE TABLE IF NOT EXISTS cache_artifact_invalidations (
            project_path TEXT NOT NULL,
            artifact_type TEXT NOT NULL,
            artifact_key TEXT NOT NULL,
            generation INTEGER NOT NULL,
            invalidated INTEGER NOT NULL DEFAULT 1,
            content_hash TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (project_path, artifact_type, artifact_key)
        );
        CREATE TABLE IF NOT EXISTS symbol_index (
            project_path TEXT NOT NULL,
            path TEXT NOT NULL,
            line INTEGER NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            language TEXT NOT NULL,
            PRIMARY KEY (project_path, path, line, name, kind)
        );
        CREATE TABLE IF NOT EXISTS symbol_index_files (
            project_path TEXT NOT NULL,
            path TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY (project_path, path)
        );
        CREATE TABLE IF NOT EXISTS symbol_index_meta (
            project_path TEXT PRIMARY KEY,
            schema_version INTEGER NOT NULL,
            content_hash TEXT NOT NULL
        );",
    )
    .map_err(|e| format!("no se pudieron crear las tablas: {e}"))?;
    migrate_chat_generations(conn)?;
    migrate_cache_artifact_reviews(conn)?;
    Ok(())
}

/// Opens a writable cache without migrating rows or tables.
pub fn open_writable_cache(path: &Path) -> Result<Connection, String> {
    if path != Path::new(":memory:") {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("no se pudo crear {}: {e}", parent.display()))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
                }
            }
        }
    }
    let conn = Connection::open(path)
        .map_err(|e| format!("no se pudo abrir la base de datos {}: {e}", path.display()))?;
    #[cfg(unix)]
    if path != Path::new(":memory:") {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|e| {
            format!(
                "no se pudieron fijar permisos 0600 en {}: {e}",
                path.display()
            )
        })?;
    }
    let _ = conn.execute_batch("PRAGMA secure_delete = ON;");
    conn.busy_timeout(Duration::from_secs(10))
        .map_err(|e| format!("no se pudo configurar el timeout de SQLite: {e}"))?;
    Ok(conn)
}

fn get_raw(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM app_config WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| format!("error leyendo configuración ({key}): {e}"))
}

pub fn secret_path_for_provider(base_secret_path: &Path, provider: &str) -> PathBuf {
    if provider == "openrouter" {
        if let Some(parent) = base_secret_path.parent() {
            return parent.join(".openrouter_key");
        }
        return PathBuf::from(".openrouter_key");
    }
    base_secret_path.to_path_buf()
}

pub fn get_config(conn: &Connection, secret_path: &Path) -> Result<AppConfig, String> {
    let mut config = AppConfig::default();
    if let Some(v) = get_raw(conn, "root_dir")? {
        config.root_dir = v;
    }
    if let Some(v) = get_raw(conn, "provider")? {
        if v == "mistral" || v == "openrouter" {
            config.provider = v;
        }
    }
    if let Some(v) = get_raw(conn, "model")? {
        config.model = v;
    }
    if let Some(v) = get_raw(conn, "editor_cmd")? {
        config.editor_cmd = v;
    }
    let active_secret_path = secret_path_for_provider(secret_path, &config.provider);
    let api_key = read_api_key(&active_secret_path)?;
    let (has_api_key, api_key_last4) = mask_api_key(api_key.as_deref());
    config.has_api_key = has_api_key;
    config.api_key_last4 = api_key_last4;
    config.mistral_api_key = None;
    Ok(config)
}

pub fn set_config(
    conn: &Connection,
    secret_path: &Path,
    config: &AppConfig,
) -> Result<AppConfig, String> {
    let provider = if config.provider == "openrouter" {
        "openrouter".to_string()
    } else {
        "mistral".to_string()
    };
    let entries: [(&str, &String); 4] = [
        ("root_dir", &config.root_dir),
        ("provider", &provider),
        ("model", &config.model),
        ("editor_cmd", &config.editor_cmd),
    ];
    for (key, value) in entries {
        conn.execute(
            "INSERT INTO app_config (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(|e| format!("error guardando configuración ({key}): {e}"))?;
    }
    if let Some(new_key) = &config.mistral_api_key {
        if !new_key.trim().is_empty() {
            let active_secret_path = secret_path_for_provider(secret_path, &provider);
            write_api_key(&active_secret_path, new_key)?;
        }
    }
    get_config(conn, secret_path)
}

pub fn get_diagram(conn: &Connection, project_path: &str) -> Result<Option<CachedDiagram>, String> {
    let item = conn
        .query_row(
            "SELECT project_path, tree_hash, model, explanation, graph_json, \
         mermaid_code, source_paths_json, updated_at \
         FROM diagrams_cache WHERE project_path = ?1",
            params![project_path],
            |row| {
                Ok(CachedDiagram {
                    project_path: row.get(0)?,
                    tree_hash: row.get(1)?,
                    model: row.get(2)?,
                    explanation: row.get(3)?,
                    graph_json: row.get(4)?,
                    mermaid_code: row.get(5)?,
                    source_paths_json: row.get(6)?,
                    updated_at: row.get(7)?,
                    generation: None,
                    content_hash: None,
                    scan_hash: None,
                    base_generation: None,
                    base_updated_at: None,
                    base_tree_hash: None,
                    base_graph_hash: None,
                    expected_artifacts_hash: None,
                })
            },
        )
        .optional()
        .map_err(|e| format!("error leyendo diagrama cacheado ({project_path}): {e}"))?;
    let Some(mut item) = item else {
        return Ok(None);
    };
    if let Some(generation) = get_cache_generation(conn, project_path)? {
        item.generation = Some(generation.generation);
        item.content_hash = Some(generation.content_hash);
        item.scan_hash = Some(generation.scan_hash);
        // These are read-only hints for the desktop's next safe generation.
        item.base_generation = Some(generation.generation);
        item.base_updated_at = Some(item.updated_at);
        item.base_tree_hash = Some(item.tree_hash.clone());
        item.base_graph_hash = Some(crate::cache_maintenance::graph_hash(&item.graph_json));
    }
    if item.base_updated_at.is_none() {
        item.base_updated_at = Some(item.updated_at);
        item.base_tree_hash = Some(item.tree_hash.clone());
        item.base_graph_hash = Some(crate::cache_maintenance::graph_hash(&item.graph_json));
    }
    item.expected_artifacts_hash = Some(artifact_fingerprint(conn, project_path)?);
    Ok(Some(item))
}

pub(crate) fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![table],
        |row| row.get::<_, i64>(0),
    )
    .map(|value| value != 0)
    .map_err(|e| format!("error comprobando tabla {table}: {e}"))
}

/// Builds the optimistic review for the existing desktop generation flow.
/// The frontend supplies the freshly scanned item; status supplies the base
/// row and artifact fingerprint so concurrent agent writes are still rejected.
pub fn models_review_for_desktop(item: &CachedDiagram) -> CacheReview {
    CacheReview {
        base_generation: item.base_generation,
        base_updated_at: item.base_updated_at,
        base_tree_hash: item.base_tree_hash.clone(),
        base_graph_hash: item.base_graph_hash.clone(),
        expected_artifacts_hash: item.expected_artifacts_hash.clone(),
        expected_tree_hash: Some(item.tree_hash.clone()),
        expected_content_hash: item.content_hash.clone(),
        expected_scan_hash: item.scan_hash.clone(),
    }
}

pub fn get_cache_generation(
    conn: &Connection,
    project_path: &str,
) -> Result<Option<CacheGeneration>, String> {
    if !table_exists(conn, "cache_generations")? {
        return Ok(None);
    }
    conn.query_row(
        "SELECT project_path, generation, tree_hash, content_hash, scan_hash, created_at \
         FROM cache_generations WHERE project_path = ?1",
        params![project_path],
        |row| {
            Ok(CacheGeneration {
                project_path: row.get(0)?,
                generation: row.get(1)?,
                tree_hash: row.get(2)?,
                content_hash: row.get(3)?,
                scan_hash: row.get(4)?,
                created_at: row.get(5)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("error leyendo generación de caché ({project_path}): {e}"))
}

pub fn artifact_fingerprint(conn: &Connection, project_path: &str) -> Result<String, String> {
    let mut hasher = Sha256::new();
    if table_exists(conn, "subsystem_wikis")? {
        for group_id in list_subsystem_wikis(conn, project_path)? {
            if let Some(wiki) = get_subsystem_wiki(conn, project_path, &group_id)? {
                for value in [
                    wiki.group_id,
                    wiki.tree_hash,
                    wiki.model,
                    wiki.markdown,
                    wiki.graph_json,
                    wiki.mermaid_code,
                    wiki.updated_at.to_string(),
                    wiki.invalidated.to_string(),
                    wiki.content_hash.unwrap_or_default(),
                ] {
                    hasher.update(value.as_bytes());
                    hasher.update([0]);
                }
            }
        }
    }
    if table_exists(conn, "sequence_flows")? {
        for flow in list_sequence_flows(conn, project_path)? {
            for value in [
                flow.flow_key,
                flow.query,
                flow.tree_hash,
                flow.model,
                flow.sequence_json,
                flow.mermaid_code,
                flow.updated_at.to_string(),
                flow.invalidated.to_string(),
                flow.content_hash.unwrap_or_default(),
            ] {
                hasher.update(value.as_bytes());
                hasher.update([0]);
            }
        }
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn artifact_review(
    conn: &Connection,
    project_path: &str,
    artifact_type: &str,
    artifact_key: &str,
) -> Result<(bool, Option<String>), String> {
    if !table_exists(conn, "cache_artifact_invalidations")? {
        return Ok((false, None));
    }
    conn.query_row(
        "SELECT invalidated, content_hash FROM cache_artifact_invalidations \
         WHERE project_path = ?1 AND artifact_type = ?2 AND artifact_key = ?3",
        params![project_path, artifact_type, artifact_key],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
    )
    .optional()
    .map(|value| {
        value
            .map(|(invalidated, hash)| (invalidated != 0, hash))
            .unwrap_or((false, None))
    })
    .map_err(|e| format!("error leyendo invalidación de artefacto: {e}"))
}

pub fn review_artifact(
    conn: &Connection,
    project_path: &str,
    artifact_type: &str,
    artifact_key: &str,
    generation: i64,
    invalidated: bool,
    content_hash: Option<&str>,
    updated_at: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO cache_artifact_invalidations \
         (project_path, artifact_type, artifact_key, generation, invalidated, content_hash, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(project_path, artifact_type, artifact_key) DO UPDATE SET \
           generation = excluded.generation, invalidated = excluded.invalidated, \
           content_hash = excluded.content_hash, updated_at = excluded.updated_at",
        params![project_path, artifact_type, artifact_key, generation, invalidated as i64, content_hash, updated_at],
    )
    .map_err(|e| format!("error guardando revisión de artefacto: {e}"))?;
    Ok(())
}

pub fn get_instructions(conn: &Connection, project_path: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT instructions FROM project_instructions WHERE project_path = ?1",
        params![project_path],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map(|opt| opt.unwrap_or_default())
    .map_err(|e| format!("error leyendo instrucciones del proyecto ({project_path}): {e}"))
}

pub fn set_instructions(
    conn: &Connection,
    project_path: &str,
    instructions: &str,
) -> Result<(), String> {
    if instructions.trim().is_empty() {
        conn.execute(
            "DELETE FROM project_instructions WHERE project_path = ?1",
            params![project_path],
        )
        .map_err(|e| format!("error limpiando instrucciones del proyecto ({project_path}): {e}"))?;
    } else {
        conn.execute(
            "INSERT INTO project_instructions (project_path, instructions) VALUES (?1, ?2) \
             ON CONFLICT(project_path) DO UPDATE SET instructions = excluded.instructions",
            params![project_path, instructions],
        )
        .map_err(|e| format!("error guardando instrucciones del proyecto ({project_path}): {e}"))?;
    }
    Ok(())
}

pub fn put_diagram(conn: &Connection, item: &CachedDiagram) -> Result<(), String> {
    conn.execute(
        "INSERT INTO diagrams_cache \
         (project_path, tree_hash, model, explanation, graph_json, mermaid_code, \
          source_paths_json, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(project_path) DO UPDATE SET \
           tree_hash = excluded.tree_hash, model = excluded.model, \
           explanation = excluded.explanation, graph_json = excluded.graph_json, \
           mermaid_code = excluded.mermaid_code, \
           source_paths_json = excluded.source_paths_json, \
           updated_at = excluded.updated_at",
        params![
            item.project_path,
            item.tree_hash,
            item.model,
            item.explanation,
            item.graph_json,
            item.mermaid_code,
            item.source_paths_json,
            item.updated_at,
        ],
    )
    .map_err(|e| {
        format!(
            "error guardando diagrama cacheado ({}): {e}",
            item.project_path
        )
    })?;
    Ok(())
}

pub fn get_subsystem_wiki(
    conn: &Connection,
    project_path: &str,
    group_id: &str,
) -> Result<Option<SubsystemWiki>, String> {
    let wiki = conn
        .query_row(
            "SELECT project_path, group_id, tree_hash, model, markdown, graph_json, \
         mermaid_code, updated_at \
         FROM subsystem_wikis WHERE project_path = ?1 AND group_id = ?2",
            params![project_path, group_id],
            |row| {
                Ok(SubsystemWiki {
                    project_path: row.get(0)?,
                    group_id: row.get(1)?,
                    tree_hash: row.get(2)?,
                    model: row.get(3)?,
                    markdown: row.get(4)?,
                    graph_json: row.get(5)?,
                    mermaid_code: row.get(6)?,
                    updated_at: row.get(7)?,
                    invalidated: false,
                    content_hash: None,
                })
            },
        )
        .optional()
        .map_err(|e| {
            format!("error leyendo wiki de subsistema ({project_path}, {group_id}): {e}")
        })?;
    let Some(mut wiki) = wiki else {
        return Ok(None);
    };
    let (invalidated, content_hash) = artifact_review(conn, project_path, "wiki", group_id)?;
    wiki.invalidated = invalidated;
    wiki.content_hash = content_hash;
    Ok(Some(wiki))
}

const MAX_WIKI_MARKDOWN_BYTES: usize = 256 * 1024;
const MAX_STORED_GRAPH_JSON_BYTES: usize = 512 * 1024;
const MAX_STORED_SEQUENCE_JSON_BYTES: usize = 512 * 1024;
const MAX_STORED_MERMAID_BYTES: usize = 256 * 1024;

fn is_safe_graph_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && id.len() <= 96
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn validate_stored_wiki_payload(item: &SubsystemWiki) -> Result<(), String> {
    if item.markdown.len() > MAX_WIKI_MARKDOWN_BYTES {
        return Err(format!(
            "markdown de wiki excede el límite de {MAX_WIKI_MARKDOWN_BYTES} bytes"
        ));
    }
    if item.graph_json.len() > MAX_STORED_GRAPH_JSON_BYTES {
        return Err(format!(
            "graph_json de wiki excede el límite de {MAX_STORED_GRAPH_JSON_BYTES} bytes"
        ));
    }
    if item.mermaid_code.len() > MAX_STORED_MERMAID_BYTES {
        return Err(format!(
            "mermaid_code de wiki excede el límite de {MAX_STORED_MERMAID_BYTES} bytes"
        ));
    }
    let value: serde_json::Value = serde_json::from_str(&item.graph_json)
        .map_err(|e| format!("graph_json de wiki no es JSON válido: {e}"))?;
    let Some(obj) = value.as_object() else {
        return Err("graph_json de wiki debe ser un objeto JSON".to_string());
    };
    if let Some(groups) = obj.get("groups").and_then(|v| v.as_array()) {
        if groups.len() > 50 {
            return Err("graph_json de wiki excede el límite de grupos (50)".to_string());
        }
        for g in groups {
            if let Some(id) = g.get("id").and_then(|v| v.as_str()) {
                if !is_safe_graph_id(id) {
                    return Err(format!("id de grupo inválido en graph_json de wiki: {id}"));
                }
            }
        }
    }
    if let Some(nodes) = obj.get("nodes").and_then(|v| v.as_array()) {
        if nodes.len() > 200 {
            return Err("graph_json de wiki excede el límite de nodos (200)".to_string());
        }
        for n in nodes {
            if let Some(id) = n.get("id").and_then(|v| v.as_str()) {
                if !is_safe_graph_id(id) {
                    return Err(format!("id de nodo inválido en graph_json de wiki: {id}"));
                }
            }
        }
    }
    if let Some(edges) = obj.get("edges").and_then(|v| v.as_array()) {
        if edges.len() > 400 {
            return Err("graph_json de wiki excede el límite de aristas (400)".to_string());
        }
        for e in edges {
            for field in ["from", "to"] {
                if let Some(id) = e.get(field).and_then(|v| v.as_str()) {
                    if !is_safe_graph_id(id) {
                        return Err(format!(
                            "id de arista ({field}) inválido en graph_json de wiki: {id}"
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn validate_stored_sequence_payload(item: &SequenceFlowRecord) -> Result<(), String> {
    if item.sequence_json.len() > MAX_STORED_SEQUENCE_JSON_BYTES {
        return Err(format!(
            "sequence_json excede el límite de {MAX_STORED_SEQUENCE_JSON_BYTES} bytes"
        ));
    }
    if item.mermaid_code.len() > MAX_STORED_MERMAID_BYTES {
        return Err(format!(
            "mermaid_code de secuencia excede el límite de {MAX_STORED_MERMAID_BYTES} bytes"
        ));
    }
    let value: serde_json::Value = serde_json::from_str(&item.sequence_json)
        .map_err(|e| format!("sequence_json no es JSON válido: {e}"))?;
    let Some(obj) = value.as_object() else {
        return Err("sequence_json debe ser un objeto JSON".to_string());
    };
    if let Some(participants) = obj.get("participants").and_then(|v| v.as_array()) {
        if participants.len() > 64 {
            return Err("sequence_json excede el límite de participantes (64)".to_string());
        }
    }
    if let Some(steps) = obj.get("steps").and_then(|v| v.as_array()) {
        if steps.len() > 200 {
            return Err("sequence_json excede el límite de pasos (200)".to_string());
        }
    }
    Ok(())
}

pub fn put_subsystem_wiki(conn: &Connection, item: &SubsystemWiki) -> Result<(), String> {
    validate_stored_wiki_payload(item)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("error iniciando guardado de wiki: {e}"))?;
    tx.execute(
        "INSERT INTO subsystem_wikis \
         (project_path, group_id, tree_hash, model, markdown, graph_json, \
          mermaid_code, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(project_path, group_id) DO UPDATE SET \
           tree_hash = excluded.tree_hash, model = excluded.model, \
           markdown = excluded.markdown, graph_json = excluded.graph_json, \
           mermaid_code = excluded.mermaid_code, \
           updated_at = excluded.updated_at",
        params![
            item.project_path,
            item.group_id,
            item.tree_hash,
            item.model,
            item.markdown,
            item.graph_json,
            item.mermaid_code,
            item.updated_at,
        ],
    )
    .map_err(|e| {
        format!(
            "error guardando wiki de subsistema ({}, {}): {e}",
            item.project_path, item.group_id
        )
    })?;
    if let Some(hash) = item.content_hash.as_deref() {
        review_artifact(
            &tx,
            &item.project_path,
            "wiki",
            &item.group_id,
            0,
            false,
            Some(hash),
            item.updated_at,
        )?;
    } else {
        tx.execute("DELETE FROM cache_artifact_invalidations WHERE project_path = ?1 AND artifact_type = 'wiki' AND artifact_key = ?2", params![item.project_path, item.group_id])
            .map_err(|e| format!("error limpiando revisión de wiki: {e}"))?;
    }
    tx.commit()
        .map_err(|e| format!("error confirmando wiki: {e}"))
}

pub fn list_subsystem_wikis(conn: &Connection, project_path: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT group_id FROM subsystem_wikis \
             WHERE project_path = ?1 ORDER BY group_id ASC",
        )
        .map_err(|e| format!("error preparando listado de wikis ({project_path}): {e}"))?;
    let rows = stmt
        .query_map(params![project_path], |row| row.get::<_, String>(0))
        .map_err(|e| format!("error leyendo wikis de subsistema ({project_path}): {e}"))?;
    let mut group_ids = Vec::new();
    for row in rows {
        group_ids.push(
            row.map_err(|e| format!("error leyendo wikis de subsistema ({project_path}): {e}"))?,
        );
    }
    Ok(group_ids)
}

pub fn list_sequence_flows(
    conn: &Connection,
    project_path: &str,
) -> Result<Vec<SequenceFlowRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT project_path, flow_key, query, tree_hash, model, sequence_json, \
             mermaid_code, updated_at \
             FROM sequence_flows WHERE project_path = ?1 \
             ORDER BY updated_at DESC, flow_key ASC",
        )
        .map_err(|e| format!("error preparando listado de flujos ({project_path}): {e}"))?;
    let rows = stmt
        .query_map(params![project_path], |row| {
            Ok(SequenceFlowRecord {
                project_path: row.get(0)?,
                flow_key: row.get(1)?,
                query: row.get(2)?,
                tree_hash: row.get(3)?,
                model: row.get(4)?,
                sequence_json: row.get(5)?,
                mermaid_code: row.get(6)?,
                updated_at: row.get(7)?,
                invalidated: false,
                content_hash: None,
            })
        })
        .map_err(|e| format!("error leyendo flujos de secuencia ({project_path}): {e}"))?;
    let mut flows = Vec::new();
    for row in rows {
        let mut flow =
            row.map_err(|e| format!("error leyendo flujos de secuencia ({project_path}): {e}"))?;
        let (invalidated, content_hash) =
            artifact_review(conn, project_path, "flow", &flow.flow_key)?;
        flow.invalidated = invalidated;
        flow.content_hash = content_hash;
        flows.push(flow);
    }
    Ok(flows)
}

pub fn get_sequence_flow(
    conn: &Connection,
    project_path: &str,
    flow_key: &str,
) -> Result<Option<SequenceFlowRecord>, String> {
    let flow = conn
        .query_row(
            "SELECT project_path, flow_key, query, tree_hash, model, sequence_json, \
         mermaid_code, updated_at \
         FROM sequence_flows WHERE project_path = ?1 AND flow_key = ?2",
            params![project_path, flow_key],
            |row| {
                Ok(SequenceFlowRecord {
                    project_path: row.get(0)?,
                    flow_key: row.get(1)?,
                    query: row.get(2)?,
                    tree_hash: row.get(3)?,
                    model: row.get(4)?,
                    sequence_json: row.get(5)?,
                    mermaid_code: row.get(6)?,
                    updated_at: row.get(7)?,
                    invalidated: false,
                    content_hash: None,
                })
            },
        )
        .optional()
        .map_err(|e| {
            format!("error leyendo flujo de secuencia ({project_path}, {flow_key}): {e}")
        })?;
    let Some(mut flow) = flow else {
        return Ok(None);
    };
    let (invalidated, content_hash) = artifact_review(conn, project_path, "flow", flow_key)?;
    flow.invalidated = invalidated;
    flow.content_hash = content_hash;
    Ok(Some(flow))
}

pub fn put_sequence_flow(conn: &Connection, item: &SequenceFlowRecord) -> Result<(), String> {
    validate_stored_sequence_payload(item)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("error iniciando guardado de flujo: {e}"))?;
    tx.execute(
        "INSERT INTO sequence_flows \
         (project_path, flow_key, query, tree_hash, model, sequence_json, \
          mermaid_code, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(project_path, flow_key) DO UPDATE SET \
           query = excluded.query, tree_hash = excluded.tree_hash, \
           model = excluded.model, sequence_json = excluded.sequence_json, \
           mermaid_code = excluded.mermaid_code, updated_at = excluded.updated_at",
        params![
            item.project_path,
            item.flow_key,
            item.query,
            item.tree_hash,
            item.model,
            item.sequence_json,
            item.mermaid_code,
            item.updated_at,
        ],
    )
    .map_err(|e| {
        format!(
            "error guardando flujo de secuencia ({}, {}): {e}",
            item.project_path, item.flow_key
        )
    })?;
    if let Some(hash) = item.content_hash.as_deref() {
        review_artifact(
            &tx,
            &item.project_path,
            "flow",
            &item.flow_key,
            0,
            false,
            Some(hash),
            item.updated_at,
        )?;
    } else {
        tx.execute("DELETE FROM cache_artifact_invalidations WHERE project_path = ?1 AND artifact_type = 'flow' AND artifact_key = ?2", params![item.project_path, item.flow_key])
            .map_err(|e| format!("error limpiando revisión de flujo: {e}"))?;
    }
    tx.commit()
        .map_err(|e| format!("error confirmando flujo: {e}"))
}

pub fn delete_sequence_flow(
    conn: &Connection,
    project_path: &str,
    flow_key: &str,
) -> Result<(), String> {
    conn.execute(
        "DELETE FROM sequence_flows WHERE project_path = ?1 AND flow_key = ?2",
        params![project_path, flow_key],
    )
    .map_err(|e| {
        format!("error eliminando flujo de secuencia ({project_path}, {flow_key}): {e}")
    })?;
    Ok(())
}

/// Añade `conversation_generation` a bases anteriores a la migración.
/// Las filas existentes quedan en la generación 0, que es la generación
/// implícita de un proyecto sin fila en `project_chat_generations`, así que
/// el historial previo sigue visible sin reescribir datos.
fn migrate_cache_artifact_reviews(conn: &Connection) -> Result<(), String> {
    if !table_exists(conn, "cache_artifact_invalidations")? {
        return Ok(());
    }
    let mut stmt = conn
        .prepare("PRAGMA table_info(cache_artifact_invalidations)")
        .map_err(|e| format!("error leyendo esquema de reviews: {e}"))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("error leyendo columnas de reviews: {e}"))?;
    let mut has_content_hash = false;
    for column in columns {
        if column.map_err(|e| format!("error leyendo columna de reviews: {e}"))? == "content_hash" {
            has_content_hash = true;
        }
    }
    drop(stmt);
    if !has_content_hash {
        conn.execute(
            "ALTER TABLE cache_artifact_invalidations ADD COLUMN content_hash TEXT",
            [],
        )
        .map_err(|e| format!("error migrando reviews de artefactos: {e}"))?;
    }
    Ok(())
}

fn migrate_chat_generations(conn: &Connection) -> Result<(), String> {
    for table in ["project_chats", "project_chat_memory"] {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|e| format!("error leyendo esquema de {table}: {e}"))?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| format!("error leyendo esquema de {table}: {e}"))?;
        let mut has_column = false;
        for column in columns {
            if column.map_err(|e| format!("error leyendo esquema de {table}: {e}"))?
                == "conversation_generation"
            {
                has_column = true;
            }
        }
        drop(stmt);
        if !has_column {
            conn.execute(
                &format!(
                    "ALTER TABLE {table} \
                     ADD COLUMN conversation_generation INTEGER NOT NULL DEFAULT 0"
                ),
                [],
            )
            .map_err(|e| format!("error migrando la generación de chat en {table}: {e}"))?;
        }
    }
    Ok(())
}

/// Generación actual de la conversación de un proyecto (0 si nunca se borró).
pub fn chat_generation(conn: &Connection, project_path: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT generation FROM project_chat_generations WHERE project_path = ?1",
        params![project_path],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map(|opt| opt.unwrap_or(0))
    .map_err(|e| format!("error leyendo la generación de chat ({project_path}): {e}"))
}

/// Estado completo del chat bajo una única posesión del lock de la conexión
/// (el llamante retiene el `Mutex` de `DbState` durante toda la lectura): la
/// generación devuelta es la misma contra la que se filtran mensajes y
/// memoria, así que una respuesta jamás mezcla lecturas a ambos lados de un
/// borrado.
pub fn chat_state(conn: &Connection, project_path: &str) -> Result<ChatStateRecord, String> {
    let generation = chat_generation(conn, project_path)?;
    let messages = list_chat_messages(conn, project_path)?;
    let memory = get_chat_memory(conn, project_path)?;
    Ok(ChatStateRecord {
        generation,
        messages,
        memory,
    })
}

pub fn list_chat_messages(
    conn: &Connection,
    project_path: &str,
) -> Result<Vec<ChatMessageRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, project_path, role, content, trace_json, created_at, \
             conversation_generation \
             FROM project_chats WHERE project_path = ?1 \
             AND conversation_generation = COALESCE((SELECT generation \
               FROM project_chat_generations WHERE project_path = ?1), 0) \
             ORDER BY id ASC",
        )
        .map_err(|e| format!("error preparando historial de chat ({project_path}): {e}"))?;
    let rows = stmt
        .query_map(params![project_path], |row| {
            Ok(ChatMessageRecord {
                id: row.get(0)?,
                project_path: row.get(1)?,
                role: row.get(2)?,
                content: row.get(3)?,
                trace_json: row.get(4)?,
                created_at: row.get(5)?,
                conversation_generation: row.get(6)?,
            })
        })
        .map_err(|e| format!("error leyendo historial de chat ({project_path}): {e}"))?;
    let mut messages = Vec::new();
    for row in rows {
        messages.push(
            row.map_err(|e| format!("error leyendo historial de chat ({project_path}): {e}"))?,
        );
    }
    Ok(messages)
}

/// Inserta un mensaje solo si `conversation_generation` sigue siendo la
/// generación actual del proyecto. Devuelve `None` (sin escribir) cuando una
/// limpieza posterior ya invalidó la generación del llamante. La comprobación
/// y la inserción son una sola sentencia, atómica frente a `clear`.
pub fn append_chat_message(
    conn: &Connection,
    project_path: &str,
    role: &str,
    content: &str,
    trace_json: Option<&str>,
    created_at: i64,
    conversation_generation: i64,
) -> Result<Option<ChatMessageRecord>, String> {
    let inserted = conn
        .execute(
            "INSERT INTO project_chats \
             (project_path, role, content, trace_json, created_at, conversation_generation) \
             SELECT ?1, ?2, ?3, ?4, ?5, ?6 \
             WHERE COALESCE((SELECT generation FROM project_chat_generations \
               WHERE project_path = ?1), 0) = ?6",
            params![
                project_path,
                role,
                content,
                trace_json,
                created_at,
                conversation_generation,
            ],
        )
        .map_err(|e| format!("error guardando mensaje de chat ({project_path}): {e}"))?;
    if inserted == 0 {
        return Ok(None);
    }
    let id = conn.last_insert_rowid();
    Ok(Some(ChatMessageRecord {
        id,
        project_path: project_path.to_string(),
        role: role.to_string(),
        content: content.to_string(),
        trace_json: trace_json.map(String::from),
        created_at,
        conversation_generation,
    }))
}

/// Persiste un fallo tipado de turno en el registro local de diagnóstico.
/// El registro es independiente de la conversación: sobrevive al cierre de la
/// app y a `clear_chat_messages`, y por diseño solo guarda metadatos.
pub fn append_chat_failure(
    conn: &Connection,
    item: &ChatFailureRecord,
) -> Result<ChatFailureRecord, String> {
    let files_read_json = serde_json::to_string(&item.files_read)
        .map_err(|e| format!("error serializando rutas del fallo ({e}"))?;
    conn.execute(
        "INSERT INTO project_chat_failures \
         (project_path, kind, outcome, model, provider, content_shape, \
          reasoning_present, finish_reason, attempts_count, files_read_json, \
          total_tokens, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            item.project_path,
            item.kind,
            item.outcome,
            item.model,
            item.provider,
            item.content_shape,
            i64::from(item.reasoning_present),
            item.finish_reason,
            item.attempts_count,
            files_read_json,
            item.total_tokens,
            item.created_at,
        ],
    )
    .map_err(|e| format!("error guardando el fallo de chat ({}): {e}", item.project_path))?;
    let mut stored = item.clone();
    stored.id = conn.last_insert_rowid();
    Ok(stored)
}

/// Lista los fallos tipados registrados para un proyecto, en orden de llegada.
pub fn list_chat_failures(
    conn: &Connection,
    project_path: &str,
) -> Result<Vec<ChatFailureRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, project_path, kind, outcome, model, provider, \
             content_shape, reasoning_present, finish_reason, attempts_count, \
             files_read_json, total_tokens, created_at \
             FROM project_chat_failures WHERE project_path = ?1 \
             ORDER BY id ASC",
        )
        .map_err(|e| format!("error preparando fallos de chat ({project_path}): {e}"))?;
    let rows = stmt
        .query_map(params![project_path], |row| {
            let files_read_json: String = row.get(10)?;
            let files_read: Vec<String> =
                serde_json::from_str(&files_read_json).unwrap_or_default();
            Ok(ChatFailureRecord {
                id: row.get(0)?,
                project_path: row.get(1)?,
                kind: row.get(2)?,
                outcome: row.get(3)?,
                model: row.get(4)?,
                provider: row.get(5)?,
                content_shape: row.get(6)?,
                reasoning_present: row.get::<_, i64>(7)? != 0,
                finish_reason: row.get(8)?,
                attempts_count: row.get(9)?,
                files_read,
                total_tokens: row.get(11)?,
                created_at: row.get(12)?,
            })
        })
        .map_err(|e| format!("error leyendo fallos de chat ({project_path}): {e}"))?;
    let mut failures = Vec::new();
    for row in rows {
        failures.push(
            row.map_err(|e| format!("error leyendo fallos de chat ({project_path}): {e}"))?,
        );
    }
    Ok(failures)
}

/// Borra mensajes y memoria e invalida las escrituras pendientes en una sola
/// transacción: incrementa la generación del proyecto antes de borrar, así
/// ningún mensaje o memoria tardío (generación anterior) puede reaparecer.
/// Devuelve la nueva generación, que el frontend debe adoptar.
pub fn clear_chat_messages(conn: &Connection, project_path: &str) -> Result<i64, String> {
    // API transaccional de rusqlite: si el cuerpo falla, el Drop de la
    // transacción hace ROLLBACK; si COMMIT falla, commit() consume la
    // transacción y su Drop también revierte (drop_behavior = Rollback).
    // La conexión única de DbState nunca queda atrapada en una transacción
    // abierta: además se fuerza un ROLLBACK explícito tras un COMMIT fallido.
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("error iniciando la limpieza de chat ({project_path}): {e}"))?;
    let result = (|| -> Result<i64, String> {
        tx.execute(
            "INSERT INTO project_chat_generations (project_path, generation) \
             VALUES (?1, 1) \
             ON CONFLICT(project_path) DO UPDATE SET generation = generation + 1",
            params![project_path],
        )
        .map_err(|e| format!("error invalidando la conversación ({project_path}): {e}"))?;
        tx.execute(
            "DELETE FROM project_chats WHERE project_path = ?1",
            params![project_path],
        )
        .map_err(|e| format!("error limpiando historial de chat ({project_path}): {e}"))?;
        tx.execute(
            "DELETE FROM project_chat_memory WHERE project_path = ?1",
            params![project_path],
        )
        .map_err(|e| format!("error limpiando memoria de chat ({project_path}): {e}"))?;
        chat_generation(&tx, project_path)
    })();
    match result {
        Ok(generation) => match tx.commit() {
            Ok(()) => Ok(generation),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(format!(
                    "error confirmando la limpieza de chat ({project_path}): {e}"
                ))
            }
        },
        Err(e) => {
            let _ = tx.rollback();
            Err(e)
        }
    }
}

pub fn get_chat_memory(
    conn: &Connection,
    project_path: &str,
) -> Result<Option<ChatMemoryRecord>, String> {
    conn.query_row(
        "SELECT project_path, summary, summarized_until_id, updated_at, \
         conversation_generation \
         FROM project_chat_memory WHERE project_path = ?1 \
         AND conversation_generation = COALESCE((SELECT generation \
           FROM project_chat_generations WHERE project_path = ?1), 0)",
        params![project_path],
        |row| {
            Ok(ChatMemoryRecord {
                project_path: row.get(0)?,
                summary: row.get(1)?,
                summarized_until_id: row.get(2)?,
                updated_at: row.get(3)?,
                conversation_generation: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("error leyendo memoria de chat ({project_path}): {e}"))
}

/// Guarda la memoria solo si su generación sigue siendo la actual; la
/// comprobación y la escritura ocurren en la misma transacción inmediata que
/// usa `clear`, así una compactación tardía no resucita el resumen borrado.
/// Devuelve si la memoria quedó guardada.
pub fn set_chat_memory(conn: &Connection, item: &ChatMemoryRecord) -> Result<bool, String> {
    // Misma disciplina transaccional que clear_chat_messages: rollback
    // garantizado ante cualquier fallo, incluido el COMMIT.
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|e| {
        format!(
            "error iniciando el guardado de memoria de chat ({}): {e}",
            item.project_path
        )
    })?;
    let result = (|| -> Result<bool, String> {
        if chat_generation(&tx, &item.project_path)? != item.conversation_generation {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO project_chat_memory \
             (project_path, summary, summarized_until_id, updated_at, conversation_generation) \
             VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(project_path) DO UPDATE SET \
               summary = excluded.summary, \
               summarized_until_id = excluded.summarized_until_id, \
               updated_at = excluded.updated_at, \
               conversation_generation = excluded.conversation_generation",
            params![
                item.project_path,
                item.summary,
                item.summarized_until_id,
                item.updated_at,
                item.conversation_generation,
            ],
        )
        .map_err(|e| {
            format!(
                "error guardando memoria de chat ({}): {e}",
                item.project_path
            )
        })?;
        Ok(true)
    })();
    match result {
        Ok(false) => {
            let _ = tx.rollback();
            Ok(false)
        }
        Ok(true) => match tx.commit() {
            Ok(()) => Ok(true),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(format!(
                    "error confirmando la memoria de chat ({}): {e}",
                    item.project_path
                ))
            }
        },
        Err(e) => {
            let _ = tx.rollback();
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CachedDiagram, SequenceFlowRecord, SubsystemWiki};

    fn sample_diagram(project_path: &str, tree_hash: &str) -> CachedDiagram {
        CachedDiagram {
            project_path: project_path.to_string(),
            tree_hash: tree_hash.to_string(),
            model: "mistral-large-latest".to_string(),
            explanation: "explicación".to_string(),
            graph_json: "{}".to_string(),
            mermaid_code: "flowchart TD".to_string(),
            source_paths_json: "[]".to_string(),
            updated_at: 1_700_000_000,
            ..Default::default()
        }
    }

    #[test]
    fn config_defaults_then_set_and_get() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("nested/cache.db")).unwrap();
        let secret_path = dir.path().join("nested/.mistral_key");

        let initial = get_config(&conn, &secret_path).unwrap();
        assert_eq!(initial, AppConfig::default());
        assert_eq!(initial.model, "mistral-large-latest");
        assert_eq!(initial.editor_cmd, "code");
        assert!(!initial.has_api_key);
        assert_eq!(initial.api_key_last4, None);
        assert_eq!(initial.mistral_api_key, None);

        let custom = AppConfig {
            root_dir: "/home/user/projects".to_string(),
            provider: "openrouter".to_string(),
            model: "codestral-latest".to_string(),
            editor_cmd: "cursor".to_string(),
            has_api_key: false,
            api_key_last4: None,
            mistral_api_key: Some("test-secret-key-1234".to_string()),
        };
        let saved = set_config(&conn, &secret_path, &custom).unwrap();
        assert_eq!(saved.root_dir, "/home/user/projects");
        assert_eq!(saved.provider, "openrouter");
        assert_eq!(saved.model, "codestral-latest");
        assert_eq!(saved.editor_cmd, "cursor");
        assert!(saved.has_api_key);
        assert_eq!(saved.api_key_last4.as_deref(), Some("1234"));
        assert_eq!(saved.mistral_api_key, None);
        assert_eq!(
            read_api_key(&secret_path_for_provider(&secret_path, "openrouter"))
                .unwrap()
                .as_deref(),
            Some("test-secret-key-1234")
        );
        assert_eq!(read_api_key(&secret_path).unwrap(), None);
        assert_eq!(
            get_raw(&conn, "mistral_api_key").unwrap(),
            None,
            "la clave nunca debe guardarse en SQLite"
        );
        assert_eq!(get_config(&conn, &secret_path).unwrap(), saved);
    }

    #[test]
    fn migrate_api_key_moves_legacy_key_out_of_sqlite() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("cache.db");
        let secret_path = dir.path().join(".mistral_key");
        let conn = init_db(&db_path).unwrap();

        conn.execute(
            "INSERT INTO app_config (key, value) VALUES ('mistral_api_key', ?1)",
            params!["super-secret-key-9876"],
        )
        .unwrap();

        migrate_api_key(&conn, &secret_path).unwrap();

        assert_eq!(get_raw(&conn, "mistral_api_key").unwrap(), None);
        assert_eq!(
            read_api_key(&secret_path).unwrap().as_deref(),
            Some("super-secret-key-9876")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mode = std::fs::metadata(&secret_path).unwrap().mode();
            assert_eq!(mode & 0o777, 0o600, "permisos inesperados: {mode:o}");
        }

        let config = get_config(&conn, &secret_path).unwrap();
        assert!(config.has_api_key);
        assert_eq!(config.api_key_last4.as_deref(), Some("9876"));
        assert_eq!(config.mistral_api_key, None);
    }

    #[test]
    fn set_config_without_new_key_preserves_existing_key() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();
        let secret_path = dir.path().join(".mistral_key");

        let with_key = AppConfig {
            mistral_api_key: Some("keep-me-secret-7777".to_string()),
            ..AppConfig::default()
        };
        let saved = set_config(&conn, &secret_path, &with_key).unwrap();
        assert!(saved.has_api_key);
        assert_eq!(saved.mistral_api_key, None);

        for replacement in [None, Some(String::new()), Some("   ".to_string())] {
            let update = AppConfig {
                root_dir: "/otra/ruta".to_string(),
                mistral_api_key: replacement,
                ..AppConfig::default()
            };
            let saved = set_config(&conn, &secret_path, &update).unwrap();
            assert_eq!(saved.root_dir, "/otra/ruta");
            assert!(saved.has_api_key);
            assert_eq!(saved.api_key_last4.as_deref(), Some("7777"));
            assert_eq!(saved.mistral_api_key, None);
            assert_eq!(
                read_api_key(&secret_path).unwrap().as_deref(),
                Some("keep-me-secret-7777")
            );
        }
    }

    #[test]
    fn mask_api_key_handles_missing_empty_and_short_keys() {
        assert_eq!(mask_api_key(None), (false, None));
        assert_eq!(mask_api_key(Some("")), (false, None));
        assert_eq!(mask_api_key(Some("   ")), (false, None));
        assert_eq!(
            mask_api_key(Some("abcdef1234")),
            (true, Some("1234".to_string()))
        );
        assert_eq!(mask_api_key(Some("ab")), (true, Some("ab".to_string())));
    }

    #[test]
    fn cache_put_get_and_missing() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        assert!(get_diagram(&conn, "/no/existe").unwrap().is_none());

        let item = sample_diagram("/projects/demo", "abc123");
        put_diagram(&conn, &item).unwrap();
        let loaded = get_diagram(&conn, "/projects/demo").unwrap().unwrap();
        // Review metadata is derived on reads and is not part of the legacy
        // row equality contract.
        assert_eq!(loaded.project_path, item.project_path);
        assert_eq!(loaded.tree_hash, item.tree_hash);
        assert_eq!(loaded.graph_json, item.graph_json);
        assert_eq!(loaded.updated_at, item.updated_at);
        assert_eq!(loaded.generation, None);

        let updated = sample_diagram("/projects/demo", "def456");
        put_diagram(&conn, &updated).unwrap();
        let loaded = get_diagram(&conn, "/projects/demo").unwrap().unwrap();
        assert_eq!(loaded.tree_hash, updated.tree_hash);
        assert_eq!(loaded.updated_at, updated.updated_at);
    }

    #[test]
    fn instructions_get_empty_set_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        assert_eq!(get_instructions(&conn, "/projects/demo").unwrap(), "");

        set_instructions(&conn, "/projects/demo", "Ignora tests, enfócate en src/").unwrap();
        assert_eq!(
            get_instructions(&conn, "/projects/demo").unwrap(),
            "Ignora tests, enfócate en src/"
        );

        set_instructions(&conn, "/projects/demo", "").unwrap();
        assert_eq!(get_instructions(&conn, "/projects/demo").unwrap(), "");
    }

    fn sample_subsystem_wiki(project_path: &str, group_id: &str) -> SubsystemWiki {
        SubsystemWiki {
            project_path: project_path.to_string(),
            group_id: group_id.to_string(),
            tree_hash: "abc123".to_string(),
            model: "mistral-large-latest".to_string(),
            markdown: "# Wiki".to_string(),
            graph_json: "{}".to_string(),
            mermaid_code: "flowchart TD".to_string(),
            updated_at: 1_700_000_000,
            ..Default::default()
        }
    }

    #[test]
    fn subsystem_wiki_put_get_list_and_missing() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        // Missing: sin filas para ese proyecto/grupo.
        assert_eq!(
            get_subsystem_wiki(&conn, "/projects/demo", "api").unwrap(),
            None
        );
        assert_eq!(
            list_subsystem_wikis(&conn, "/projects/demo").unwrap(),
            Vec::<String>::new()
        );

        let api = sample_subsystem_wiki("/projects/demo", "api");
        put_subsystem_wiki(&conn, &api).unwrap();
        assert_eq!(
            get_subsystem_wiki(&conn, "/projects/demo", "api").unwrap(),
            Some(api.clone())
        );

        // Otro grupo del mismo proyecto y otro proyecto no se mezclan.
        let services = sample_subsystem_wiki("/projects/demo", "services");
        put_subsystem_wiki(&conn, &services).unwrap();
        let other_project = sample_subsystem_wiki("/projects/other", "api");
        put_subsystem_wiki(&conn, &other_project).unwrap();

        assert_eq!(
            list_subsystem_wikis(&conn, "/projects/demo").unwrap(),
            vec!["api".to_string(), "services".to_string()]
        );
        assert_eq!(
            list_subsystem_wikis(&conn, "/projects/other").unwrap(),
            vec!["api".to_string()]
        );
        assert_eq!(
            get_subsystem_wiki(&conn, "/projects/demo", "data").unwrap(),
            None
        );

        // Upsert: mismo (project_path, group_id) reemplaza sin duplicar.
        let mut updated = api.clone();
        updated.markdown = "# Wiki actualizada".to_string();
        updated.tree_hash = "def456".to_string();
        updated.updated_at = 1_700_000_100;
        put_subsystem_wiki(&conn, &updated).unwrap();
        assert_eq!(
            get_subsystem_wiki(&conn, "/projects/demo", "api").unwrap(),
            Some(updated)
        );
        assert_eq!(
            list_subsystem_wikis(&conn, "/projects/demo").unwrap(),
            vec!["api".to_string(), "services".to_string()]
        );
    }

    fn sample_sequence_flow(
        project_path: &str,
        flow_key: &str,
        updated_at: i64,
    ) -> SequenceFlowRecord {
        SequenceFlowRecord {
            project_path: project_path.to_string(),
            flow_key: flow_key.to_string(),
            query: "flujo de login".to_string(),
            tree_hash: "abc123".to_string(),
            model: "mistral-large-latest".to_string(),
            sequence_json: "{}".to_string(),
            mermaid_code: "sequenceDiagram".to_string(),
            updated_at,
            ..Default::default()
        }
    }

    #[test]
    fn sequence_flow_put_get_list_delete_and_project_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        // Missing: sin filas para ese proyecto/clave.
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "login").unwrap(),
            None
        );
        assert_eq!(
            list_sequence_flows(&conn, "/projects/demo").unwrap(),
            Vec::<SequenceFlowRecord>::new()
        );

        let login = sample_sequence_flow("/projects/demo", "login", 1_700_000_000);
        put_sequence_flow(&conn, &login).unwrap();
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "login").unwrap(),
            Some(login.clone())
        );

        // Otro flujo del mismo proyecto (más reciente) y otro proyecto no se mezclan.
        let logout = sample_sequence_flow("/projects/demo", "logout", 1_700_000_200);
        put_sequence_flow(&conn, &logout).unwrap();
        let other_project = sample_sequence_flow("/projects/other", "login", 1_700_000_300);
        put_sequence_flow(&conn, &other_project).unwrap();

        // List ordenado por updated_at DESC y aislado por proyecto.
        assert_eq!(
            list_sequence_flows(&conn, "/projects/demo").unwrap(),
            vec![logout.clone(), login.clone()]
        );
        assert_eq!(
            list_sequence_flows(&conn, "/projects/other").unwrap(),
            vec![other_project.clone()]
        );
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "logout").unwrap(),
            Some(logout)
        );

        // Upsert: mismo (project_path, flow_key) reemplaza sin duplicar.
        let mut updated = login.clone();
        updated.query = "flujo de login actualizado".to_string();
        updated.tree_hash = "def456".to_string();
        updated.updated_at = 1_700_000_100;
        put_sequence_flow(&conn, &updated).unwrap();
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "login").unwrap(),
            Some(updated)
        );
        assert_eq!(
            list_sequence_flows(&conn, "/projects/demo").unwrap().len(),
            2
        );

        // Delete: elimina solo la fila exacta, sin tocar otros proyectos.
        delete_sequence_flow(&conn, "/projects/demo", "login").unwrap();
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "login").unwrap(),
            None
        );
        assert_eq!(
            list_sequence_flows(&conn, "/projects/demo").unwrap().len(),
            1
        );
        assert_eq!(
            get_sequence_flow(&conn, "/projects/other", "login").unwrap(),
            Some(other_project)
        );

        // Delete de clave inexistente es no-op.
        delete_sequence_flow(&conn, "/projects/demo", "login").unwrap();
        assert_eq!(
            get_sequence_flow(&conn, "/projects/demo", "login").unwrap(),
            None
        );
    }

    #[test]
    fn chat_messages_append_list_clear_and_isolate_projects() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        let m1 = append_chat_message(&conn, "/p/a", "user", "hola", None, 100, 0)
            .unwrap()
            .unwrap();
        let m2 = append_chat_message(
            &conn,
            "/p/a",
            "assistant",
            "respuesta",
            Some("{\"rounds\":1}"),
            101,
            0,
        )
        .unwrap()
        .unwrap();
        let other = append_chat_message(&conn, "/p/b", "user", "otro", None, 102, 0)
            .unwrap()
            .unwrap();

        let list_a = list_chat_messages(&conn, "/p/a").unwrap();
        assert_eq!(list_a, vec![m1, m2]);

        assert_eq!(clear_chat_messages(&conn, "/p/a").unwrap(), 1);
        assert!(list_chat_messages(&conn, "/p/a").unwrap().is_empty());
        assert_eq!(list_chat_messages(&conn, "/p/b").unwrap(), vec![other]);
    }

    #[test]
    fn chat_failures_append_list_isolate_and_survive_clear() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        let failure = ChatFailureRecord {
            id: 0,
            project_path: "/p/a".to_string(),
            kind: "empty_after_recovery".to_string(),
            outcome: Some("empty_after_recovery".to_string()),
            model: "modelo-razonamiento".to_string(),
            provider: Some("mistral".to_string()),
            content_shape: Some("reasoning_only".to_string()),
            reasoning_present: true,
            finish_reason: Some("stop".to_string()),
            attempts_count: 2,
            files_read: vec!["src/auth.ts".to_string()],
            total_tokens: 144,
            created_at: 123,
        };
        let stored = append_chat_failure(&conn, &failure).unwrap();
        assert_eq!(stored.id, 1);
        assert_eq!(stored.content_shape.as_deref(), Some("reasoning_only"));
        assert!(stored.reasoning_present);
        assert_eq!(stored.files_read, vec!["src/auth.ts".to_string()]);

        let mut other = failure.clone();
        other.project_path = "/p/b".to_string();
        other.content_shape = Some("string_empty".to_string());
        other.reasoning_present = false;
        append_chat_failure(&conn, &other).unwrap();

        let list_a = list_chat_failures(&conn, "/p/a").unwrap();
        assert_eq!(list_a, vec![stored.clone()]);
        let list_b = list_chat_failures(&conn, "/p/b").unwrap();
        assert_eq!(list_b.len(), 1);
        assert_eq!(list_b[0].content_shape.as_deref(), Some("string_empty"));

        // El registro de diagnóstico sobrevive al borrado de la conversación.
        append_chat_message(&conn, "/p/a", "user", "hola", None, 100, 0)
            .unwrap()
            .unwrap();
        clear_chat_messages(&conn, "/p/a").unwrap();
        assert_eq!(list_chat_failures(&conn, "/p/a").unwrap(), vec![stored]);
    }

    #[test]
    fn chat_memory_set_get_and_clear_with_chat() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        let mem = ChatMemoryRecord {
            project_path: "/p/a".to_string(),
            summary: "- Entrada en src/main.ts".to_string(),
            summarized_until_id: 4,
            updated_at: 200,
            conversation_generation: 0,
        };
        assert!(set_chat_memory(&conn, &mem).unwrap());
        assert_eq!(get_chat_memory(&conn, "/p/a").unwrap(), Some(mem));

        clear_chat_messages(&conn, "/p/a").unwrap();
        assert_eq!(get_chat_memory(&conn, "/p/a").unwrap(), None);
    }

    #[test]
    fn chat_late_writes_after_clear_are_discarded() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        // Trabajo en curso de la generación 0: un turno y su compactación.
        append_chat_message(&conn, "/p/a", "user", "pregunta", None, 100, 0)
            .unwrap()
            .unwrap();
        append_chat_message(&conn, "/p/b", "user", "de otro proyecto", None, 100, 0)
            .unwrap()
            .unwrap();
        assert_eq!(chat_generation(&conn, "/p/a").unwrap(), 0);

        // El borrado invalida la generación 0 en la misma transacción.
        assert_eq!(clear_chat_messages(&conn, "/p/a").unwrap(), 1);
        assert_eq!(chat_generation(&conn, "/p/a").unwrap(), 1);
        assert_eq!(chat_generation(&conn, "/p/b").unwrap(), 0);

        // La compactación tardía no resucita memoria ni mensajes...
        let stale_mem = ChatMemoryRecord {
            project_path: "/p/a".to_string(),
            summary: "- resumen tardío".to_string(),
            summarized_until_id: 1,
            updated_at: 300,
            conversation_generation: 0,
        };
        assert!(!set_chat_memory(&conn, &stale_mem).unwrap());
        assert_eq!(
            append_chat_message(&conn, "/p/a", "assistant", "respuesta tardía", None, 301, 0)
                .unwrap(),
            None
        );
        assert!(list_chat_messages(&conn, "/p/a").unwrap().is_empty());
        assert_eq!(get_chat_memory(&conn, "/p/a").unwrap(), None);

        // ...pero la generación nueva sí puede escribir, y el otro proyecto
        // conserva su generación 0 intacta.
        let fresh = append_chat_message(&conn, "/p/a", "user", "nueva", None, 302, 1)
            .unwrap()
            .unwrap();
        assert_eq!(fresh.conversation_generation, 1);
        let fresh_mem = ChatMemoryRecord {
            conversation_generation: 1,
            ..stale_mem.clone()
        };
        assert!(set_chat_memory(&conn, &fresh_mem).unwrap());
        assert_eq!(
            get_chat_memory(&conn, "/p/a").unwrap(),
            Some(fresh_mem.clone())
        );
        assert_eq!(list_chat_messages(&conn, "/p/a").unwrap(), vec![fresh]);
        assert_eq!(list_chat_messages(&conn, "/p/b").unwrap().len(), 1);

        // Un segundo borrado invalida también la generación 1.
        assert_eq!(clear_chat_messages(&conn, "/p/a").unwrap(), 2);
        assert_eq!(
            append_chat_message(&conn, "/p/a", "user", "tardía", None, 400, 1).unwrap(),
            None
        );
        assert!(!set_chat_memory(&conn, &fresh_mem).unwrap());
        assert!(list_chat_messages(&conn, "/p/a").unwrap().is_empty());
        assert_eq!(get_chat_memory(&conn, "/p/a").unwrap(), None);
    }

    #[test]
    fn chat_legacy_database_rows_survive_generation_migration() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("cache.db");

        // Base con el esquema anterior a la migración (sin columna de
        // generación): el historial existente debe seguir cargando.
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    "CREATE TABLE project_chats (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        project_path TEXT NOT NULL,
                        role TEXT NOT NULL,
                        content TEXT NOT NULL,
                        trace_json TEXT,
                        created_at INTEGER NOT NULL
                    );
                    CREATE TABLE project_chat_memory (
                        project_path TEXT PRIMARY KEY,
                        summary TEXT NOT NULL,
                        summarized_until_id INTEGER NOT NULL,
                        updated_at INTEGER NOT NULL
                    );
                    INSERT INTO project_chats (project_path, role, content, trace_json, created_at)
                    VALUES ('/p/a', 'user', 'hola histórica', NULL, 100);
                    INSERT INTO project_chat_memory (project_path, summary, summarized_until_id, updated_at)
                    VALUES ('/p/a', '- resumen histórico', 1, 200);",
                )
                .unwrap();
        }

        let conn = init_db(&db_path).unwrap();
        assert_eq!(chat_generation(&conn, "/p/a").unwrap(), 0);
        let history = list_chat_messages(&conn, "/p/a").unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].content, "hola histórica");
        assert_eq!(history[0].conversation_generation, 0);
        let mem = get_chat_memory(&conn, "/p/a").unwrap().unwrap();
        assert_eq!(mem.summary, "- resumen histórico");
        assert_eq!(mem.conversation_generation, 0);

        // Reabrir no duplica ni pierde nada, y la generación 0 sigue escribiendo.
        drop(conn);
        let conn = init_db(&db_path).unwrap();
        assert_eq!(list_chat_messages(&conn, "/p/a").unwrap().len(), 1);
        assert!(
            append_chat_message(&conn, "/p/a", "assistant", "respuesta", None, 101, 0)
                .unwrap()
                .is_some()
        );
        assert_eq!(list_chat_messages(&conn, "/p/a").unwrap().len(), 2);
    }

    #[test]
    fn chat_state_snapshot_matches_current_generation_per_project() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();

        append_chat_message(&conn, "/p/a", "user", "hola", None, 100, 0)
            .unwrap()
            .unwrap();
        append_chat_message(&conn, "/p/b", "user", "otro proyecto", None, 100, 0)
            .unwrap()
            .unwrap();
        let mem = ChatMemoryRecord {
            project_path: "/p/a".to_string(),
            summary: "- resumen de A".to_string(),
            summarized_until_id: 1,
            updated_at: 200,
            conversation_generation: 0,
        };
        assert!(set_chat_memory(&conn, &mem).unwrap());

        let state_a = chat_state(&conn, "/p/a").unwrap();
        assert_eq!(state_a.generation, 0);
        assert_eq!(state_a.messages.len(), 1);
        assert_eq!(state_a.memory, Some(mem));

        assert_eq!(clear_chat_messages(&conn, "/p/a").unwrap(), 1);
        let cleared_a = chat_state(&conn, "/p/a").unwrap();
        assert_eq!(cleared_a.generation, 1);
        assert!(cleared_a.messages.is_empty());
        assert_eq!(cleared_a.memory, None);

        let state_b = chat_state(&conn, "/p/b").unwrap();
        assert_eq!(state_b.generation, 0);
        assert_eq!(state_b.messages.len(), 1);

        append_chat_message(&conn, "/p/a", "user", "nueva", None, 300, 1)
            .unwrap()
            .unwrap();
        let fresh_a = chat_state(&conn, "/p/a").unwrap();
        assert_eq!(fresh_a.generation, 1);
        assert_eq!(fresh_a.messages.len(), 1);
        assert_eq!(fresh_a.messages[0].content, "nueva");
    }

    #[test]
    fn failed_commit_rolls_back_and_connection_stays_usable() {
        let dir = tempfile::tempdir().unwrap();
        let conn = init_db(&dir.path().join("cache.db")).unwrap();
        // Una FK diferida hace fallar el COMMIT (no el INSERT), que es el
        // fallo que antes podía dejar la conexión única atrapada.
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE parent_lab (id INTEGER PRIMARY KEY);
             CREATE TABLE child_lab (
                 id INTEGER PRIMARY KEY,
                 parent_id INTEGER REFERENCES parent_lab(id) DEFERRABLE INITIALLY DEFERRED
             );",
        )
        .unwrap();

        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).unwrap();
        tx.execute("INSERT INTO child_lab (id, parent_id) VALUES (1, 999)", [])
            .unwrap();
        assert!(tx.commit().is_err());
        // Mismo refuerzo que clear_chat_messages/set_chat_memory.
        let _ = conn.execute_batch("ROLLBACK");

        assert!(conn.is_autocommit());
        let children: i64 = conn
            .query_row("SELECT COUNT(*) FROM child_lab", [], |row| row.get(0))
            .unwrap();
        assert_eq!(children, 0);

        // La conexión sigue sirviendo las rutas de producción.
        assert_eq!(clear_chat_messages(&conn, "/p/a").unwrap(), 1);
        assert!(
            append_chat_message(&conn, "/p/a", "user", "usable", None, 100, 1)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn managed_data_dir_matches_default_db_and_secret_parents() {
        let managed = managed_data_dir().unwrap();
        assert_eq!(managed.file_name().unwrap(), "diagram-projects");
        assert_eq!(default_db_path().unwrap().parent().unwrap(), managed);
        assert_eq!(default_secret_path().unwrap().parent().unwrap(), managed);
    }

    #[test]
    fn effective_dirs_for_synthetic_secret_resolve_parent() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("app-data/diagram-projects");
        std::fs::create_dir_all(&store).unwrap();
        let secret_path = store.join(".mistral_key");

        let dirs = effective_managed_data_dirs_for_secret(&secret_path);
        let expected = resolve_effective_path(&store);
        assert!(dirs.contains(&expected), "{dirs:?}");
        if let Ok(default_dir) = managed_data_dir() {
            assert!(
                dirs.contains(&resolve_effective_path(&default_dir)),
                "{dirs:?}"
            );
            // Deduplicación cuando el secreto vive en el directorio predeterminado.
            let default_dirs =
                effective_managed_data_dirs_for_secret(&default_dir.join(".mistral_key"));
            assert_eq!(default_dirs.len(), 1, "{default_dirs:?}");
        }
        assert!(path_is_in_managed_dirs(
            &expected.join(".openrouter_key"),
            &dirs
        ));
        assert!(path_is_in_managed_dirs(&expected, &dirs));
        assert!(!path_is_in_managed_dirs(
            &resolve_effective_path(&dir.path().join("otro")),
            &dirs
        ));
        // Un directorio gestionado aún inexistente también resuelve por prefijo.
        let missing = dir.path().join("no-existe/diagram-projects");
        let missing_secret = missing.join(".mistral_key");
        let missing_dirs = effective_managed_data_dirs_for_secret(&missing_secret);
        assert!(
            missing_dirs.contains(&resolve_effective_path(&missing)),
            "{missing_dirs:?}"
        );
        assert!(path_is_in_managed_dirs(
            &resolve_effective_path(&missing.join("cache.db")),
            &missing_dirs
        ));
    }
}
