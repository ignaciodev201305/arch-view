use serde::{Deserialize, Serialize};

fn default_provider() -> String {
    "mistral".to_string()
}

fn default_model() -> String {
    "mistral-large-latest".to_string()
}

fn default_editor_cmd() -> String {
    "code".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub root_dir: String,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_editor_cmd")]
    pub editor_cmd: String,
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default)]
    pub api_key_last4: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mistral_api_key: Option<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            root_dir: String::new(),
            provider: default_provider(),
            model: default_model(),
            editor_cmd: default_editor_cmd(),
            has_api_key: false,
            api_key_last4: None,
            mistral_api_key: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CacheStatus {
    Fresh,
    Stale,
    None,
}

impl Default for CacheStatus {
    fn default() -> Self {
        CacheStatus::None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub name: String,
    pub path: String,
    pub cache_status: CacheStatus,
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
    /// Nanoseconds since Unix epoch. The content hash is authoritative when
    /// comparing snapshots; mtime also protects optimistic write reviews.
    #[serde(default)]
    pub mtime_ns: i64,
    #[serde(default)]
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScan {
    pub project_path: String,
    pub project_name: String,
    pub tree_hash: String,
    /// Content-only fingerprint: mtime-only touches do not stale a cache.
    #[serde(default)]
    pub content_hash: String,
    /// Review fingerprint including precise mtimes, used for safe writes.
    #[serde(default)]
    pub scan_hash: String,
    pub files: Vec<FileEntry>,
    pub readme: Option<String>,
    pub readme_path: Option<String>,
    pub excluded_sensitive_count: usize,
    pub total_files_scanned: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheReview {
    #[serde(default)]
    pub base_generation: Option<i64>,
    #[serde(default)]
    pub base_updated_at: Option<i64>,
    #[serde(default)]
    pub base_tree_hash: Option<String>,
    #[serde(default)]
    pub base_graph_hash: Option<String>,
    #[serde(default)]
    pub expected_artifacts_hash: Option<String>,
    #[serde(default)]
    pub expected_tree_hash: Option<String>,
    #[serde(default)]
    pub expected_content_hash: Option<String>,
    #[serde(default)]
    pub expected_scan_hash: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedDiagram {
    pub project_path: String,
    pub tree_hash: String,
    pub model: String,
    pub explanation: String,
    pub graph_json: String,
    pub mermaid_code: String,
    pub source_paths_json: String,
    pub updated_at: i64,
    /// Present when this row has a maintenance snapshot. Legacy rows return
    /// `None` and remain readable without migrating the database on reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan_hash: Option<String>,
    /// Base row captured before desktop/agent analysis (not serialized into
    /// the legacy diagrams_cache table; used by the shared safe save path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_tree_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_graph_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_artifacts_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheGeneration {
    pub project_path: String,
    pub generation: i64,
    pub tree_hash: String,
    pub content_hash: String,
    pub scan_hash: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceFlowRecord {
    pub project_path: String,
    pub flow_key: String,
    pub query: String,
    pub tree_hash: String,
    pub model: String,
    pub sequence_json: String,
    pub mermaid_code: String,
    pub updated_at: i64,
    /// Selective invalidation maintained by cache updates. Legacy caches use
    /// tree-hash comparison in the frontend when this flag is unavailable.
    #[serde(default)]
    pub invalidated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubsystemWiki {
    pub project_path: String,
    pub group_id: String,
    pub tree_hash: String,
    pub model: String,
    pub markdown: String,
    pub graph_json: String,
    pub mermaid_code: String,
    pub updated_at: i64,
    #[serde(default)]
    pub invalidated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchHit {
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRecord {
    pub id: i64,
    pub project_path: String,
    pub role: String,
    pub content: String,
    pub trace_json: Option<String>,
    pub created_at: i64,
    // Generación de la conversación a la que pertenece el mensaje. Las filas
    // anteriores a la migración se tratan como generación 0.
    #[serde(default)]
    pub conversation_generation: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMemoryRecord {
    pub project_path: String,
    pub summary: String,
    pub summarized_until_id: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub conversation_generation: i64,
}

/// Registro sanitizado de un fallo tipado de turno del chat. Por diseño no
/// tiene campos para prompts, respuestas del proveedor ni secretos: solo
/// metadatos de diagnóstico (clase, forma del contenido, rutas y conteos).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFailureRecord {
    #[serde(default)]
    pub id: i64,
    pub project_path: String,
    pub kind: String,
    pub outcome: Option<String>,
    pub model: String,
    pub provider: Option<String>,
    pub content_shape: Option<String>,
    pub reasoning_present: bool,
    pub finish_reason: Option<String>,
    pub attempts_count: i64,
    #[serde(default)]
    pub files_read: Vec<String>,
    pub total_tokens: i64,
    pub created_at: i64,
}

/// Estado completo del chat de un proyecto en una sola lectura: la generación
/// vigente y los mensajes y memoria que pertenecen a esa misma generación.
/// El frontend lo adopta tal cual, sin combinar respuestas de lecturas
/// separadas que podrían cruzar un borrado intermedio.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStateRecord {
    pub generation: i64,
    pub messages: Vec<ChatMessageRecord>,
    pub memory: Option<ChatMemoryRecord>,
}
