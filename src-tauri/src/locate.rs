//! `locate`: búsqueda determinista y rankeada sobre la caché de un proyecto.
//!
//! Busca en nodos (nombre, id, ruta, resumen, grupo), grupos, relaciones
//! (etiqueta, evidencia, extremos) y en el índice local de símbolos
//! (`symbol_index`), incluidos archivos que no están en el grafo. La consulta
//! es multi-palabra (español/inglés), insensible a mayúsculas y acentos, y
//! reconoce `snake_case`, `kebab-case` y `camelCase`. Es estrictamente de
//! solo lectura: solo comprueba la vigencia del snapshot y consulta la caché.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::arch_query::{parse_graph, Edge, Graph, Group, Node};
use crate::cache;
use crate::symbol_index;

/// Límite por defecto de resultados devueltos.
pub const DEFAULT_LOCATE_LIMIT: usize = 20;
/// Límite máximo aceptado; valores mayores se acotan.
pub const MAX_LOCATE_LIMIT: usize = 100;

/// Máximo de razones mostradas por candidato.
const MAX_REASONS: usize = 4;
/// Longitud máxima del texto citado en una razón.
const MAX_REASON_SNIPPET: usize = 60;

// ---------------------------------------------------------------------------
// Tokenización
// ---------------------------------------------------------------------------

/// Plegado determinista a minúsculas ASCII: mayúsculas, acentos españoles y
/// diacríticos latinos frecuentes. `índice` y `INDICE` pliegan a `indice`.
fn fold_char(c: char) -> char {
    match c {
        'á' | 'Á' | 'à' | 'À' | 'â' | 'Â' | 'ä' | 'Ä' | 'ã' | 'Ã' | 'å' | 'Å' | 'ā' | 'Ā' => {
            'a'
        }
        'é' | 'É' | 'è' | 'È' | 'ê' | 'Ê' | 'ë' | 'Ë' | 'ē' | 'Ē' => 'e',
        'í' | 'Í' | 'ì' | 'Ì' | 'î' | 'Î' | 'ï' | 'Ï' | 'ī' | 'Ī' => 'i',
        'ó' | 'Ó' | 'ò' | 'Ò' | 'ô' | 'Ô' | 'ö' | 'Ö' | 'õ' | 'Õ' | 'ō' | 'Ō' => 'o',
        'ú' | 'Ú' | 'ù' | 'Ù' | 'û' | 'Û' | 'ü' | 'Ü' | 'ū' | 'Ū' => 'u',
        'ñ' | 'Ñ' => 'n',
        'ç' | 'Ç' => 'c',
        'ý' | 'Ý' | 'ÿ' => 'y',
        'A'..='Z' => (c as u8 + 32) as char,
        _ => c,
    }
}

fn fold(text: &str) -> String {
    text.chars().map(fold_char).collect()
}

/// Consulta plegada sin separadores: `cache update` y `cache_update` dan
/// `cacheupdate`, base de la coincidencia exacta.
fn squashed(text: &str) -> String {
    fold(text).chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Divide un segmento alfanumérico en límites camelCase y letra/dígito:
/// `guardarImagen` → [guardar, Imagen]; `HTTPServer` → [HTTP, Server];
/// `utf8` → [utf, 8].
fn split_word_segment(segment: &str) -> Vec<String> {
    let chars: Vec<char> = segment.chars().collect();
    let mut tokens = Vec::new();
    let mut start = 0;
    for i in 1..chars.len() {
        let prev = chars[i - 1];
        let current = chars[i];
        let next = chars.get(i + 1).copied();
        let boundary = (current.is_uppercase() && prev.is_lowercase())
            || (current.is_uppercase()
                && prev.is_uppercase()
                && next.is_some_and(|n| n.is_lowercase()))
            || (current.is_numeric() && prev.is_alphabetic())
            || (current.is_alphabetic() && prev.is_numeric());
        if boundary {
            tokens.push(chars[start..i].iter().collect());
            start = i;
        }
    }
    tokens.push(chars[start..].iter().collect());
    tokens
}

/// Tokens plegados y deduplicados de un texto libre o identificador.
fn tokenize(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    for segment in text.split(|c: char| !c.is_alphanumeric()) {
        if segment.is_empty() {
            continue;
        }
        for token in split_word_segment(segment) {
            let folded = fold(&token);
            if !folded.is_empty() && !tokens.iter().any(|existing| existing == &folded) {
                tokens.push(folded);
            }
        }
    }
    tokens
}

struct Query {
    raw: String,
    squashed: String,
    tokens: Vec<String>,
}

impl Query {
    fn new(text: &str) -> Result<Query, String> {
        let trimmed = text.trim();
        if trimmed.chars().count() > 512 {
            return Err("la consulta de locate admite hasta 512 caracteres".into());
        }
        let tokens = tokenize(trimmed);
        if tokens.is_empty() {
            return Err("la búsqueda de locate no puede estar vacía".into());
        }
        Ok(Query {
            raw: trimmed.to_string(),
            squashed: squashed(trimmed),
            tokens,
        })
    }
}

// ---------------------------------------------------------------------------
// Puntuación
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Quality {
    Exact,
    AllTokens,
    RelatedTokens,
    AllSubstring,
    Partial(usize),
}

impl Quality {
    fn points(self) -> i64 {
        match self {
            Quality::Exact => 200,
            Quality::AllTokens => 120,
            Quality::RelatedTokens => 90,
            Quality::AllSubstring => 60,
            Quality::Partial(matched) => (10 * matched as i64).min(50),
        }
    }

    fn reason(self, field: &str, text: &str, total: usize) -> String {
        let snippet: String = if text.chars().count() > MAX_REASON_SNIPPET {
            let mut cut: String = text.chars().take(MAX_REASON_SNIPPET).collect();
            cut.push('…');
            cut
        } else {
            text.to_string()
        };
        match self {
            Quality::Exact => {
                format!("coincidencia exacta en {field}: «{snippet}»")
            }
            Quality::AllTokens => {
                format!("todas las palabras aparecen en {field}: «{snippet}»")
            }
            Quality::RelatedTokens => format!("variantes de las palabras en {field}: «{snippet}»"),
            Quality::AllSubstring => {
                format!("la consulta aparece como subcadena en {field}: «{snippet}»")
            }
            Quality::Partial(matched) => {
                format!("{matched} de {total} palabras aparecen en {field}: «{snippet}»")
            }
        }
    }
}

const WEIGHT_NAME: i64 = 6;
const WEIGHT_ID: i64 = 4;
const WEIGHT_PATH: i64 = 4;
const WEIGHT_TEXT: i64 = 2;
const WEIGHT_LANGUAGE: i64 = 1;

struct Field<'a> {
    label: &'static str,
    text: &'a str,
    weight: i64,
}

// Formas frecuentes en etiquetas en español e identificadores del código,
// por ejemplo "exportar", "exportación" y "export". Evitar raíces cortas.
fn stem(token: &str) -> &str {
    ["aciones", "acion", "ar"]
        .iter()
        .find_map(|suffix| token.strip_suffix(suffix).filter(|base| base.len() >= 4))
        .unwrap_or(token)
}

fn quality_of(field_text: &str, field_tokens: &[String], query: &Query) -> Option<Quality> {
    let field_squashed = squashed(field_text);
    if !field_squashed.is_empty() && field_squashed == query.squashed {
        return Some(Quality::Exact);
    }
    if query
        .tokens
        .iter()
        .all(|token| field_tokens.contains(token))
    {
        return Some(Quality::AllTokens);
    }
    if query
        .tokens
        .iter()
        .all(|q| field_tokens.iter().any(|t| stem(q) == stem(t)))
    {
        return Some(Quality::RelatedTokens);
    }
    let folded = fold(field_text);
    if query
        .tokens
        .iter()
        .all(|token| folded.contains(token.as_str()))
    {
        return Some(Quality::AllSubstring);
    }
    let matched = query
        .tokens
        .iter()
        .filter(|token| folded.contains(token.as_str()))
        .count();
    if matched > 0 {
        Some(Quality::Partial(matched))
    } else {
        None
    }
}

/// Resultado serializable de un candidato.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocateResult {
    pub result_type: String,
    pub score: i64,
    pub id: Option<String>,
    pub title: String,
    pub summary: Option<String>,
    pub path: Option<String>,
    pub line: Option<usize>,
    pub kind: Option<String>,
    pub language: Option<String>,
    pub group_id: Option<String>,
    pub group_label: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub evidence_path: Option<String>,
    pub reasons: Vec<String>,
    /// `cache` (grafo o índice guardado) o `live` (fallback en vivo).
    pub source: String,
    /// `verified`, `stale_line`, `missing_file` o `unverified`.
    pub verification: String,
    /// Razón legible cuando la verificación no es `verified`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_reason: Option<String>,
}

/// Candidato con las claves de ordenación deterministas.
struct Candidate {
    score: i64,
    type_rank: u8,
    key: String,
    result: LocateResult,
}

fn score_fields(fields: &[Field<'_>], query: &Query, reasons: &mut Vec<String>) -> i64 {
    let mut total = 0;
    for field in fields {
        let field_tokens = tokenize(field.text);
        if let Some(quality) = quality_of(field.text, &field_tokens, query) {
            total += quality.points() * field.weight;
            let reason = quality.reason(field.label, field.text, query.tokens.len());
            if reasons.len() < MAX_REASONS && !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
    }
    total
}

fn group_of<'a>(graph: &'a Graph, id: &Option<String>) -> Option<&'a Group> {
    graph
        .groups
        .iter()
        .find(|group| Some(&group.id) == id.as_ref())
}

