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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScan {
    pub project_path: String,
    pub project_name: String,
    pub tree_hash: String,
    pub files: Vec<FileEntry>,
    pub readme: Option<String>,
    pub readme_path: Option<String>,
    pub excluded_sensitive_count: usize,
    pub total_files_scanned: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
