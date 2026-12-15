use std::path::{Component, Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;

use crate::cache;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Graph {
    #[serde(default)]
    groups: Vec<Group>,
    #[serde(default)]
    nodes: Vec<Node>,
    #[serde(default)]
    edges: Vec<Edge>,
}
#[derive(Deserialize)]
struct Group {
    id: String,
    label: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Node {
    id: String,
    label: String,
    group_id: Option<String>,
    path: Option<String>,
    #[serde(default)]
    summary: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edge {
    from: String,
    to: String,
    #[serde(default)]
    label: String,
    evidence_path: Option<String>,
}
#[derive(Deserialize)]
struct Sequence {
    title: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    participants: Vec<Participant>,
    #[serde(default)]
    steps: Vec<Step>,
}
#[derive(Deserialize)]
struct Participant {
    id: String,
    label: String,
    path: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    from: String,
    to: String,
    message: String,
    evidence_path: Option<String>,
}

pub fn open_readonly(db_path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| {
        format!(
            "no se pudo abrir {} en modo de solo lectura: {e}",
            db_path.display()
        )
    })
}

pub fn resolve_db_path() -> Result<PathBuf, String> {
    match std::env::var_os("ARCHVIEW_DB_PATH") {
        Some(path) if !path.to_string_lossy().trim().is_empty() => Ok(PathBuf::from(path)),
        _ => cache::default_db_path(),
    }
}

// Canonicalize the longest existing prefix so paths beneath symlinks also resolve.
fn normalize(path: &Path) -> Result<PathBuf, String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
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
    let mut suffix = Vec::new();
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
    Ok(result)
}

fn project(conn: &Connection, path: &str) -> Result<String, String> {
    let requested = normalize(Path::new(path))?;
    let mut stmt = conn
        .prepare("SELECT project_path FROM diagrams_cache")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut best: Option<(usize, String)> = None;
    for row in rows {
        let stored = row.map_err(|e| e.to_string())?;
        let candidate = normalize(Path::new(&stored))?;
        if requested.starts_with(&candidate) {
            let length = candidate.components().count();
            if best.as_ref().is_none_or(|(n, _)| length > *n) {
                best = Some((length, stored));
            }
        }
    }
    best.map(|(_, p)| p)
        .ok_or_else(|| format!("no hay un proyecto cacheado para {}", requested.display()))
}

fn diagram(conn: &Connection, path: &str) -> Result<crate::models::CachedDiagram, String> {
    let project = project(conn, path)?;
    cache::get_diagram(conn, &project)?.ok_or_else(|| format!("no hay diagrama para {project}"))
}

/// Returns a warning when the cached project cannot be verified or has changed.
pub fn cache_freshness_warning(conn: &Connection, path: &str) -> Option<String> {
    let cached = diagram(conn, path).ok()?;
    let project_effective = cache::resolve_effective_path(Path::new(&cached.project_path));
    let mut managed_dirs = cache::effective_managed_data_dirs();
    if let Some(db_path) = conn.path().filter(|p| !p.is_empty()) {
        if let Some(db_parent) = Path::new(db_path).parent().filter(|p| !p.as_os_str().is_empty()) {
            let resolved = cache::resolve_effective_path(db_parent);
            // Only treat a custom DB parent as a managed store when it is not a strict
            // ancestor of the project itself (e.g. a shared temp/home directory).
            let is_strict_ancestor =
                project_effective.starts_with(&resolved) && project_effective != resolved;
            if !is_strict_ancestor && !managed_dirs.iter().any(|existing| existing == &resolved) {
                managed_dirs.push(resolved);
            }
        }
    }
    match crate::scanner::compute_tree_hash_and_scan_with_exclusions(
        Path::new(&cached.project_path),
        &managed_dirs,
    ) {
        Ok(scan) if scan.tree_hash != cached.tree_hash => {
            Some("⚠️ Caché desactualizada: el código cambió desde la última generación.".into())
        }
        Ok(_) => None,
        Err(err) => Some(format!(
            "⚠️ No se pudo comprobar si la caché está actualizada: {err}"
        )),
    }
}
fn parse_graph(json: &str) -> Result<Graph, String> {
    serde_json::from_str(json).map_err(|e| format!("grafo JSON inválido: {e}"))
}
fn node_name<'a>(graph: &'a Graph, id: &'a str) -> &'a str {
    graph
        .nodes
        .iter()
        .find(|n| n.id == id)
        .map(|n| n.label.as_str())
        .unwrap_or(id)
}
fn evidence(path: &Option<String>) -> String {
    path.as_ref()
        .filter(|p| !p.is_empty())
        .map(|p| format!(" [`{p}`]"))
        .unwrap_or_default()
}
fn graph_details(graph: &Graph) -> String {
    let mut lines = vec!["## Grupos".to_string()];
    for g in &graph.groups {
        lines.push(format!("- {} (`{}`)", g.label, g.id));
    }
    lines.push("\n## Componentes".into());
    for n in &graph.nodes {
        let group = n.group_id.as_deref().unwrap_or("sin grupo");
        let path = n
            .path
            .as_ref()
            .map(|p| format!(" — `{p}`"))
            .unwrap_or_default();
        lines.push(format!(
            "- {} (`{}`; {}){}: {}",
            n.label, n.id, group, path, n.summary
        ));
    }
    lines.push("\n## Conexiones".into());
    for e in &graph.edges {
        lines.push(format!(
            "- {} → {}: {}{}",
            node_name(graph, &e.from),
            node_name(graph, &e.to),
            e.label,
            evidence(&e.evidence_path)
        ));
    }
    lines.join("\n")
}

pub fn list_projects(conn: &Connection) -> Result<String, String> {
    let mut stmt = conn.prepare("SELECT d.project_path, d.model, d.updated_at, (SELECT COUNT(*) FROM subsystem_wikis w WHERE w.project_path = d.project_path), (SELECT COUNT(*) FROM sequence_flows f WHERE f.project_path = d.project_path) FROM diagrams_cache d ORDER BY d.project_path").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut lines = vec!["# Proyectos".to_string()];
    for row in rows {
        let (path, model, updated, wikis, flows) = row.map_err(|e| e.to_string())?;
        lines.push(format!(
            "- `{path}` — modelo: {model}; updated_at: {updated}; wikis: {wikis}; flujos: {flows}"
        ));
    }
    Ok(lines.join("\n"))
}

pub fn get_architecture_map(
    conn: &Connection,
    project_path: &str,
    format: &str,
) -> Result<String, String> {
    let d = diagram(conn, project_path)?;
    match format {
        "mermaid" => Ok(d.mermaid_code),
        "json" => Ok(d.graph_json),
        "" | "markdown" => Ok(format!(
            "# Arquitectura: `{}`\n\n{}\n\n{}",
            d.project_path,
            d.explanation,
            graph_details(&parse_graph(&d.graph_json)?)
        )),
        _ => Err(format!("formato de mapa desconocido: {format}")),
    }
}

pub fn get_component_context(
    conn: &Connection,
    project_path: &str,
    query: &str,
) -> Result<String, String> {
    if query.trim().is_empty() {
        return Err("la búsqueda de componente no puede estar vacía".into());
    }
    let d = diagram(conn, project_path)?;
    let graph = parse_graph(&d.graph_json)?;
    let needle = query.to_lowercase();
    let matches: Vec<_> = graph
        .nodes
        .iter()
        .filter(|n| {
            n.id.to_lowercase().contains(&needle)
                || n.label.to_lowercase().contains(&needle)
                || n.path
                    .as_ref()
                    .is_some_and(|p| p.to_lowercase().contains(&needle))
        })
        .collect();
    if matches.is_empty() {
        return Err(format!("no se encontró el componente: {query}"));
    }
    let mut lines = Vec::new();
    for n in matches {
        lines.push(format!("# Componente: {} (`{}`)", n.label, n.id));
        if let Some(path) = &n.path {
            lines.push(format!("- Ruta: `{path}`"));
        }
        if let Some(id) = &n.group_id {
            let label = graph
                .groups
                .iter()
                .find(|g| &g.id == id)
                .map(|g| g.label.as_str())
                .unwrap_or(id);
            lines.push(format!("- Subsistema: {label} (`{id}`)"));
        }
        lines.push(format!("\n{}", n.summary));
        lines.push("\n## Entrantes".into());
        for e in graph.edges.iter().filter(|e| e.to == n.id) {
            lines.push(format!(
                "- {} → {}: {}{}",
                node_name(&graph, &e.from),
                n.label,
                e.label,
                evidence(&e.evidence_path)
            ));
        }
        lines.push("\n## Salientes".into());
        for e in graph.edges.iter().filter(|e| e.from == n.id) {
            lines.push(format!(
                "- {} → {}: {}{}",
                n.label,
                node_name(&graph, &e.to),
                e.label,
                evidence(&e.evidence_path)
            ));
        }
        lines.push(String::new());
    }
    Ok(lines.join("\n").trim_end().to_string())
}

pub fn get_subsystem_wiki(
    conn: &Connection,
    project_path: &str,
    group_id: Option<&str>,
) -> Result<String, String> {
    let path = project(conn, project_path)?;
    match group_id {
        None => {
            let mut lines = vec!["# Subsistemas con wiki".to_string()];
            for id in cache::list_subsystem_wikis(conn, &path)? {
                lines.push(format!("- `{id}`"));
            }
            Ok(lines.join("\n"))
        }
        Some(id) => {
            let wiki = cache::get_subsystem_wiki(conn, &path, id)?
                .ok_or_else(|| format!("no existe la wiki del subsistema: {id}"))?;
            Ok(format!(
                "# Subsistema: {id}\n\n{}\n\n{}",
                wiki.markdown,
                graph_details(&parse_graph(&wiki.graph_json)?)
            ))
        }
    }
}

pub fn get_sequence_flows(
    conn: &Connection,
    project_path: &str,
    flow_key: Option<&str>,
    format: &str,
) -> Result<String, String> {
    if !matches!(format, "" | "markdown" | "mermaid") {
        return Err(format!("formato de flujo desconocido: {format}"));
    }
    let path = project(conn, project_path)?;
    match flow_key {
        None => {
            let mut lines = vec!["# Flujos".to_string()];
            for f in cache::list_sequence_flows(conn, &path)? {
                lines.push(format!(
                    "- `{}` — {}; updated_at: {}",
                    f.flow_key, f.query, f.updated_at
                ));
            }
            Ok(lines.join("\n"))
        }
        Some(key) => {
            let f = cache::get_sequence_flow(conn, &path, key)?
                .ok_or_else(|| format!("no existe el flujo: {key}"))?;
            if format == "mermaid" {
                return Ok(f.mermaid_code);
            }
            let s: Sequence = serde_json::from_str(&f.sequence_json)
                .map_err(|e| format!("secuencia JSON inválida: {e}"))?;
            let mut lines = vec![format!(
                "# Flujo: {}\n\nConsulta: {}\n\n{}\n\n## Participantes",
                s.title, f.query, s.summary
            )];
            for p in &s.participants {
                lines.push(format!("- {} (`{}`){}", p.label, p.id, evidence(&p.path)));
            }
            lines.push("\n## Pasos".into());
            for (i, step) in s.steps.iter().enumerate() {
                let label = |id: &str| {
                    s.participants
                        .iter()
                        .find(|p| p.id == id)
                        .map(|p| p.label.clone())
                        .unwrap_or_else(|| id.to_string())
                };
                lines.push(format!(
                    "{}. {} → {}: {}{}",
                    i + 1,
                    label(&step.from),
                    label(&step.to),
                    step.message,
                    evidence(&step.evidence_path)
                ));
            }
            Ok(lines.join("\n"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CachedDiagram, SequenceFlowRecord, SubsystemWiki};

    #[test]
    fn queries_real_cache_and_readonly_connection() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cache.db");
        let project_dir = dir.path().join("project");
        std::fs::create_dir_all(project_dir.join("src")).unwrap();
        let path = project_dir.to_str().unwrap();
        let conn = cache::init_db(&db).unwrap();
        let graph = r#"{"explanation":"overview","groups":[{"id":"core","label":"Core"}],"nodes":[{"id":"a","label":"API","groupId":"core","path":"src/api.rs","summary":"handles requests"},{"id":"b","label":"DB","groupId":"core","path":null,"summary":"stores"}],"edges":[{"from":"a","to":"b","label":"reads","evidencePath":"src/api.rs"}]}"#;
        cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: path.into(),
                tree_hash: crate::scanner::compute_tree_hash_and_scan(&project_dir)
                    .unwrap()
                    .tree_hash,
                model: "test-model".into(),
                explanation: "overview".into(),
                graph_json: graph.into(),
                mermaid_code: "graph TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 42,
            },
        )
        .unwrap();
        cache::put_subsystem_wiki(
            &conn,
            &SubsystemWiki {
                project_path: path.into(),
                group_id: "core".into(),
                tree_hash: "h".into(),
                model: "m".into(),
                markdown: "wiki body".into(),
                graph_json: graph.into(),
                mermaid_code: "graph TD".into(),
                updated_at: 43,
            },
        )
        .unwrap();
        cache::put_sequence_flow(&conn, &SequenceFlowRecord { project_path: path.into(), flow_key: "login".into(), query: "sign in".into(), tree_hash: "h".into(), model: "m".into(), sequence_json: r#"{"title":"Login","summary":"auth","participants":[{"id":"a","label":"API","path":"src/api.rs"},{"id":"b","label":"DB","path":null}],"steps":[{"from":"a","to":"b","message":"read","evidencePath":"src/api.rs"}]}"#.into(), mermaid_code: "sequenceDiagram".into(), updated_at: 44 }).unwrap();
        drop(conn);
        let conn = open_readonly(&db).unwrap();
        assert!(conn.execute("DELETE FROM diagrams_cache", []).is_err());
        let sub = project_dir.join("src");
        let sub = sub.to_str().unwrap();
        let projects = list_projects(&conn).unwrap();
        assert!(
            projects.contains("test-model")
                && projects.contains("wikis: 1")
                && projects.contains("flujos: 1")
        );
        assert!(get_architecture_map(&conn, sub, "markdown")
            .unwrap()
            .contains("src/api.rs"));
        assert_eq!(
            get_architecture_map(&conn, sub, "mermaid").unwrap(),
            "graph TD"
        );
        assert_eq!(get_architecture_map(&conn, sub, "json").unwrap(), graph);
        let context = get_component_context(&conn, sub, "API.RS").unwrap();
        assert!(
            context.contains("Core") && context.contains("reads") && context.contains("src/api.rs")
        );
        assert!(get_subsystem_wiki(&conn, sub, None)
            .unwrap()
            .contains("core"));
        assert!(get_subsystem_wiki(&conn, sub, Some("core"))
            .unwrap()
            .contains("wiki body"));
        assert!(get_sequence_flows(&conn, sub, None, "markdown")
            .unwrap()
            .contains("sign in"));
        assert!(get_sequence_flows(&conn, sub, Some("login"), "markdown")
            .unwrap()
            .contains("API → DB: read"));
        assert_eq!(
            get_sequence_flows(&conn, sub, Some("login"), "mermaid").unwrap(),
            "sequenceDiagram"
        );
        assert!(get_component_context(&conn, sub, "missing").is_err());

        assert!(cache_freshness_warning(&conn, sub).is_none());
        std::fs::write(project_dir.join("src/new.rs"), "fn new() {}\n").unwrap();
        assert!(cache_freshness_warning(&conn, sub)
            .unwrap()
            .contains("Caché desactualizada"));
        std::fs::remove_dir_all(&project_dir).unwrap();
        assert!(cache_freshness_warning(&conn, path)
            .unwrap()
            .contains("No se pudo comprobar"));
        assert!(get_architecture_map(&conn, path, "markdown").is_ok());
    }

    #[test]
    fn cache_freshness_excludes_managed_db_dir_inside_project_root() {
        let temp = tempfile::tempdir().unwrap();
        let project_dir = temp.path().join("demo");
        let store_dir = project_dir.join("app-data/diagram-projects");
        std::fs::create_dir_all(project_dir.join("src")).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        std::fs::write(project_dir.join("src/api.rs"), "pub fn run() {}\n").unwrap();

        let db = store_dir.join("cache.db");
        let managed = cache::effective_managed_data_dirs_for_path(&db);
        let scan = crate::scanner::compute_tree_hash_and_scan_with_exclusions(
            &project_dir,
            &managed,
        )
        .unwrap();
        let conn = cache::init_db(&db).unwrap();
        let path = project_dir.to_str().unwrap();
        cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: path.into(),
                tree_hash: scan.tree_hash,
                model: "test-model".into(),
                graph_json: r#"{"nodes":[],"edges":[],"groups":[]}"#.into(),
                mermaid_code: "graph TD".into(),
                explanation: "ok".into(),
                source_paths_json: "[]".into(),
                updated_at: 42,
            },
        )
        .unwrap();
        // Adding a file inside the managed DB directory must not invalidate CLI freshness.
        std::fs::write(store_dir.join("notes.txt"), "SYNTHETIC-STORE-DATA\n").unwrap();
        drop(conn);

        let ro = open_readonly(&db).unwrap();
        assert!(cache_freshness_warning(&ro, path).is_none());
    }
}