fn node_candidate(graph: &Graph, node: &Node, query: &Query) -> Option<Candidate> {
    let group = group_of(graph, &node.group_id);
    let mut fields: Vec<Field<'_>> = vec![
        Field {
            label: "nombre",
            text: &node.label,
            weight: WEIGHT_NAME,
        },
        Field {
            label: "id",
            text: &node.id,
            weight: WEIGHT_ID,
        },
    ];
    if let Some(path) = node.path.as_deref().filter(|p| !p.is_empty()) {
        fields.push(Field {
            label: "ruta",
            text: path,
            weight: WEIGHT_PATH,
        });
    }
    if !node.summary.is_empty() {
        fields.push(Field {
            label: "resumen",
            text: &node.summary,
            weight: WEIGHT_TEXT,
        });
    }
    if let Some(group) = group {
        fields.push(Field {
            label: "grupo",
            text: &group.label,
            weight: WEIGHT_TEXT,
        });
        fields.push(Field {
            label: "id de grupo",
            text: &group.id,
            weight: WEIGHT_TEXT,
        });
    }
    let mut reasons = Vec::new();
    let score = score_fields(&fields, query, &mut reasons);
    if score == 0 {
        return None;
    }
    Some(Candidate {
        score,
        type_rank: 0,
        key: format!("component:{}", node.id),
        result: LocateResult {
            result_type: "component".into(),
            score,
            id: Some(node.id.clone()),
            title: node.label.clone(),
            summary: Some(node.summary.clone()),
            path: node.path.clone(),
            line: None,
            kind: None,
            language: None,
            group_id: node.group_id.clone(),
            group_label: group.map(|g| g.label.clone()),
            from: None,
            to: None,
            evidence_path: None,
            reasons,
            source: "cache".into(),
            verification: "unverified".into(),
            verification_reason: Some(
                "los componentes del grafo no se verifican contra el código vivo en esta fase".into(),
            ),
        },
    })
}

fn group_candidate(group: &Group, query: &Query) -> Option<Candidate> {
    let fields = [
        Field {
            label: "nombre",
            text: &group.label,
            weight: WEIGHT_NAME,
        },
        Field {
            label: "id",
            text: &group.id,
            weight: WEIGHT_ID,
        },
    ];
    let mut reasons = Vec::new();
    let score = score_fields(&fields, query, &mut reasons);
    if score == 0 {
        return None;
    }
    Some(Candidate {
        score,
        type_rank: 2,
        key: format!("group:{}", group.id),
        result: LocateResult {
            result_type: "group".into(),
            score,
            id: Some(group.id.clone()),
            title: group.label.clone(),
            summary: None,
            path: None,
            line: None,
            kind: None,
            language: None,
            group_id: None,
            group_label: None,
            from: None,
            to: None,
            evidence_path: None,
            reasons,
            source: "cache".into(),
            verification: "unverified".into(),
            verification_reason: Some(
                "los grupos del grafo no se verifican contra el código vivo en esta fase".into(),
            ),
        },
    })
}

fn edge_candidate(graph: &Graph, edge: &Edge, index: usize, query: &Query) -> Option<Candidate> {
    let name_of = |id: &str| -> String {
        graph
            .nodes
            .iter()
            .find(|node| node.id == id)
            .map(|node| node.label.clone())
            .unwrap_or_else(|| id.to_string())
    };
    let from_label = name_of(&edge.from);
    let to_label = name_of(&edge.to);
    let mut fields: Vec<Field<'_>> = vec![
        Field {
            label: "etiqueta",
            text: &edge.label,
            weight: WEIGHT_NAME,
        },
        Field {
            label: "origen",
            text: &from_label,
            weight: WEIGHT_TEXT,
        },
        Field {
            label: "destino",
            text: &to_label,
            weight: WEIGHT_TEXT,
        },
    ];
    if let Some(path) = edge.evidence_path.as_deref().filter(|p| !p.is_empty()) {
        fields.push(Field {
            label: "evidencia",
            text: path,
            weight: WEIGHT_TEXT,
        });
    }
    let mut reasons = Vec::new();
    let score = score_fields(&fields, query, &mut reasons);
    if score == 0 {
        return None;
    }
    Some(Candidate {
        score,
        type_rank: 3,
        key: format!(
            "relationship:{index}:{}:{}:{}",
            edge.from, edge.to, edge.label
        ),
        result: LocateResult {
            result_type: "relationship".into(),
            score,
            id: None,
            title: format!("{} → {}: {}", from_label, to_label, edge.label),
            summary: None,
            path: None,
            line: None,
            kind: None,
            language: None,
            group_id: None,
            group_label: None,
            from: Some(edge.from.clone()),
            to: Some(edge.to.clone()),
            evidence_path: edge.evidence_path.clone(),
            reasons,
            source: "cache".into(),
            verification: "unverified".into(),
            verification_reason: Some(
                "las relaciones del grafo no se verifican contra el código vivo en esta fase"
                    .into(),
            ),
        },
    })
}

/// Clave determinista de un candidato de símbolo; compartida por la caché y
/// el fallback vivo para no duplicar resultados.
fn symbol_key(path: &str, symbol: &symbol_index::Symbol) -> String {
    format!(
        "symbol:{path}:{:010}:{}:{}",
        symbol.line, symbol.name, symbol.kind
    )
}

fn symbol_candidate(
    path: &str,
    symbol: &symbol_index::Symbol,
    query: &Query,
    source: &str,
) -> Option<Candidate> {
    let fields = [
        Field {
            label: "símbolo",
            text: &symbol.name,
            weight: WEIGHT_NAME,
        },
        Field {
            label: "tipo",
            text: &symbol.kind,
            weight: WEIGHT_TEXT,
        },
        Field {
            label: "lenguaje",
            text: &symbol.language,
            weight: WEIGHT_LANGUAGE,
        },
        Field {
            label: "ruta",
            text: path,
            weight: WEIGHT_PATH,
        },
    ];
    let mut reasons = Vec::new();
    let score = score_fields(&fields, query, &mut reasons);
    if score == 0 {
        return None;
    }
    let live = source == "live";
    Some(Candidate {
        score,
        type_rank: 1,
        key: symbol_key(path, symbol),
        result: LocateResult {
            result_type: "symbol".into(),
            score,
            id: Some(symbol.name.clone()),
            title: symbol.name.clone(),
            summary: None,
            path: Some(path.to_string()),
            line: Some(symbol.line),
            kind: Some(symbol.kind.clone()),
            language: Some(symbol.language.clone()),
            group_id: None,
            group_label: None,
            from: None,
            to: None,
            evidence_path: None,
            reasons,
            source: source.into(),
            // El símbolo vivo se acaba de leer del archivo actual; el de
            // caché se verifica después del truncado.
            verification: if live { "verified".into() } else { "unverified".into() },
            verification_reason: None,
        },
    })
}

// ---------------------------------------------------------------------------
// Verificación contra el código vivo
// ---------------------------------------------------------------------------

/// Resultado de comprobar una línea cacheada contra el archivo vivo.
enum LiveCheck {
    /// La línea viva contiene el nombre del símbolo.
    Verified,
    /// El archivo abre pero la línea ya no coincide (o ya no existe).
    StaleLine,
    /// El archivo no existe bajo la raíz del proyecto.
    MissingFile,
    /// No se pudo leer por cualquier otro motivo.
    Unverified(String),
}

