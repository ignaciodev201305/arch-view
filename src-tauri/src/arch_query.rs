use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::cache;

/// Re-exportación del contrato público de `locate` para MCP y la CLI:
/// `arch_query::locate(conn, project_path, query, format, limit)`.
pub use crate::locate::locate;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Graph {
    #[serde(default)]
    pub(crate) groups: Vec<Group>,
    #[serde(default)]
    pub(crate) nodes: Vec<Node>,
    #[serde(default)]
    pub(crate) edges: Vec<Edge>,
}
#[derive(Deserialize)]
pub(crate) struct Group {
    pub(crate) id: String,
    pub(crate) label: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Node {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) group_id: Option<String>,
    pub(crate) path: Option<String>,
    #[serde(default)]
    pub(crate) summary: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Edge {
    pub(crate) from: String,
    pub(crate) to: String,
    #[serde(default)]
    pub(crate) label: String,
    pub(crate) evidence_path: Option<String>,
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
pub(crate) fn normalize(path: &Path) -> Result<PathBuf, String> {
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

pub(crate) fn project(conn: &Connection, path: &str) -> Result<String, String> {
    let requested = normalize(Path::new(path))?;
    let mut stmt = conn
        .prepare("SELECT project_path FROM diagrams_cache ORDER BY project_path ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut best: Option<(usize, bool, String)> = None;
    for row in rows {
        let stored = row.map_err(|e| e.to_string())?;
        let candidate = normalize(Path::new(&stored))?;
        if requested.starts_with(&candidate) {
            let length = candidate.components().count();
            let exact_raw = stored == path;
            let replace = match &best {
                None => true,
                Some((best_len, best_exact, best_stored)) => {
                    length > *best_len
                        || (length == *best_len && exact_raw && !*best_exact)
                        || (length == *best_len && exact_raw == *best_exact && stored < *best_stored)
                }
            };
            if replace {
                best = Some((length, exact_raw, stored));
            }
        }
    }
    best.map(|(_, _, p)| p)
        .ok_or_else(|| format!("no hay un proyecto cacheado para {}", requested.display()))
}

fn diagram(conn: &Connection, path: &str) -> Result<crate::models::CachedDiagram, String> {
    let project = project(conn, path)?;
    cache::get_diagram(conn, &project)?.ok_or_else(|| format!("no hay diagrama para {project}"))
}

/// Frescura estructurada de la caché de un proyecto, calculada una sola vez
/// reutilizando la maquinaria de `cache_maintenance::status` (escaneo,
/// snapshot y resumen de cambios). `status` es `fresh`, `stale` o `unknown`;
/// cualquier fallo de comprobación degrada a `unknown` conservando el texto
/// de `warning` por compatibilidad.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFreshness {
    /// `fresh`, `stale` o `unknown`.
    pub status: String,
    /// La caché existe pero no tiene snapshot: exige una revisión inicial.
    pub baseline_required: bool,
    /// Suma de `added + modified + deleted + renamed` del resumen de cambios.
    pub changed_files: usize,
    /// Aviso legible opcional; se mantiene por compatibilidad.
    pub warning: Option<String>,
}

/// Comprueba la vigencia de la caché de un proyecto y devuelve un estado
/// estructurado en lugar de un texto opcional. Nunca escribe: el escaneo y
/// el diff corren sobre las tablas y el código actuales.
pub fn cache_freshness(conn: &Connection, path: &str) -> CacheFreshness {
    match crate::cache_maintenance::status(conn, path) {
        Ok(report) => {
            let warning = if report.status == "stale" {
                if report.baseline_required {
                    Some("⚠️ Caché desactualizada y sin snapshot: usa $arch-view-cache para hacer una revisión inicial y establecer la línea base.".into())
                } else {
                    Some("⚠️ Caché desactualizada: el código cambió desde la última generación; usa $arch-view-cache para revisarla incrementalmente.".into())
                }
            } else {
                // En fresca (o sin diagrama) no hay aviso: el requisito de
                // línea base de una caché legacy fresca lo reportan los
                // comandos explícitos de mantenimiento y `baseline_required`.
                None
            };
            CacheFreshness {
                status: report.status,
                baseline_required: report.baseline_required,
                changed_files: report.change_summary.added
                    + report.change_summary.modified
                    + report.change_summary.deleted
                    + report.change_summary.renamed,
                warning,
            }
        }
        Err(err) => CacheFreshness {
            status: "unknown".into(),
            baseline_required: false,
            changed_files: 0,
            warning: Some(format!(
                "⚠️ No se pudo comprobar si la caché está actualizada: {err}"
            )),
        },
    }
}

/// Returns a warning when the cached project cannot be verified or has changed.
pub fn cache_freshness_warning(conn: &Connection, path: &str) -> Option<String> {
    cache_freshness(conn, path).warning
}
pub(crate) fn parse_graph(json: &str) -> Result<Graph, String> {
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
fn sanitize_md_inline(value: &str) -> String {
    value.replace(['\r', '\n'], " ").replace('`', "'")
}

fn evidence(path: &Option<String>) -> String {
    path.as_ref()
        .filter(|p| !p.is_empty())
        .map(|p| format!(" [`{}`]", sanitize_md_inline(p)))
        .unwrap_or_default()
}
fn graph_details(graph: &Graph) -> String {
    let mut lines = vec!["## Grupos".to_string()];
    for g in &graph.groups {
        lines.push(format!(
            "- {} (`{}`)",
            sanitize_md_inline(&g.label),
            sanitize_md_inline(&g.id)
        ));
    }
    lines.push("\n## Componentes".into());
    for n in &graph.nodes {
        let group = sanitize_md_inline(n.group_id.as_deref().unwrap_or("sin grupo"));
        let path = n
            .path
            .as_ref()
            .map(|p| format!(" — `{}`", sanitize_md_inline(p)))
            .unwrap_or_default();
        lines.push(format!(
            "- {} (`{}`; {}){}: {}",
            sanitize_md_inline(&n.label),
            sanitize_md_inline(&n.id),
            group,
            path,
            sanitize_md_inline(&n.summary)
        ));
    }
    lines.push("\n## Conexiones".into());
    for e in &graph.edges {
        lines.push(format!(
            "- {} → {}: {}{}",
            sanitize_md_inline(node_name(graph, &e.from)),
            sanitize_md_inline(node_name(graph, &e.to)),
            sanitize_md_inline(&e.label),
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
            sanitize_md_inline(&d.project_path),
            sanitize_md_inline(&d.explanation),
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

const OBSOLETE_ARTIFACT: &str =
    "⚠️ Artefacto desactualizado. Revisa sus evidencias antes de usarlo.";

fn artifact_is_stale(
    scan: Option<&crate::models::ProjectScan>,
    invalidated: bool,
    tree_hash: &str,
    content_hash: Option<&str>,
) -> bool {
    invalidated
        || scan.is_none_or(|scan| match content_hash {
            Some(hash) => scan.content_hash != hash,
            None => scan.tree_hash != tree_hash,
        })
}

fn artifact_list_suffix(stale: bool) -> &'static str {
    if stale {
        " — ⚠️ desactualizado"
    } else {
        ""
    }
}

pub fn get_subsystem_wiki(
    conn: &Connection,
    project_path: &str,
    group_id: Option<&str>,
) -> Result<String, String> {
    let path = project(conn, project_path)?;
    let scan = crate::cache_maintenance::scan_project(conn, &path).ok();
    match group_id {
        None => {
            let mut lines = vec!["# Subsistemas con wiki".to_string()];
            for id in cache::list_subsystem_wikis(conn, &path)? {
                if let Some(wiki) = cache::get_subsystem_wiki(conn, &path, &id)? {
                    let stale = artifact_is_stale(
                        scan.as_ref(),
                        wiki.invalidated,
                        &wiki.tree_hash,
                        wiki.content_hash.as_deref(),
                    );
                    lines.push(format!("- `{id}`{}", artifact_list_suffix(stale)));
                }
            }
            Ok(lines.join("\n"))
        }
        Some(id) => {
            let wiki = cache::get_subsystem_wiki(conn, &path, id)?
                .ok_or_else(|| format!("no existe la wiki del subsistema: {id}"))?;
            let stale = artifact_is_stale(
                scan.as_ref(),
                wiki.invalidated,
                &wiki.tree_hash,
                wiki.content_hash.as_deref(),
            );
            let warning = if stale {
                format!("> {OBSOLETE_ARTIFACT}\n\n")
            } else {
                String::new()
            };
            Ok(format!(
                "# Subsistema: {id}\n\n{warning}{}\n\n{}",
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
    let scan = crate::cache_maintenance::scan_project(conn, &path).ok();
    match flow_key {
        None => {
            let mut lines = vec!["# Flujos".to_string()];
            for f in cache::list_sequence_flows(conn, &path)? {
                let stale = artifact_is_stale(
                    scan.as_ref(),
                    f.invalidated,
                    &f.tree_hash,
                    f.content_hash.as_deref(),
                );
                lines.push(format!(
                    "- `{}` — {}; updated_at: {}{}",
                    f.flow_key,
                    f.query,
                    f.updated_at,
                    artifact_list_suffix(stale)
                ));
            }
            Ok(lines.join("\n"))
        }
        Some(key) => {
            let f = cache::get_sequence_flow(conn, &path, key)?
                .ok_or_else(|| format!("no existe el flujo: {key}"))?;
            let stale = artifact_is_stale(
                scan.as_ref(),
                f.invalidated,
                &f.tree_hash,
                f.content_hash.as_deref(),
            );
            if format == "mermaid" {
                return Ok(if stale {
                    format!("{}\n%% {OBSOLETE_ARTIFACT}", f.mermaid_code.trim_end())
                } else {
                    f.mermaid_code
                });
            }
            let warning = if stale {
                format!("> {OBSOLETE_ARTIFACT}\n\n")
            } else {
                String::new()
            };
            let s: Sequence = serde_json::from_str(&f.sequence_json)
                .map_err(|e| format!("secuencia JSON inválida: {e}"))?;
            let mut lines = vec![format!(
                "# Flujo: {}\n\n{warning}Consulta: {}\n\n{}\n\n## Participantes",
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

/// Umbral por defecto de grado total (`fan_in + fan_out`, vecinos distintos)
/// a partir del cual un nodo se marca como god module.
pub const DEFAULT_GOD_MODULE_THRESHOLD: usize = 10;

#[derive(Serialize)]
struct NodeRef {
    id: String,
    label: String,
}

#[derive(Clone, Serialize)]
struct NodeDegree {
    id: String,
    label: String,
    path: Option<String>,
    group_id: Option<String>,
    fan_in: usize,
    fan_out: usize,
    degree: usize,
}

#[derive(Serialize)]
struct EdgeRef {
    from: String,
    to: String,
}

#[derive(Serialize)]
struct CycleComponent {
    node_ids: Vec<String>,
    nodes: Vec<NodeRef>,
    self_loop: bool,
    internal_edges: Vec<EdgeRef>,
}

#[derive(Serialize)]
struct HealthSummary {
    total_nodes: usize,
    total_edges: usize,
    cycles: usize,
    god_modules: usize,
    orphans: usize,
    god_threshold: usize,
}

#[derive(Serialize)]
struct ArchHealth {
    project_path: String,
    god_threshold: usize,
    cache_freshness_warning: Option<String>,
    summary: HealthSummary,
    cycles: Vec<CycleComponent>,
    god_modules: Vec<NodeDegree>,
    orphans: Vec<NodeDegree>,
}

/// Componentes fuertemente conexos (Tarjan iterativo) de un grafo dirigido
/// de adyacencia. Los vecinos se recorren en orden, así que el resultado es
/// determinista para una misma adyacencia ordenada.
fn tarjan_scc(adjacency: &[Vec<usize>]) -> Vec<Vec<usize>> {
    struct Frame {
        v: usize,
        next: usize,
    }
    let n = adjacency.len();
    let mut indices: Vec<Option<usize>> = vec![None; n];
    let mut lowlink = vec![0usize; n];
    let mut on_stack = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut components: Vec<Vec<usize>> = Vec::new();
    let mut counter = 0usize;
    for start in 0..n {
        if indices[start].is_some() {
            continue;
        }
        indices[start] = Some(counter);
        lowlink[start] = counter;
        counter += 1;
        stack.push(start);
        on_stack[start] = true;
        let mut frames = vec![Frame { v: start, next: 0 }];
        while !frames.is_empty() {
            let top = frames.len() - 1;
            let v = frames[top].v;
            if frames[top].next < adjacency[v].len() {
                let w = adjacency[v][frames[top].next];
                frames[top].next += 1;
                match indices[w] {
                    None => {
                        indices[w] = Some(counter);
                        lowlink[w] = counter;
                        counter += 1;
                        stack.push(w);
                        on_stack[w] = true;
                        frames.push(Frame { v: w, next: 0 });
                    }
                    Some(index_w) if on_stack[w] => {
                        if index_w < lowlink[v] {
                            lowlink[v] = index_w;
                        }
                    }
                    Some(_) => {}
                }
            } else {
                frames.pop();
                if lowlink[v] == indices[v].unwrap_or(usize::MAX) {
                    let mut component = Vec::new();
                    loop {
                        let w = stack.pop().expect("la pila de Tarjan no puede vaciarse");
                        on_stack[w] = false;
                        component.push(w);
                        if w == v {
                            break;
                        }
                    }
                    components.push(component);
                }
                if let Some(parent) = frames.last() {
                    let p = parent.v;
                    if lowlink[v] < lowlink[p] {
                        lowlink[p] = lowlink[v];
                    }
                }
            }
        }
    }
    components
}

/// Analiza el grafo y devuelve (ciclos, god modules, huérfanos) de forma
/// determinista. `fan_in`/`fan_out` cuentan vecinos distintos en aristas con
/// ambos extremos conocidos; el total de aristas del resumen es el bruto del
/// grafo cacheado.
fn analyze_health(
    graph: &Graph,
    god_threshold: usize,
) -> (Vec<CycleComponent>, Vec<NodeDegree>, Vec<NodeDegree>) {
    // Nodos únicos por id, ordenados por id: el índice de un nodo ordena como
    // su id, lo que hace deterministas adyacencia, SCC y listados.
    let mut seen: HashSet<&str> = HashSet::new();
    let mut nodes: Vec<&Node> = Vec::new();
    for node in &graph.nodes {
        if seen.insert(node.id.as_str()) {
            nodes.push(node);
        }
    }
    nodes.sort_by(|a, b| a.id.cmp(&b.id));
    let index_of: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, node)| (node.id.as_str(), i))
        .collect();

    let mut distinct_edges: BTreeSet<(usize, usize)> = BTreeSet::new();
    for edge in &graph.edges {
        if let (Some(&from), Some(&to)) = (
            index_of.get(edge.from.as_str()),
            index_of.get(edge.to.as_str()),
        ) {
            distinct_edges.insert((from, to));
        }
    }
    let mut adjacency_sets: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); nodes.len()];
    let mut fan_in = vec![0usize; nodes.len()];
    for &(from, to) in &distinct_edges {
        adjacency_sets[from].insert(to);
        fan_in[to] += 1;
    }
    let adjacency: Vec<Vec<usize>> = adjacency_sets
        .iter()
        .map(|set| set.iter().copied().collect())
        .collect();
    let degrees: Vec<NodeDegree> = nodes
        .iter()
        .enumerate()
        .map(|(i, node)| {
            let fan_out = adjacency[i].len();
            NodeDegree {
                id: node.id.clone(),
                label: node.label.clone(),
                path: node.path.clone(),
                group_id: node.group_id.clone(),
                fan_in: fan_in[i],
                fan_out,
                degree: fan_in[i] + fan_out,
            }
        })
        .collect();

    let self_loop_nodes: HashSet<usize> = distinct_edges
        .iter()
        .filter(|(from, to)| from == to)
        .map(|(from, _)| *from)
        .collect();
    let mut cycles: Vec<CycleComponent> = Vec::new();
    for component in tarjan_scc(&adjacency) {
        let is_self_loop = component.len() == 1 && self_loop_nodes.contains(&component[0]);
        if component.len() <= 1 && !is_self_loop {
            continue;
        }
        let mut sorted = component;
        sorted.sort_unstable();
        let member: HashSet<usize> = sorted.iter().copied().collect();
        let internal_edges = distinct_edges
            .iter()
            .filter(|(from, to)| member.contains(from) && member.contains(to))
            .map(|&(from, to)| EdgeRef {
                from: nodes[from].id.clone(),
                to: nodes[to].id.clone(),
            })
            .collect();
        cycles.push(CycleComponent {
            node_ids: sorted.iter().map(|&i| nodes[i].id.clone()).collect(),
            nodes: sorted
                .iter()
                .map(|&i| NodeRef {
                    id: nodes[i].id.clone(),
                    label: nodes[i].label.clone(),
                })
                .collect(),
            self_loop: is_self_loop,
            internal_edges,
        });
    }
    // Los SCC son disjuntos: ordenar por ids es un orden total determinista.
    cycles.sort_by(|a, b| a.node_ids.cmp(&b.node_ids));

    let mut god_modules: Vec<NodeDegree> = degrees
        .iter()
        .filter(|d| d.degree >= god_threshold)
        .cloned()
        .collect();
    god_modules.sort_by(|a, b| {
        b.degree
            .cmp(&a.degree)
            .then_with(|| b.fan_out.cmp(&a.fan_out))
            .then_with(|| b.fan_in.cmp(&a.fan_in))
            .then_with(|| a.id.cmp(&b.id))
    });
    // `degrees` ya está en orden de id porque `nodes` lo está.
    let orphans: Vec<NodeDegree> = degrees
        .iter()
        .filter(|d| d.fan_in == 0 && d.fan_out == 0)
        .cloned()
        .collect();
    (cycles, god_modules, orphans)
}

fn health_path_suffix(path: &Option<String>) -> String {
    path.as_ref()
        .filter(|p| !p.is_empty())
        .map(|p| format!(" — `{p}`"))
        .unwrap_or_default()
}

fn render_health_markdown(health: &ArchHealth) -> String {
    let mut lines = vec![
        format!("# Salud estructural: `{}`", health.project_path),
        String::new(),
        format!("- **Nodos:** {}", health.summary.total_nodes),
        format!("- **Aristas:** {}", health.summary.total_edges),
        format!("- **Ciclos:** {}", health.summary.cycles),
        format!(
            "- **God modules:** {} (grado ≥ {})",
            health.summary.god_modules, health.god_threshold
        ),
        format!("- **Huérfanos:** {}", health.summary.orphans),
    ];
    if let Some(warning) = &health.cache_freshness_warning {
        lines.push(format!("\n> {warning}"));
    }
    lines.push("\n## Dependencias circulares".into());
    if health.cycles.is_empty() {
        lines.push("- Sin ciclos detectados.".into());
    } else {
        for (i, cycle) in health.cycles.iter().enumerate() {
            let label_of: HashMap<&str, &str> = cycle
                .nodes
                .iter()
                .map(|n| (n.id.as_str(), n.label.as_str()))
                .collect();
            if cycle.self_loop {
                let node = &cycle.nodes[0];
                lines.push(format!(
                    "{}. {} (`{}`) — auto-ciclo: {} → {}",
                    i + 1,
                    node.label,
                    node.id,
                    node.label,
                    node.label
                ));
            } else {
                let members: Vec<String> = cycle
                    .nodes
                    .iter()
                    .map(|n| format!("{} (`{}`)", n.label, n.id))
                    .collect();
                let internal: Vec<String> = cycle
                    .internal_edges
                    .iter()
                    .map(|e| {
                        format!(
                            "{} → {}",
                            label_of.get(e.from.as_str()).copied().unwrap_or(&e.from),
                            label_of.get(e.to.as_str()).copied().unwrap_or(&e.to)
                        )
                    })
                    .collect();
                lines.push(format!(
                    "{}. {} — aristas internas: {}",
                    i + 1,
                    members.join(", "),
                    internal.join("; ")
                ));
            }
        }
    }
    lines.push("\n## God modules (alto acoplamiento)".into());
    if health.god_modules.is_empty() {
        lines.push(format!(
            "- Sin god modules: ningún nodo alcanza el grado ≥ {}.",
            health.god_threshold
        ));
    } else {
        for god in &health.god_modules {
            lines.push(format!(
                "- {} (`{}`): grado {} (fan_in {}, fan_out {}){}",
                god.label,
                god.id,
                god.degree,
                god.fan_in,
                god.fan_out,
                health_path_suffix(&god.path)
            ));
        }
    }
    lines.push("\n## Nodos huérfanos o aislados".into());
    if health.orphans.is_empty() {
        lines.push("- Sin nodos huérfanos.".into());
    } else {
        for orphan in &health.orphans {
            lines.push(format!(
                "- {} (`{}`){}",
                orphan.label,
                orphan.id,
                health_path_suffix(&orphan.path)
            ));
        }
    }
    lines.join("\n")
}

/// Salud estructural determinista (sin LLM) del grafo cacheado: dependencias
/// circulares (SCC de Tarjan con más de un nodo, o auto-ciclos), god modules
/// por grado total y nodos huérfanos, con el aviso de frescura de la caché.
/// Formatos: `markdown` (defecto, también con `""`) y `json`.
pub fn get_arch_health(conn: &Connection, path: &str, format: &str) -> Result<String, String> {
    get_arch_health_with_threshold(conn, path, format, DEFAULT_GOD_MODULE_THRESHOLD)
}

/// Igual que [`get_arch_health`], pero con el umbral de grado de god module
/// configurable (debe ser al menos 1).
pub fn get_arch_health_with_threshold(
    conn: &Connection,
    path: &str,
    format: &str,
    god_threshold: usize,
) -> Result<String, String> {
    if god_threshold == 0 {
        return Err("el umbral de god module debe ser al menos 1".into());
    }
    if !matches!(format, "" | "markdown" | "json") {
        return Err(format!("formato de salud desconocido: {format}"));
    }
    let d = diagram(conn, path)?;
    let graph = parse_graph(&d.graph_json)?;
    let (cycles, god_modules, orphans) = analyze_health(&graph, god_threshold);
    let summary = HealthSummary {
        total_nodes: {
            let mut seen = HashSet::new();
            for node in &graph.nodes {
                seen.insert(node.id.as_str());
            }
            seen.len()
        },
        total_edges: graph.edges.len(),
        cycles: cycles.len(),
        god_modules: god_modules.len(),
        orphans: orphans.len(),
        god_threshold,
    };
    let health = ArchHealth {
        project_path: d.project_path,
        god_threshold,
        cache_freshness_warning: cache_freshness_warning(conn, path),
        summary,
        cycles,
        god_modules,
        orphans,
    };
    match format {
        "json" => serde_json::to_string_pretty(&health)
            .map_err(|e| format!("no se pudo serializar la salud estructural: {e}")),
        _ => Ok(render_health_markdown(&health)),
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
                ..Default::default()
            },
        )
        .unwrap();
        let tree_hash = crate::scanner::compute_tree_hash_and_scan(&project_dir)
            .unwrap()
            .tree_hash;
        cache::put_subsystem_wiki(
            &conn,
            &SubsystemWiki {
                project_path: path.into(),
                group_id: "core".into(),
                tree_hash: tree_hash.clone(),
                model: "m".into(),
                markdown: "wiki body".into(),
                graph_json: graph.into(),
                mermaid_code: "graph TD".into(),
                updated_at: 43,
                ..Default::default()
            },
        )
        .unwrap();
        cache::put_sequence_flow(&conn, &SequenceFlowRecord { project_path: path.into(), flow_key: "login".into(), query: "sign in".into(), tree_hash, model: "m".into(), sequence_json: r#"{"title":"Login","summary":"auth","participants":[{"id":"a","label":"API","path":"src/api.rs"},{"id":"b","label":"DB","path":null}],"steps":[{"from":"a","to":"b","message":"read","evidencePath":"src/api.rs"}]}"#.into(), mermaid_code: "sequenceDiagram".into(), updated_at: 44, ..Default::default() }).unwrap();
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
        let scan =
            crate::scanner::compute_tree_hash_and_scan_with_exclusions(&project_dir, &managed)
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
                ..Default::default()
            },
        )
        .unwrap();
        // Adding a file inside the managed DB directory must not invalidate CLI freshness.
        std::fs::write(store_dir.join("notes.txt"), "SYNTHETIC-STORE-DATA\n").unwrap();
        drop(conn);

        let ro = open_readonly(&db).unwrap();
        assert!(cache_freshness_warning(&ro, path).is_none());
    }

    fn health_graph(nodes: &[(&str, &str)], edges: &[(&str, &str)]) -> String {
        let nodes_json: Vec<serde_json::Value> = nodes
            .iter()
            .map(|(id, label)| {
                serde_json::json!({
                    "id": id,
                    "label": label,
                    "groupId": "core",
                    "path": format!("src/{id}.rs"),
                    "summary": "",
                })
            })
            .collect();
        let edges_json: Vec<serde_json::Value> = edges
            .iter()
            .map(|(from, to)| serde_json::json!({ "from": from, "to": to, "label": "" }))
            .collect();
        serde_json::json!({
            "groups": [{ "id": "core", "label": "Core" }],
            "nodes": nodes_json,
            "edges": edges_json,
        })
        .to_string()
    }

    fn seed_health_db(graph_json: &str) -> (tempfile::TempDir, Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let project_dir = dir.path().join("project");
        std::fs::create_dir_all(project_dir.join("src")).unwrap();
        std::fs::write(project_dir.join("src/api.rs"), "pub fn run() {}\n").unwrap();
        let conn = cache::init_db(&dir.path().join("cache.db")).unwrap();
        let path = project_dir.to_str().unwrap().to_string();
        cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: path.clone(),
                tree_hash: crate::scanner::compute_tree_hash_and_scan(&project_dir)
                    .unwrap()
                    .tree_hash,
                model: "test-model".into(),
                explanation: "overview".into(),
                graph_json: graph_json.into(),
                mermaid_code: "graph TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 42,
                ..Default::default()
            },
        )
        .unwrap();
        (dir, conn, path)
    }

    fn health_json(conn: &Connection, path: &str) -> serde_json::Value {
        serde_json::from_str(&get_arch_health(conn, path, "json").unwrap()).unwrap()
    }

    #[test]
    fn health_clean_graph_has_no_findings() {
        let graph = health_graph(
            &[("a", "A"), ("b", "B"), ("c", "C"), ("d", "D")],
            &[("a", "b"), ("b", "c"), ("c", "d")],
        );
        let (_dir, conn, path) = seed_health_db(&graph);
        let report = health_json(&conn, &path);
        let summary = &report["summary"];
        assert_eq!(summary["total_nodes"], 4);
        assert_eq!(summary["total_edges"], 3);
        assert_eq!(summary["cycles"], 0);
        assert_eq!(summary["god_modules"], 0);
        assert_eq!(summary["orphans"], 0);
        assert_eq!(summary["god_threshold"], DEFAULT_GOD_MODULE_THRESHOLD);
        assert!(report["cycles"].as_array().unwrap().is_empty());
        assert!(report["god_modules"].as_array().unwrap().is_empty());
        assert!(report["orphans"].as_array().unwrap().is_empty());
        assert_eq!(report["cache_freshness_warning"], serde_json::Value::Null);
        let markdown = get_arch_health(&conn, &path, "markdown").unwrap();
        assert!(markdown.contains("# Salud estructural:"));
        assert!(markdown.contains("Sin ciclos detectados."));
        assert!(markdown.contains("Sin god modules"));
        assert!(markdown.contains("Sin nodos huérfanos."));
        // Salida determinista: dos llamadas dan lo mismo.
        assert_eq!(
            get_arch_health(&conn, &path, "json").unwrap(),
            get_arch_health(&conn, &path, "json").unwrap()
        );
    }

    #[test]
    fn health_simple_cycle_is_reported() {
        let graph = health_graph(&[("a", "A"), ("b", "B")], &[("a", "b"), ("b", "a")]);
        let (_dir, conn, path) = seed_health_db(&graph);
        let report = health_json(&conn, &path);
        assert_eq!(report["summary"]["cycles"], 1);
        let cycles = report["cycles"].as_array().unwrap();
        assert_eq!(cycles[0]["node_ids"], serde_json::json!(["a", "b"]));
        assert_eq!(cycles[0]["self_loop"], false);
        assert_eq!(cycles[0]["internal_edges"].as_array().unwrap().len(), 2);
        let markdown = get_arch_health(&conn, &path, "").unwrap();
        assert!(markdown.contains("## Dependencias circulares"));
        assert!(markdown.contains("A (`a`), B (`b`)"));
        assert!(markdown.contains("A → B; B → A"), "{markdown}");
    }

    #[test]
    fn health_overlapping_and_self_cycles_are_grouped_deterministically() {
        // Dos ciclos que comparten `b` forman un único SCC de tres nodos;
        // `d` tiene un auto-ciclo. Nodos y aristas vienen desordenados.
        let graph = health_graph(
            &[("d", "D"), ("c", "C"), ("a", "A"), ("b", "B")],
            &[("c", "b"), ("d", "d"), ("b", "c"), ("b", "a"), ("a", "b")],
        );
        let (_dir, conn, path) = seed_health_db(&graph);
        let report = health_json(&conn, &path);
        assert_eq!(report["summary"]["cycles"], 2);
        let cycles = report["cycles"].as_array().unwrap();
        assert_eq!(cycles[0]["node_ids"], serde_json::json!(["a", "b", "c"]));
        assert_eq!(cycles[0]["self_loop"], false);
        assert_eq!(cycles[1]["node_ids"], serde_json::json!(["d"]));
        assert_eq!(cycles[1]["self_loop"], true);
        // El auto-ciclo ya no es huérfano y el SCC tampoco.
        assert!(report["orphans"].as_array().unwrap().is_empty());
        let markdown = get_arch_health(&conn, &path, "markdown").unwrap();
        assert!(markdown.contains("auto-ciclo"), "{markdown}");
    }

    #[test]
    fn health_god_module_exceeds_default_threshold() {
        let mut nodes: Vec<(String, String)> = vec![("hub".into(), "Hub".into())];
        let mut edges: Vec<(String, String)> = Vec::new();
        for i in 0..11 {
            nodes.push((format!("n{i}"), format!("N{i}")));
            edges.push(("hub".into(), format!("n{i}")));
        }
        let node_refs: Vec<(&str, &str)> = nodes
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let edge_refs: Vec<(&str, &str)> = edges
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let (_dir, conn, path) = seed_health_db(&health_graph(&node_refs, &edge_refs));
        let report = health_json(&conn, &path);
        assert_eq!(report["summary"]["total_nodes"], 12);
        let gods = report["god_modules"].as_array().unwrap();
        assert_eq!(gods.len(), 1);
        assert_eq!(gods[0]["id"], "hub");
        assert_eq!(gods[0]["fan_out"], 11);
        assert_eq!(gods[0]["fan_in"], 0);
        assert_eq!(gods[0]["degree"], 11);
        let markdown = get_arch_health(&conn, &path, "markdown").unwrap();
        assert!(markdown.contains("Hub (`hub`): grado 11 (fan_in 0, fan_out 11)"));
        // Con un umbral configurable mayor, ya no es god module.
        let raised = get_arch_health_with_threshold(&conn, &path, "json", 12).unwrap();
        let raised: serde_json::Value = serde_json::from_str(&raised).unwrap();
        assert_eq!(raised["summary"]["god_modules"], 0);
        assert_eq!(raised["summary"]["god_threshold"], 12);
        assert!(get_arch_health_with_threshold(&conn, &path, "json", 0).is_err());
    }

    #[test]
    fn health_orphan_nodes_are_reported_sorted() {
        let graph = health_graph(
            &[("y", "Y"), ("a", "A"), ("x", "X"), ("b", "B")],
            &[("a", "b")],
        );
        let (_dir, conn, path) = seed_health_db(&graph);
        let report = health_json(&conn, &path);
        assert_eq!(report["summary"]["orphans"], 2);
        let orphans = report["orphans"].as_array().unwrap();
        let ids: Vec<&str> = orphans.iter().map(|o| o["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["x", "y"]);
        assert_eq!(orphans[0]["path"], "src/x.rs");
        let markdown = get_arch_health(&conn, &path, "markdown").unwrap();
        assert!(markdown.contains("## Nodos huérfanos o aislados"));
        assert!(markdown.contains("X (`x`) — `src/x.rs`"));
    }

    #[test]
    fn health_rejects_unknown_format_and_missing_project() {
        let graph = health_graph(&[("a", "A")], &[]);
        let (_dir, conn, path) = seed_health_db(&graph);
        let err = get_arch_health(&conn, &path, "yaml").unwrap_err();
        assert!(err.contains("formato de salud desconocido"), "{err}");
        assert!(get_arch_health(&conn, "/sin/proyecto", "json").is_err());
    }
}