/// Abre el archivo citado por la caché con lectura confinada (misma raíz,
/// directorios gestionados y tope de bytes que usa el índice) y compara la
/// línea cacheada con el nombre del símbolo, sin distinguir mayúsculas.
fn check_live_line(
    root: &crate::files::ConfinedRoot,
    canonical_root: &std::path::Path,
    managed_dirs: &[std::path::PathBuf],
    max_bytes: u64,
    rel_path: &str,
    line: usize,
    name: &str,
) -> LiveCheck {
    let Some(canonical) = canonical_root.join(rel_path).canonicalize().ok() else {
        return LiveCheck::MissingFile;
    };
    let Some((handle, metadata)) =
        root.open_file_with_metadata(&canonical, managed_dirs, max_bytes, true)
    else {
        // La ruta canonicaliza (existe bajo la raíz) pero la apertura
        // confinada la rechaza (supera el tope, excluida o sin acceso):
        // no es un archivo faltante, es una verificación no concluyente.
        return LiveCheck::Unverified(format!(
            "no se pudo abrir `{rel_path}` bajo la raíz del proyecto para verificar la línea {line}"
        ));
    };
    #[cfg(unix)]
    {
        let mut excluded_hardlinks = None;
        if crate::scanner::is_hardlink_to_excluded(
            &metadata,
            canonical_root,
            managed_dirs,
            &mut excluded_hardlinks,
        ) {
            return LiveCheck::Unverified(format!(
                "no se pudo abrir `{rel_path}` bajo la raíz del proyecto para verificar la línea {line}"
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = metadata;
    let Some(bytes) = crate::files::read_confined_from_open_file(handle, max_bytes) else {
        return LiveCheck::Unverified(format!(
            "no se pudo leer `{rel_path}` para verificar la línea {line}"
        ));
    };
    if bytes.contains(&0) {
        return LiveCheck::Unverified(format!(
            "`{rel_path}` ya no es un archivo de texto legible"
        ));
    }
    let Ok(content) = std::str::from_utf8(&bytes) else {
        return LiveCheck::Unverified(format!(
            "`{rel_path}` ya no es un archivo de texto legible"
        ));
    };
    match line.checked_sub(1).and_then(|index| content.lines().nth(index)) {
        Some(text) if text.to_lowercase().contains(&name.to_lowercase()) => LiveCheck::Verified,
        Some(_) => LiveCheck::StaleLine,
        None => LiveCheck::StaleLine,
    }
}

/// Verifica los símbolos ya devueltos (a lo sumo `limit`) contra el código
/// vivo. Estrictamente de solo lectura; los resultados del grafo quedan
/// `unverified` en esta fase y los hallados en vivo ya vienen verificados.
fn verify_returned_symbols(project_path: &str, results: &mut [LocateResult]) {
    let unverified_all = |results: &mut [LocateResult], reason: &str| {
        for result in results
            .iter_mut()
            .filter(|r| r.result_type == "symbol" && r.source != "live")
        {
            result.verification = "unverified".into();
            result.verification_reason = Some(reason.into());
        }
    };
    let Ok(canonical_root) = std::fs::canonicalize(std::path::Path::new(project_path)) else {
        unverified_all(
            results,
            "no se pudo abrir la raíz del proyecto para verificar",
        );
        return;
    };
    let Some(root) = crate::files::ConfinedRoot::new(&canonical_root) else {
        unverified_all(
            results,
            "no se pudo abrir la raíz del proyecto para verificar",
        );
        return;
    };
    let managed_dirs = cache::effective_managed_data_dirs();
    let max_bytes = symbol_index::MAX_SYMBOL_FILE_BYTES;
    for result in results.iter_mut() {
        if result.result_type != "symbol" || result.source == "live" {
            continue;
        }
        let (path, line) = match (result.path.as_deref(), result.line) {
            (Some(path), Some(line)) => (path, line),
            _ => {
                result.verification_reason =
                    Some("símbolo del índice sin ruta o línea; no se pudo verificar".into());
                continue;
            }
        };
        match check_live_line(
            &root,
            &canonical_root,
            &managed_dirs,
            max_bytes,
            path,
            line,
            &result.title,
        ) {
            LiveCheck::Verified => {
                result.verification = "verified".into();
                result.verification_reason = None;
            }
            LiveCheck::StaleLine => {
                result.verification = "stale_line".into();
                result.verification_reason = Some(format!(
                    "la línea {line} de `{path}` ya no contiene «{}»; el archivo cambió tras la generación guardada",
                    result.title
                ));
            }
            LiveCheck::MissingFile => {
                result.verification = "missing_file".into();
                result.verification_reason = Some(format!(
                    "`{path}` ya no existe bajo la raíz del proyecto"
                ));
            }
            LiveCheck::Unverified(reason) => {
                result.verification = "unverified".into();
                result.verification_reason = Some(reason);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Fallback vivo acotado
// ---------------------------------------------------------------------------

/// Tope de archivos leídos por el fallback vivo.
const MAX_LIVE_FALLBACK_FILES: usize = 200;
/// Tope de bytes totales leídos por el fallback vivo.
const MAX_LIVE_FALLBACK_TOTAL_BYTES: u64 = 4 * 1024 * 1024;

/// Cobertura del escaneo vivo: qué parte de la cola de candidatos alcanzó
/// a leer el fallback acotado.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct LiveScanStats {
    /// El escaneo cortó por tope de archivos o bytes sin leer toda la cola.
    truncated: bool,
    /// Archivos candidatos leídos con éxito.
    files_scanned: usize,
    /// Archivos candidatos que quedaron sin leer al alcanzar un tope.
    files_skipped: usize,
}

/// Cantidad de tokens de la consulta presentes en la ruta plegada.
fn path_token_matches(folded_path: &str, query: &Query) -> usize {
    query
        .tokens
        .iter()
        .filter(|token| folded_path.contains(token.as_str()))
        .count()
}

/// Lee un archivo del escaneo vigente con la misma lectura confinada del
/// índice y, si es candidato de la consulta, considera sus símbolos en
/// memoria. Devuelve los bytes consumidos (`None` si no se pudo leer).
fn consider_live_file(
    root: &crate::files::ConfinedRoot,
    canonical_root: &std::path::Path,
    managed_dirs: &[std::path::PathBuf],
    max_file_bytes: u64,
    file: &crate::models::FileEntry,
    query: &Query,
    require_content_match: bool,
    seen: &mut std::collections::HashSet<String>,
    mut consider: impl FnMut(Option<Candidate>),
) -> Option<u64> {
    let Some(canonical) = canonical_root.join(&file.path).canonicalize().ok() else {
        return None;
    };
    let Some((handle, metadata)) =
        root.open_file_with_metadata(&canonical, managed_dirs, max_file_bytes, true)
    else {
        return None;
    };
    #[cfg(unix)]
    {
        let mut excluded_hardlinks = None;
        if crate::scanner::is_hardlink_to_excluded(
            &metadata,
            canonical_root,
            managed_dirs,
            &mut excluded_hardlinks,
        ) {
            return None;
        }
    }
    #[cfg(not(unix))]
    let _ = metadata;
    let Some(bytes) = crate::files::read_confined_from_open_file(handle, max_file_bytes) else {
        return None;
    };
    let consumed = bytes.len() as u64;
    if bytes.contains(&0) {
        return Some(consumed);
    }
    let Ok(content) = std::str::from_utf8(&bytes) else {
        return Some(consumed);
    };
    if require_content_match {
        let folded = fold(content);
        if !query
            .tokens
            .iter()
            .any(|token| folded.contains(token.as_str()))
        {
            return Some(consumed);
        }
    }
    for symbol in symbol_index::extract_symbols(&file.path, content) {
        if let Some(candidate) = symbol_candidate(&file.path, &symbol, query, "live") {
            if seen.insert(candidate.key.clone()) {
                consider(Some(candidate));
            }
        }
    }
    Some(consumed)
}

/// Búsqueda viva acotada y ópt-in: parte del escaneo vigente del proyecto
/// (con las exclusiones del escáner), preselecciona candidatos por tokens de
/// la consulta en la ruta o el contenido, lee con topes explícitos de
/// archivos y bytes totales y extrae símbolos en memoria rankeándolos con la
/// misma lógica de candidatos. Nunca escribe la DB; si el escaneo no puede
/// correr, no aporta resultados sin fallar la consulta.
///
/// La cola de lectura prioriza en 3 tiers, sin duplicados:
///
/// 1. Archivos cambiados/nuevos (`added`/`modified`/`renamed.to`) respecto
///    al snapshot guardado: son la razón por la que la caché está desfasada.
/// 2. Resto de archivos con al menos 1 token de la consulta en la ruta,
///    ordenados por cantidad de tokens coincidentes y luego por ruta.
/// 3. Resto de archivos extraíbles, con filtro por contenido.
///
/// Devuelve la cobertura del escaneo para que el informe pueda avisar que
/// los resultados no son exhaustivos cuando un tope cortó la lectura.
fn consider_live_symbols(
    conn: &Connection,
    project_path: &str,
    query: &Query,
    seen: &mut std::collections::HashSet<String>,
    mut consider: impl FnMut(Option<Candidate>),
) -> LiveScanStats {
    let scan = match crate::cache_maintenance::scan_project(conn, project_path) {
        Ok(scan) => scan,
        Err(_) => return LiveScanStats::default(),
    };
    let Ok(canonical_root) = std::fs::canonicalize(std::path::Path::new(project_path)) else {
        return LiveScanStats::default();
    };
    let Some(root) = crate::files::ConfinedRoot::new(&canonical_root) else {
        return LiveScanStats::default();
    };
    let managed_dirs = cache::effective_managed_data_dirs();
    let max_file_bytes = symbol_index::MAX_SYMBOL_FILE_BYTES;
    // Cambiados respecto al snapshot guardado (vacío en caché legacy sin
    // snapshot): definen el tier 1 de la cola de lectura.
    let changed_paths =
        crate::cache_maintenance::changed_paths_since_snapshot(conn, project_path, &scan);
    let mut changed: Vec<(usize, &crate::models::FileEntry)> = Vec::new();
    let mut path_matches: Vec<(usize, &crate::models::FileEntry)> = Vec::new();
    let mut others: Vec<&crate::models::FileEntry> = Vec::new();
    for file in &scan.files {
        if symbol_index::language_for_path(&file.path).is_none()
            || file.size > max_file_bytes
        {
            continue;
        }
        let folded_path = fold(&file.path);
        let tokens_in_path = path_token_matches(&folded_path, query);
        if changed_paths.contains(&file.path) {
            changed.push((tokens_in_path, file));
        } else if tokens_in_path > 0 {
            path_matches.push((tokens_in_path, file));
        } else {
            others.push(file);
        }
    }
    // Dentro de cada tier gana la afinidad de ruta (más tokens de la
    // consulta en la ruta) y luego el orden alfabético, determinista.
    let by_affinity_then_path = |a: &(usize, &crate::models::FileEntry),
                                 b: &(usize, &crate::models::FileEntry)| {
        b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path))
    };
    changed.sort_by(by_affinity_then_path);
    path_matches.sort_by(by_affinity_then_path);
    // El resto conserva el orden del escaneo (alfabético por ruta).
    let queue: Vec<(bool, &crate::models::FileEntry)> = changed
        .into_iter()
        .map(|(_, file)| (false, file))
        .chain(path_matches.into_iter().map(|(_, file)| (false, file)))
        .chain(others.into_iter().map(|file| (true, file)))
        .collect();
    let total_candidates = queue.len();
    let mut stats = LiveScanStats::default();
    let mut read_bytes = 0u64;
    for (index, (require_content_match, file)) in queue.into_iter().enumerate() {
        if stats.files_scanned >= MAX_LIVE_FALLBACK_FILES
            || read_bytes >= MAX_LIVE_FALLBACK_TOTAL_BYTES
        {
            stats.truncated = true;
            stats.files_skipped = total_candidates - index;
            break;
        }
        if let Some(consumed) = consider_live_file(
            &root,
            &canonical_root,
            &managed_dirs,
            max_file_bytes,
            file,
            query,
            require_content_match,
            seen,
            &mut consider,
        ) {
            stats.files_scanned += 1;
            read_bytes += consumed;
        }
    }
    stats
}

// ---------------------------------------------------------------------------
// Informe
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(Debug, Deserialize)]
struct LocateReport {
    query: String,
    project_path: String,
    total_matches: usize,
    returned: usize,
    limit: usize,
    truncated: bool,
    symbol_index_available: bool,
    /// `fresh`, `stale` o `unknown`; nunca se afirma ausencia desde la caché.
    cache_status: String,
    baseline_required: bool,
    /// Archivos añadidos/modificados/borrados/renombrados desde la generación.
    changed_files: usize,
    /// Si se buscó además en el código actual (fallback ópt-in).
    live_fallback: bool,
    /// Si el escaneo vivo cortó por tope sin leer toda la cola; solo se
    /// serializa con `live_fallback`.
    #[serde(skip_serializing_if = "Option::is_none")]
    live_scan_truncated: Option<bool>,
    /// Archivos leídos por el escaneo vivo; solo con `live_fallback`.
    #[serde(skip_serializing_if = "Option::is_none")]
    live_files_scanned: Option<usize>,
    /// Archivos candidatos omitidos por los topes; solo con `live_fallback`.
    #[serde(skip_serializing_if = "Option::is_none")]
    live_files_skipped: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    results: Vec<LocateResult>,
}

/// Busca candidatos deterministas y rankeados en la caché de un proyecto:
/// componentes, grupos y relaciones del grafo, más los símbolos del índice
/// local (funciones, métodos, identificadores y comandos), incluidos
/// archivos que no están en el grafo.
///
/// Contrato público para MCP y la CLI:
///
/// - `conn`: conexión a la caché; funciona en modo de solo lectura y nunca
///   escribe. El aviso de vigencia compara hashes del código actual.
/// - `project_path`: raíz del proyecto cacheado o un subdirectorio suyo (se
///   resuelve igual que en `map`/`component`).
/// - `query`: texto libre multi-palabra, insensible a mayúsculas y acentos,
///   con soporte de `snake_case`/`camelCase` en español e inglés.
/// - `format`: `"markdown"` (defecto, también `""`) o `"json"`.
/// - `limit`: máximo de resultados devueltos (1..=100; se acota).
/// - `live_fallback`: busca además símbolos en el código actual con un
///   alcance acotado (escaneo vigente, candidatos por ruta o contenido,
///   topes explícitos de archivos y bytes). Ópt-in: por defecto false.
///   La lectura prioriza los archivos cambiados desde el snapshot y la
///   afinidad de ruta con la consulta; con `live_fallback` el informe
///   incluye `liveScanTruncated`, `liveFilesScanned` y `liveFilesSkipped`,
///   y cuando el escaneo corta por tope `warning` deja claro que los
///   resultados no son exhaustivos.
///
/// Devuelve `Err` solo ante entradas inválidas o un proyecto sin caché; cero
/// coincidencias es un informe válido («no mapeado», no «no existe»). Una
/// base sin tablas de símbolos (legacy) se tolera y se reporta con
/// `symbolIndexAvailable: false`. La vigencia llega estructurada en
/// `cacheStatus` (`fresh`/`stale`/`unknown`), `baselineRequired` y
/// `changedFiles`; `warning` conserva el texto legible por compatibilidad.
/// Cada resultado lleva `source` (`cache`/`live`) y `verification`
/// (`verified`/`stale_line`/`missing_file`/`unverified`): los símbolos
/// devueltos se comprueban contra el archivo vivo con lectura confinada.
pub fn locate(
    conn: &Connection,
    project_path: &str,
    query: &str,
    format: &str,
    limit: usize,
    live_fallback: bool,
) -> Result<String, String> {
    if !matches!(format, "" | "markdown" | "json") {
        return Err(format!("formato de locate desconocido: {format}"));
    }
    let query = Query::new(query)?;
    let limit = limit.clamp(1, MAX_LOCATE_LIMIT);
    let path = crate::arch_query::project(conn, project_path)?;
    let diagram =
        cache::get_diagram(conn, &path)?.ok_or_else(|| format!("no hay diagrama para {path}"))?;
    let graph = parse_graph(&diagram.graph_json)?;
    let symbol_available =
        symbol_index::project_index_available(conn, &path, diagram.content_hash.as_deref())?;
    let mut candidates = Vec::with_capacity(2 * limit);
    let mut total = 0;
    let rank = |a: &Candidate, b: &Candidate| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.type_rank.cmp(&b.type_rank))
            .then_with(|| a.key.cmp(&b.key))
    };
    // Contar todas las coincidencias, conservando solo las mejores por lote.
    let mut consider = |candidate: Option<Candidate>| {
        if let Some(candidate) = candidate {
            total += 1;
            candidates.push(candidate);
            if candidates.len() >= 2 * limit {
                candidates.sort_unstable_by(rank);
                candidates.truncate(limit);
            }
        }
    };
    for node in &graph.nodes {
        consider(node_candidate(&graph, node, &query));
    }
    for group in &graph.groups {
        consider(group_candidate(group, &query));
    }
    for (index, edge) in graph.edges.iter().enumerate() {
        consider(edge_candidate(&graph, edge, index, &query));
    }
    // Claves de símbolos ya servidos: el fallback vivo no los duplica.
    let mut seen_symbol_keys = std::collections::HashSet::new();
    if symbol_available {
        symbol_index::visit_symbols(conn, &path, |file, symbol| {
            if let Some(candidate) = symbol_candidate(&file, &symbol, &query, "cache") {
                seen_symbol_keys.insert(candidate.key.clone());
                consider(Some(candidate));
            }
        })?;
    }
    let live_stats = if live_fallback {
        Some(consider_live_symbols(
            conn,
            &path,
            &query,
            &mut seen_symbol_keys,
            &mut consider,
        ))
    } else {
        None
    };
    candidates.sort_unstable_by(rank);
    let truncated = total > limit;
    let mut results: Vec<LocateResult> = candidates
        .into_iter()
        .take(limit)
        .map(|candidate| candidate.result)
        .collect();
    // La verificación solo toca los resultados ya truncados: costo ≤ limit.
    verify_returned_symbols(&path, &mut results);
    let freshness = crate::arch_query::cache_freshness(conn, &path);
    // El escaneo vivo cortado por tope no es un error, pero el informe debe
    // dejar claro que los resultados del fallback no son exhaustivos.
    let live_warning = live_stats
        .filter(|stats| stats.truncated)
        .map(|stats| {
            format!(
                "⚠️ Búsqueda en vivo truncada: el escaneo --live cortó por tope ({} archivos leídos, {} omitidos); los resultados no son exhaustivos. Refina la consulta o actualiza la caché ($arch-view-cache).",
                stats.files_scanned, stats.files_skipped
            )
        });
    let warning = match (freshness.warning.clone(), live_warning) {
        (Some(freshness), Some(live)) => Some(format!("{freshness}\n{live}")),
        (Some(freshness), None) => Some(freshness),
        (None, Some(live)) => Some(live),
        (None, None) => None,
    };
    let report = LocateReport {
        query: query.raw,
        project_path: path.clone(),
        total_matches: total,
        returned: results.len(),
        limit,
        truncated,
        symbol_index_available: symbol_available,
        cache_status: freshness.status.clone(),
        baseline_required: freshness.baseline_required,
        changed_files: freshness.changed_files,
        live_fallback,
        live_scan_truncated: live_stats.map(|stats| stats.truncated),
        live_files_scanned: live_stats.map(|stats| stats.files_scanned),
        live_files_skipped: live_stats.map(|stats| stats.files_skipped),
        warning,
        results,
    };
    match format {
        "json" => serde_json::to_string_pretty(&report)
            .map_err(|e| format!("no se pudo serializar el informe de locate: {e}")),
        _ => Ok(render_markdown(&report)),
    }
}

/// Línea de estado de la caché, siempre visible en el informe markdown.
fn cache_status_line(report: &LocateReport) -> String {
    match report.cache_status.as_str() {
        "fresh" => "- Caché: fresh (al día con el código actual)".into(),
        "stale" if report.changed_files == 1 => {
            "- Caché: stale (1 archivo cambió desde la generación guardada)".into()
        }
        "stale" if report.changed_files > 1 => format!(
            "- Caché: stale ({} archivos cambiaron desde la generación guardada)",
            report.changed_files
        ),
        "stale" => "- Caché: stale (código cambiado desde la generación guardada; sin snapshot para contar archivos)".into(),
        "unknown" => "- Caché: unknown (no se pudo comprobar la frescura)".into(),
        other => format!("- Caché: {other}"),
    }
}

fn render_markdown(report: &LocateReport) -> String {
    let mut lines = vec![
        format!("# Locate: «{}»", report.query),
        String::new(),
        format!("- Proyecto: `{}`", report.project_path),
        format!(
            "- Coincidencias: {} de {} (límite {})",
            report.returned, report.total_matches, report.limit
        ),
        cache_status_line(report),
    ];
    if report.baseline_required {
        lines.push(
            "- Línea base pendiente: la caché no tiene snapshot; $arch-view-cache debe hacer la revisión inicial".into(),
        );
    }
    if report.live_fallback {
        lines.push(
            "- Búsqueda en vivo: activada (símbolos extraídos del código actual con alcance acotado)".into(),
        );
    }
    if report.live_scan_truncated == Some(true) {
        lines.push(format!(
            "- Búsqueda en vivo: truncada por los topes de alcance ({} archivos leídos, {} omitidos); los resultados no son exhaustivos",
            report.live_files_scanned.unwrap_or(0),
            report.live_files_skipped.unwrap_or(0),
        ));
    }
    if let Some(warning) = &report.warning {
        lines.push(warning.clone());
    }
    if !report.symbol_index_available {
        lines.push(
            "- Índice de símbolos: no disponible; se completa con cache create/update".into(),
        );
    }
    if report.results.is_empty() {
        lines.push(String::new());
        lines.push("Sin coincidencias en la caché (no mapeado).".into());
        if report.live_fallback {
            lines.push(
                "El fallback en vivo tampoco encontró el símbolo dentro de su alcance acotado (candidatos por ruta o contenido, topes de archivos y bytes).".into(),
            );
            lines.push(
                "El alcance puede no cubrir todo el proyecto: actualiza la caché ($arch-view-cache) para indexar el código nuevo.".into(),
            );
        } else {
            lines.push(
                "«No mapeado» no significa «no existe»: el código vivo puede tener cambios que la caché aún no refleja.".into(),
            );
            lines.push(
                "Verifica con una búsqueda acotada en el código fuente (locate --live) o actualiza la caché ($arch-view-cache). Prueba también con menos palabras.".into(),
            );
        }
        return lines.join("\n");
    }
    let sanitize_inline = |s: &str| -> String {
        s.replace(['\r', '\n'], " ").replace('`', "'")
    };
    for (index, result) in report.results.iter().enumerate() {
        lines.push(String::new());
        match result.result_type.as_str() {
            "component" => {
                let id = sanitize_inline(result.id.as_deref().unwrap_or_default());
                let title = sanitize_inline(&result.title);
                lines.push(format!(
                    "## {}. Componente: {} (`{}`) — {} pts",
                    index + 1,
                    title,
                    id,
                    result.score
                ));
                if let Some(label) = &result.group_label {
                    let group_id = sanitize_inline(result.group_id.as_deref().unwrap_or_default());
                    lines.push(format!("- Grupo: {} (`{group_id}`)", sanitize_inline(label)));
                }
                if let Some(path) = &result.path {
                    lines.push(format!("- Ruta: `{}`", sanitize_inline(path)));
                }
            }
            "symbol" => {
                let kind = sanitize_inline(result.kind.as_deref().unwrap_or("símbolo"));
                let language = sanitize_inline(result.language.as_deref().unwrap_or_default());
                let title = sanitize_inline(&result.title);
                lines.push(format!(
                    "## {}. Símbolo: `{}` — {} ({}) — {} pts",
                    index + 1,
                    title,
                    kind,
                    language,
                    result.score
                ));
                if let Some(path) = &result.path {
                    let line = result.line.map(|l| l.to_string()).unwrap_or_default();
                    lines.push(format!("- Ruta: `{}:{line}`", sanitize_inline(path)));
                }
                lines.push(format!("- Verificación: {}", sanitize_inline(&result.verification)));
                if let Some(reason) = &result.verification_reason {
                    lines.push(format!("  - {}", sanitize_inline(reason)));
                }
            }
            "group" => {
                let id = result.id.as_deref().unwrap_or_default();
                lines.push(format!(
                    "## {}. Grupo: {} (`{}`) — {} pts",
                    index + 1,
                    result.title,
                    id,
                    result.score
                ));
            }
            _ => {
                lines.push(format!(
                    "## {}. Relación: {} — {} pts",
                    index + 1,
                    result.title,
                    result.score
                ));
                if let Some(evidence) = &result.evidence_path {
                    lines.push(format!("- Evidencia: `{evidence}`"));
                }
            }
        }
        lines.push("- Razones:".into());
        for reason in &result.reasons {
            lines.push(format!("  - {reason}"));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn write(path: &std::path::Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn graph_json() -> String {
        serde_json::json!({
            "explanation": "Arquitectura de prueba para locate",
            "groups": [
                {"id": "core", "label": "Núcleo"},
                {"id": "img", "label": "Imágenes"}
            ],
            "nodes": [
                {"id": "cache", "label": "Caché", "groupId": "core", "shape": "box",
                 "path": "src/cache.rs", "summary": "Guarda el índice de imágenes"},
                {"id": "api", "label": "API", "groupId": "core", "shape": "box",
                 "path": "src/api.rs", "summary": "Punto de entrada"},
                {"id": "render", "label": "Renderizador", "groupId": "img", "shape": "box",
                 "path": "src/render.tsx", "summary": "Dibuja el panel"}
            ],
            "edges": [
                {"from": "api", "to": "cache", "label": "consulta", "style": "solid",
                 "evidencePath": "src/api.rs"}
            ]
        })
        .to_string()
    }

    /// Proyecto temporal con diagrama cacheado y archivos reales.
    fn seed() -> (tempfile::TempDir, Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        write(&project.join("src/api.rs"), "pub fn api() {}\n");
        write(&project.join("src/cache.rs"), "pub fn update_cache() {}\n");
        write(
            &project.join("src/hidden.ts"),
            "export function sinNodo() {}\n",
        );
        let conn = cache::init_db(&dir.path().join("cache.db")).unwrap();
        let path = project.to_string_lossy().into_owned();
        let scan = crate::scanner::compute_tree_hash_and_scan(&project).unwrap();
        conn.execute(
            "INSERT INTO cache_generations (project_path,generation,tree_hash,content_hash,scan_hash,created_at)
             VALUES (?1,1,?2,?3,?4,42)",
            params![path, scan.tree_hash, scan.content_hash, scan.scan_hash],
        ).unwrap();
        cache::put_diagram(
            &conn,
            &crate::models::CachedDiagram {
                project_path: path.clone(),
                tree_hash: scan.tree_hash,
                model: "test".into(),
                explanation: "grafo de locate".into(),
                graph_json: graph_json(),
                mermaid_code: "flowchart TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 42,
                ..Default::default()
            },
        )
        .unwrap();
        (dir, conn, path)
    }

    // --- Tokenización ----------------------------------------------------------

    #[test]
    fn folding_and_tokenization() {
        assert_eq!(fold("Índice de Caché"), "indice de cache");
        assert_eq!(squashed("guardar imagen"), "guardarimagen");
        assert_eq!(squashed("Guardar_Imagen"), "guardarimagen");
        assert_eq!(squashed("guardarImagen"), "guardarimagen");
        assert_eq!(tokenize("guardar imagen"), vec!["guardar", "imagen"]);
        assert_eq!(tokenize("guardarImagen"), vec!["guardar", "imagen"]);
        assert_eq!(tokenize("guardar_imagen"), vec!["guardar", "imagen"]);
        assert_eq!(tokenize("Guardar IMAGEN"), vec!["guardar", "imagen"]);
        assert_eq!(tokenize("cache-update"), vec!["cache", "update"]);
        assert_eq!(tokenize("HTTPServer"), vec!["http", "server"]);
        assert_eq!(tokenize("utf8Encoder"), vec!["utf", "8", "encoder"]);
        assert_eq!(tokenize("api api"), vec!["api"]);
        assert!(tokenize("¿?¡!...").is_empty());
    }

    // --- locate ------------------------------------------------------------------

    #[test]
    fn locate_ranks_strong_matches_first_and_searches_all_graph_fields() {
        let symbols = [
            ("src/cache.rs", 3, "update_cache", "function", "rust"),
            ("src/hidden.ts", 1, "sinNodo", "function", "typescript"),
        ];
        let (dir, conn, path) = seed();
        seed_symbols(&conn, &path, &symbols);

        // Consulta por id exacto del nodo: el componente va primero.
        let report = locate_report(&conn, &path, "cache");
        assert!(!report.results.is_empty());
        assert_eq!(report.results[0].result_type, "component");
        assert_eq!(report.results[0].id.as_deref(), Some("cache"));
        assert!(report.symbol_index_available);

        // El resumen del nodo también es buscable.
        let report = locate_report(&conn, &path, "índice de imágenes");
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "component" && r.id.as_deref() == Some("cache")),
            "{report:?}"
        );

        // Grupos por etiqueta con acentos.
        let report = locate_report(&conn, &path, "nucleo");
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "group" && r.id.as_deref() == Some("core")),
            "{report:?}"
        );

        // Relaciones por etiqueta y evidencia.
        let report = locate_report(&conn, &path, "consulta");
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "relationship"
                    && r.from.as_deref() == Some("api")
                    && r.evidence_path.as_deref() == Some("src/api.rs")),
            "{report:?}"
        );
        let _ = dir;
    }

    fn seed_symbols(
        conn: &Connection,
        project_path: &str,
        symbols: &[(&str, i64, &str, &str, &str)],
    ) {
        let hash = cache::get_diagram(conn, project_path)
            .unwrap()
            .unwrap()
            .content_hash
            .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO symbol_index_meta VALUES (?1, ?2, ?3)",
            params![project_path, symbol_index::SCHEMA_VERSION, hash],
        )
        .unwrap();
        for (path, line, name, kind, language) in symbols {
            conn.execute(
                "INSERT OR IGNORE INTO symbol_index \
                 (project_path, path, line, name, kind, language) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![project_path, path, line, name, kind, language],
            )
            .unwrap();
        }
    }

    fn locate_report(conn: &Connection, path: &str, query: &str) -> LocateReport {
        let output = locate(conn, path, query, "json", DEFAULT_LOCATE_LIMIT, false).unwrap();
        serde_json::from_str(&output).unwrap()
    }

    #[test]
    fn locate_matches_spanish_multiword_snake_and_camel() {
        let (dir, conn, path) = seed();
        seed_symbols(
            &conn,
            &path,
            &[
                ("src/img.rs", 12, "guardar_imagen", "function", "rust"),
                ("src/img.rs", 30, "guardarImagen", "function", "typescript"),
                ("src/ui.py", 5, "ÍndiceDeCaché", "class", "python"),
            ],
        );
        for query in [
            "guardar imagen",
            "Guardar Imagen",
            "guardar_imagen",
            "GUARDAR IMAGEN",
        ] {
            let report = locate_report(&conn, &path, query);
            let names: Vec<&str> = report
                .results
                .iter()
                .filter(|r| r.result_type == "symbol")
                .map(|r| r.id.as_deref().unwrap_or_default())
                .collect();
            assert!(
                names.contains(&"guardar_imagen") && names.contains(&"guardarImagen"),
                "consulta «{query}»: {names:?}"
            );
        }
        let report = locate_report(&conn, &path, "indice de cache");
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "symbol" && r.id.as_deref() == Some("ÍndiceDeCaché")),
            "{report:?}"
        );
        // La coincidencia exacta puntuá más que una subcadena parcial.
        let report = locate_report(&conn, &path, "guardar_imagen");
        let first_symbol = report
            .results
            .iter()
            .find(|r| r.result_type == "symbol")
            .unwrap();
        assert_eq!(first_symbol.id.as_deref(), Some("guardar_imagen"));
        assert!(first_symbol.score >= 200 * WEIGHT_NAME);
        let _ = dir;
    }

    #[test]
    fn locate_includes_files_outside_the_graph_and_limits_output() {
        let (dir, conn, path) = seed();
        seed_symbols(
            &conn,
            &path,
            &[
                ("src/hidden.ts", 1, "sinNodo", "function", "typescript"),
                ("src/other1.rs", 1, "buscar", "function", "rust"),
                ("src/other2.rs", 1, "buscar", "function", "rust"),
                ("src/other3.rs", 1, "buscar", "function", "rust"),
            ],
        );
        let report = locate_report(&conn, &path, "sinNodo");
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "symbol" && r.path.as_deref() == Some("src/hidden.ts")),
            "los archivos sin nodo en el grafo deben aparecer: {report:?}"
        );
        let limited = locate(&conn, &path, "buscar", "json", 2, false).unwrap();
        let limited: LocateReport = serde_json::from_str(&limited).unwrap();
        assert_eq!(limited.returned, 2);
        assert_eq!(limited.total_matches, 3);
        assert!(limited.truncated);
        let bounded = locate(&conn, &path, "buscar", "json", MAX_LOCATE_LIMIT + 50, false).unwrap();
        let bounded: LocateReport = serde_json::from_str(&bounded).unwrap();
        assert_eq!(bounded.limit, MAX_LOCATE_LIMIT);
        let _ = dir;
    }

    #[test]
    fn locate_markdown_format_and_determinism() {
        let (dir, conn, path) = seed();
        seed_symbols(
            &conn,
            &path,
            &[("src/cache.rs", 3, "update_cache", "function", "rust")],
        );
        let markdown = locate(
            &conn,
            &path,
            "update cache",
            "markdown",
            DEFAULT_LOCATE_LIMIT,
            false,
        )
        .unwrap();
        assert!(markdown.contains("# Locate: «update cache»"), "{markdown}");
        assert!(
            markdown.contains("Símbolo: `update_cache` — function (rust)"),
            "{markdown}"
        );
        assert!(markdown.contains("- Ruta: `src/cache.rs:3`"), "{markdown}");
        assert!(markdown.contains("- Razones:"), "{markdown}");
        assert!(markdown.contains("coincidencia exacta"), "{markdown}");
        // Determinista: dos llamadas devuelven exactamente lo mismo.
        let again = locate(
            &conn,
            &path,
            "update cache",
            "markdown",
            DEFAULT_LOCATE_LIMIT,
            false,
        )
        .unwrap();
        assert_eq!(markdown, again);
        let default_format =
            locate(&conn, &path, "update cache", "", DEFAULT_LOCATE_LIMIT, false).unwrap();
        assert_eq!(markdown, default_format);
        let _ = dir;
    }

    #[test]
    fn locate_validates_inputs_and_reports_empty_results() {
        let (dir, conn, path) = seed();
        assert!(locate(&conn, &path, "   ", "json", 10, false).is_err());
        assert!(locate(&conn, &path, "¿?", "json", 10, false).is_err());
        assert!(locate(&conn, &path, "x", "yaml", 10, false).is_err());
        let empty = locate_report(&conn, &path, "zzz_inexistente_zzz");
        assert_eq!(empty.total_matches, 0);
        assert!(empty.results.is_empty());
        let markdown = locate(&conn, &path, "zzz_inexistente_zzz", "markdown", 10, false).unwrap();
        assert!(markdown.contains("Sin coincidencias"), "{markdown}");
        assert!(locate(&conn, "/sin/proyecto", "x", "json", 10, false).is_err());
        let _ = dir;
    }

    #[test]
    fn locate_tolerates_databases_without_symbol_tables() {
        let (dir, conn, path) = seed();
        conn.execute_batch(
            "DROP TABLE symbol_index; DROP TABLE symbol_index_files; DROP TABLE symbol_index_meta;",
        )
        .unwrap();
        let report = locate_report(&conn, &path, "cache");
        assert!(!report.symbol_index_available);
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "component" && r.id.as_deref() == Some("cache")),
            "sin tablas de símbolos el grafo sigue siendo buscable: {report:?}"
        );
        let markdown = locate(&conn, &path, "cache", "markdown", 10, false).unwrap();
        assert!(
            markdown.contains("Índice de símbolos: no disponible"),
            "{markdown}"
        );
        // La consulta no recrea las tablas.
        let exists: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'symbol_index')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 0);
        let _ = dir;
    }

    #[test]
    fn locate_accepts_project_subdirectories() {
        let (dir, conn, path) = seed();
        let sub = std::path::Path::new(&path).join("src");
        let sub = sub.to_string_lossy().into_owned();
        let report = locate_report(&conn, &sub, "cache");
        assert!(report
            .results
            .iter()
            .any(|r| r.result_type == "component" && r.id.as_deref() == Some("cache")));
        let _ = dir;
    }

    #[test]
    fn locate_checks_project_snapshot_and_prioritizes_related_words() {
        let (_dir, conn, path) = seed();
        assert!(!locate_report(&conn, &path, "export").symbol_index_available);
        seed_symbols(
            &conn,
            &path,
            &[
                ("a.rs", 1, "png_test", "function", "rust"),
                ("z.tsx", 2, "exportPng", "function", "typescript"),
            ],
        );
        assert_eq!(
            locate_report(&conn, &path, "Exportar PNG").results[0].title,
            "exportPng"
        );
        conn.execute("UPDATE symbol_index_meta SET content_hash='other'", [])
            .unwrap();
        let result = locate_report(&conn, &path, "exportPng");
        assert!(!result.symbol_index_available && result.results.is_empty());
        assert!(locate(&conn, &path, &"a".repeat(513), "json", 1, false).is_err());
    }

    // --- Frescura estructurada ---------------------------------------------------

    #[test]
    fn locate_reports_structured_freshness_and_never_claims_absence() {
        let (dir, conn, path) = seed();
        let project = std::path::Path::new(&path);

        // Fresca: sin aviso, con generación disponible.
        let report = locate_report(&conn, &path, "cache");
        assert_eq!(report.cache_status, "fresh");
        assert!(!report.baseline_required);
        assert_eq!(report.warning, None);
        // El fixture guarda una generación sin filas de snapshot: el diff
        // cuenta los archivos actuales como añadidos.
        assert_eq!(report.changed_files, 3);
        let markdown = locate(&conn, &path, "cache", "markdown", 10, false).unwrap();
        assert!(
            markdown.contains("- Caché: fresh (al día con el código actual)"),
            "{markdown}"
        );

        // Legacy sin snapshot: fresca pero con línea base pendiente, invisible
        // en el `warning` y visible en `baseline_required`.
        conn.execute("DELETE FROM cache_generations", []).unwrap();
        let report = locate_report(&conn, &path, "cache");
        assert_eq!(report.cache_status, "fresh");
        assert!(report.baseline_required);
        assert_eq!(report.warning, None);
        assert_eq!(report.changed_files, 0);
        let markdown = locate(&conn, &path, "cache", "markdown", 10, false).unwrap();
        assert!(markdown.contains("Línea base pendiente"), "{markdown}");

        // Stale sin snapshot: el aviso conserva el texto legacy.
        write(
            &project.join("src/cache.rs"),
            "pub fn update_cache() {}\n// editado en vivo\n",
        );
        let report = locate_report(&conn, &path, "cache");
        assert_eq!(report.cache_status, "stale");
        assert!(report.baseline_required);
        assert_eq!(report.changed_files, 0);
        assert!(report
            .warning
            .as_deref()
            .unwrap_or_default()
            .contains("sin snapshot"));
        let markdown = locate(&conn, &path, "cache", "markdown", 10, false).unwrap();
        assert!(
            markdown.contains("- Caché: stale (código cambiado desde la generación guardada"),
            "{markdown}"
        );

        // Proyecto borrado: el escaneo falla, pero locate sigue sirviendo la
        // caché con estado `unknown` en lugar de un error o un falso vacío.
        std::fs::remove_dir_all(project).unwrap();
        let report = locate_report(&conn, &path, "cache");
        assert_eq!(report.cache_status, "unknown");
        assert!(
            report
                .warning
                .as_deref()
                .unwrap_or_default()
                .contains("No se pudo comprobar")
        );
        assert!(
            report
                .results
                .iter()
                .any(|r| r.result_type == "component" && r.id.as_deref() == Some("cache")),
            "con frescura unknown la caché sigue respondiendo: {report:?}"
        );
        let markdown = locate(&conn, &path, "cache", "markdown", 10, false).unwrap();
        assert!(
            markdown.contains("- Caché: unknown (no se pudo comprobar la frescura)"),
            "{markdown}"
        );
        let _ = dir;
    }

    #[test]
    fn locate_empty_results_say_unmapped_with_live_hint() {
        let (dir, conn, path) = seed();
        let markdown = locate(&conn, &path, "zzz_inexistente_zzz", "markdown", 10, false).unwrap();
        assert!(
            markdown.contains("Sin coincidencias en la caché (no mapeado)."),
            "{markdown}"
        );
        assert!(
            markdown.contains("«No mapeado» no significa «no existe»"),
            "{markdown}"
        );
        assert!(markdown.contains("actualiza la caché"), "{markdown}");
        let _ = dir;
    }

    // --- Verificación por resultado ----------------------------------------------

    fn symbol_of<'a>(report: &'a LocateReport, id: &str) -> &'a LocateResult {
        report
            .results
            .iter()
            .find(|r| r.result_type == "symbol" && r.id.as_deref() == Some(id))
            .unwrap_or_else(|| panic!("falta el símbolo {id}: {report:?}"))
    }

    #[test]
    fn locate_verifies_returned_symbols_against_live_files() {
        let (dir, conn, path) = seed();
        let project = std::path::Path::new(&path);
        seed_symbols(
            &conn,
            &path,
            &[
                ("src/api.rs", 1, "api", "function", "rust"),
                ("src/cache.rs", 1, "update_cache", "function", "rust"),
                ("src/fantasma.rs", 1, "fantasma", "function", "rust"),
                ("src/grande.rs", 1, "grande", "function", "rust"),
                ("src/binario.rs", 1, "binaria", "function", "rust"),
            ],
        );
        // El índice puede apuntar a un archivo binario: la verificación no
        // puede leerlo como texto.
        std::fs::write(project.join("src/binario.rs"), b"\x00fn binaria").unwrap();
        // El archivo existe pero supera el tope de lectura de la verificación.
        std::fs::write(
            project.join("src/grande.rs"),
            format!("fn grande() {{}}\n{}", "x".repeat(1024 * 1024)),
        )
        .unwrap();
        let db = dir.path().join("cache.db");
        let before = std::fs::read(&db).unwrap();

        // Vigente: la línea viva contiene el nombre del símbolo.
        let report = locate_report(&conn, &path, "api");
        let verified = symbol_of(&report, "api");
        assert_eq!(verified.source, "cache");
        assert_eq!(verified.verification, "verified");
        assert!(verified.verification_reason.is_none());

        // Nunca existió en el proyecto: missing_file.
        let report = locate_report(&conn, &path, "fantasma");
        let missing = symbol_of(&report, "fantasma");
        assert_eq!(missing.verification, "missing_file");
        assert!(missing
            .verification_reason
            .as_deref()
            .unwrap_or_default()
            .contains("ya no existe"));

        // Binario: no se puede leer como texto.
        let report = locate_report(&conn, &path, "binaria");
        let binary = symbol_of(&report, "binaria");
        assert_eq!(binary.verification, "unverified");
        assert!(binary
            .verification_reason
            .as_deref()
            .unwrap_or_default()
            .contains("archivo de texto legible"));

        // Existe pero no se puede abrir bajo el tope: unverified, no missing.
        let report = locate_report(&conn, &path, "grande");
        let grande = symbol_of(&report, "grande");
        assert_eq!(grande.verification, "unverified");
        assert!(grande
            .verification_reason
            .as_deref()
            .unwrap_or_default()
            .contains("no se pudo abrir"));

        // Modificado tras cachear: la línea ya no define el símbolo.
        write(&project.join("src/cache.rs"), "// comentario nuevo\n");
        let report = locate_report(&conn, &path, "update_cache");
        let stale = symbol_of(&report, "update_cache");
        assert_eq!(stale.verification, "stale_line");
        assert!(stale
            .verification_reason
            .as_deref()
            .unwrap_or_default()
            .contains("ya no contiene"));

        // Los resultados del grafo quedan unverified con razón legible.
        let report = locate_report(&conn, &path, "nucleo");
        let group = report
            .results
            .iter()
            .find(|r| r.result_type == "group")
            .unwrap();
        assert_eq!(group.source, "cache");
        assert_eq!(group.verification, "unverified");
        assert!(group.verification_reason.is_some());

        // El markdown muestra la verificación de cada símbolo.
        let markdown = locate(&conn, &path, "update_cache", "markdown", 10, false).unwrap();
        assert!(markdown.contains("- Verificación: stale_line"), "{markdown}");
        assert!(markdown.contains("ya no contiene"), "{markdown}");
        let fresh_markdown = locate(&conn, &path, "fantasma", "markdown", 10, false).unwrap();
        assert!(
            fresh_markdown.contains("- Verificación: missing_file"),
            "{fresh_markdown}"
        );

        // La verificación jamás escribe la base.
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let _ = dir;
    }

    #[test]
    fn locate_verification_survives_a_deleted_project_root() {
        let (dir, conn, path) = seed();
        seed_symbols(
            &conn,
            &path,
            &[("src/api.rs", 1, "api", "function", "rust")],
        );
        std::fs::remove_dir_all(std::path::Path::new(&path)).unwrap();
        // Sin raíz no hay verificación posible, pero locate sigue sirviendo
        // la caché: nunca afirma ausencia por no poder comprobar.
        let report = locate_report(&conn, &path, "api");
        let symbol = report
            .results
            .iter()
            .find(|r| r.result_type == "symbol")
            .unwrap();
        assert_eq!(symbol.verification, "unverified");
        assert!(symbol
            .verification_reason
            .as_deref()
            .unwrap_or_default()
            .contains("no se pudo abrir la raíz"));
        assert_eq!(report.cache_status, "unknown");
        let _ = dir;
    }

    // --- Fallback vivo acotado ----------------------------------------------------

    fn report_with_live(
        conn: &Connection,
        path: &str,
        query: &str,
        live: bool,
    ) -> LocateReport {
        let output = locate(conn, path, query, "json", DEFAULT_LOCATE_LIMIT, live).unwrap();
        serde_json::from_str(&output).unwrap()
    }

    #[test]
    fn locate_live_fallback_finds_symbols_missing_from_the_stale_cache() {
        let (dir, conn, path) = seed();
        seed_symbols(
            &conn,
            &path,
            &[("src/api.rs", 1, "api", "function", "rust")],
        );
        // Símbolo nuevo que solo existe en el código vivo.
        write(
            &std::path::Path::new(&path).join("src/nuevo.rs"),
            "pub fn exportar_png(ruta: String) -> String {\n    ruta\n}\n",
        );
        let db = dir.path().join("cache.db");
        let before = std::fs::read(&db).unwrap();

        // Gate: sin fallback, el símbolo nuevo es invisible (no mapeado).
        let cached_only = report_with_live(&conn, &path, "exportar_png", false);
        assert_eq!(cached_only.total_matches, 0);
        assert!(!cached_only.live_fallback);

        // Ópt-in: el fallback lo encuentra marcado live/verified.
        let live = report_with_live(&conn, &path, "exportar_png", true);
        assert!(live.live_fallback);
        let found = live
            .results
            .iter()
            .find(|r| r.id.as_deref() == Some("exportar_png"))
            .unwrap_or_else(|| panic!("falta exportar_png: {live:?}"));
        assert_eq!(found.source, "live");
        assert_eq!(found.verification, "verified");
        assert!(found.verification_reason.is_none());
        assert_eq!(found.path.as_deref(), Some("src/nuevo.rs"));
        assert_eq!(found.line, Some(1));

        // El markdown anuncia la búsqueda en vivo y muestra el símbolo.
        let markdown = locate(&conn, &path, "exportar_png", "markdown", 10, true).unwrap();
        assert!(
            markdown.contains("Búsqueda en vivo: activada"),
            "{markdown}"
        );
        assert!(markdown.contains("Símbolo: `exportar_png`"), "{markdown}");

        // Un símbolo que ya está en la caché no se duplica.
        let merged = report_with_live(&conn, &path, "api", true);
        let api_symbols: Vec<&LocateResult> = merged
            .results
            .iter()
            .filter(|r| r.result_type == "symbol" && r.id.as_deref() == Some("api"))
            .collect();
        assert_eq!(api_symbols.len(), 1, "{merged:?}");
        assert_eq!(api_symbols[0].source, "cache");

        // El fallback jamás escribe la base.
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let _ = dir;
    }

    #[test]
    fn locate_live_fallback_works_without_symbol_tables() {
        let (dir, conn, path) = seed();
        conn.execute_batch(
            "DROP TABLE symbol_index; DROP TABLE symbol_index_files; DROP TABLE symbol_index_meta;",
        )
        .unwrap();
        write(
            &std::path::Path::new(&path).join("src/nuevo.rs"),
            "pub fn exportar_png() {}\n",
        );
        // Sin índice (legacy), el fallback vivo sigue encontrando símbolos.
        let report = report_with_live(&conn, &path, "exportar_png", true);
        assert!(!report.symbol_index_available);
        let found = report
            .results
            .iter()
            .find(|r| r.id.as_deref() == Some("exportar_png"))
            .unwrap_or_else(|| panic!("falta exportar_png: {report:?}"));
        assert_eq!(found.source, "live");
        assert_eq!(found.verification, "verified");
        let _ = dir;
    }

    // --- Cobertura y priorización del escaneo vivo ---------------------------

    /// Muchos archivos candidatos con la ruta afin superan el tope de
    /// archivos del escaneo vivo: el informe debe declarar el truncado con
    /// los contadores exactos y avisar en `warning` y markdown.
    #[test]
    fn locate_live_reports_scan_truncation_by_file_cap() {
        let (dir, conn, path) = seed();
        let project = std::path::Path::new(&path);
        const EXTRA: usize = MAX_LIVE_FALLBACK_FILES + 10;
        for index in 0..EXTRA {
            write(
                &project.join(format!("a_test_{index:03}.py")),
                &format!("def caso_{index:03}():\n    return {index}\n"),
            );
        }
        let db = dir.path().join("cache.db");
        let before = std::fs::read(&db).unwrap();

        let report = report_with_live(&conn, &path, "test", true);
        assert_eq!(report.live_scan_truncated, Some(true));
        assert_eq!(report.live_files_scanned, Some(MAX_LIVE_FALLBACK_FILES));
        // Cola completa: los EXTRA archivos con afinidad más los 3 del
        // fixture; sin leer quedan los que el tope dejó fuera.
        let queue_left = EXTRA + 3 - MAX_LIVE_FALLBACK_FILES;
        assert_eq!(report.live_files_skipped, Some(queue_left));
        assert!(report.live_files_skipped.is_some_and(|skipped| skipped > 0));
        assert!(
            report
                .warning
                .as_deref()
                .unwrap_or_default()
                .contains("Búsqueda en vivo truncada"),
            "el warning debe declarar el truncado: {:?}",
            report.warning
        );
        assert!(
            report
                .warning
                .as_deref()
                .unwrap_or_default()
                .contains("no son exhaustivos"),
            "{:?}",
            report.warning
        );

        // El markdown avisa el truncado con los contadores.
        let markdown = locate(&conn, &path, "test", "markdown", 10, true).unwrap();
        assert!(
            markdown.contains("Búsqueda en vivo: truncada por los topes de alcance"),
            "{markdown}"
        );
        assert!(
            markdown.contains(&format!(
                "({MAX_LIVE_FALLBACK_FILES} archivos leídos, {queue_left} omitidos)"
            )),
            "{markdown}"
        );

        // El escaneo truncado jamás escribe la base.
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let _ = dir;
    }

    /// El tope de bytes totales también trunca el escaneo y se reporta igual.
    #[test]
    fn locate_live_reports_scan_truncation_by_byte_cap() {
        let (dir, conn, path) = seed();
        let project = std::path::Path::new(&path);
        let file_bytes = symbol_index::MAX_SYMBOL_FILE_BYTES as usize;
        // Cada archivo mide exactamente el tope por archivo: cuatro lecturas
        // agotan el tope total de bytes y el quinto queda sin leer.
        let padding = format!("// {}\n", "x".repeat(file_bytes - 4));
        for index in 1..=5 {
            write(&project.join(format!("big_{index:02}.rs")), &padding);
        }
        let report = report_with_live(&conn, &path, "big", true);
        assert_eq!(report.live_scan_truncated, Some(true));
        // Cuatro archivos de 1 MiB agotan los 4 MiB de lectura total.
        assert_eq!(report.live_files_scanned, Some(4));
        assert_eq!(report.live_files_skipped, Some(4));
        assert!(report
            .warning
            .as_deref()
            .unwrap_or_default()
            .contains("Búsqueda en vivo truncada"));
        let _ = dir;
    }

    /// El tier de cambiados lee primero un archivo nuevo en posición
    /// alfabética tardía aunque 210 archivos con afinidad de ruta (`a_test_*`)
    /// ordenen antes; sin `--live` los campos de cobertura no se serializan.
    #[test]
    fn locate_live_prioritizes_changed_files_over_path_order() {
        let (dir, conn, path) = seed();
        let project = std::path::Path::new(&path);
        const CROWD: usize = MAX_LIVE_FALLBACK_FILES + 10;
        for index in 0..CROWD {
            write(
                &project.join(format!("a_test_{index:03}.py")),
                &format!("def caso_{index:03}():\n    return {index}\n"),
            );
        }
        // Snapshot de línea base con todos los archivos actuales: los
        // `a_test_*` quedan sin cambios y solo lo nuevo es tier 1.
        let snapshot = crate::scanner::compute_tree_hash_and_scan(&project).unwrap();
        for file in &snapshot.files {
            conn.execute(
                "INSERT OR REPLACE INTO cache_snapshots \
                 (project_path,generation,path,size,mtime_ns,content_hash) \
                 VALUES (?1,1,?2,?3,?4,?5)",
                params![path, file.path, file.size as i64, file.mtime_ns, file.content_hash],
            )
            .unwrap();
        }
        // Archivo nuevo en posición alfabética tardía: solo existe en vivo.
        write(
            &project.join("z_new_results.py"),
            "def results_aggregate():\n    return []\n",
        );
        let db = dir.path().join("cache.db");
        let before = std::fs::read(&db).unwrap();

        // Sin --live: sin campos de cobertura en el JSON y el símbolo
        // nuevo sigue invisible (no mapeado).
        let gate = report_with_live(&conn, &path, "test results", false);
        assert_eq!(gate.total_matches, 0);
        assert_eq!(gate.live_scan_truncated, None);
        assert_eq!(gate.live_files_scanned, None);
        assert_eq!(gate.live_files_skipped, None);
        let gate_json = locate(&conn, &path, "test results", "json", 10, false).unwrap();
        let gate_value: serde_json::Value = serde_json::from_str(&gate_json).unwrap();
        assert!(gate_value.get("liveScanTruncated").is_none());
        assert!(gate_value.get("liveFilesScanned").is_none());
        assert!(gate_value.get("liveFilesSkipped").is_none());

        // Con --live: el diff del snapshot cuenta solo el archivo nuevo y el
        // escaneo lo lee antes que los CROWD `a_test_*` con afinidad.
        let live = report_with_live(&conn, &path, "test results", true);
        assert_eq!(live.changed_files, 1);
        let found = live
            .results
            .iter()
            .find(|r| r.id.as_deref() == Some("results_aggregate"))
            .unwrap_or_else(|| panic!("falta results_aggregate: {live:?}"));
        assert_eq!(found.source, "live");
        assert_eq!(found.verification, "verified");
        assert!(found.verification_reason.is_none());
        assert_eq!(found.path.as_deref(), Some("z_new_results.py"));
        assert_eq!(found.line, Some(1));
        // Los a_test_* consumen el resto del tope: el escaneo se trunca.
        assert_eq!(live.live_scan_truncated, Some(true));
        assert_eq!(live.live_files_scanned, Some(MAX_LIVE_FALLBACK_FILES));
        assert!(live.live_files_skipped.is_some_and(|skipped| skipped > 0));

        // La consulta priorizada jamás escribe la base.
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let _ = dir;
    }
}
