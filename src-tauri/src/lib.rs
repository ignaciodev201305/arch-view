pub mod arch_query;
pub mod cache;
pub mod cache_maintenance;
pub mod files;
pub mod locate;
pub mod mcp;
pub mod models;
pub mod scanner;
mod symbol_extract;
mod symbol_index;

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

use tauri::State;

use cache::DbState;
use cache_maintenance::{
    CacheDiffReport, CacheOperation, CacheStatusReport, SaveRequest, ValidationReport,
};
use models::{
    AppConfig, CachedDiagram, ChatFailureRecord, ChatMemoryRecord, ChatMessageRecord,
    ChatStateRecord, CodeSearchHit, ProjectScan, ProjectSummary, SequenceFlowRecord, SubsystemWiki,
};

fn lock_conn<'a>(
    state: &'a State<'a, DbState>,
) -> Result<std::sync::MutexGuard<'a, rusqlite::Connection>, String> {
    state
        .conn
        .lock()
        .map_err(|_| "estado de base de datos envenenado".to_string())
}

#[tauri::command]
fn config_get(state: State<'_, DbState>) -> Result<AppConfig, String> {
    let conn = lock_conn(&state)?;
    cache::get_config(&conn, &state.secret_path)
}

#[tauri::command]
fn config_set(state: State<'_, DbState>, config: AppConfig) -> Result<AppConfig, String> {
    let conn = lock_conn(&state)?;
    cache::set_config(&conn, &state.secret_path, &config)
}

/// Resuelve el proveedor efectivo: el solicitado manda; sin solicitud (o con
/// una vacía) se usa el configurado, normalizado a uno de los dos soportados.
/// Un proveedor explícito desconocido es error, nunca un desvío silencioso.
fn resolve_provider(requested: Option<&str>, configured: &str) -> Result<String, String> {
    match requested.map(str::trim) {
        Some("mistral") => Ok("mistral".to_string()),
        Some("openrouter") => Ok("openrouter".to_string()),
        Some("") | None => Ok(normalize_configured_provider(configured)),
        Some(other) => Err(format!("Proveedor no soportado: {other}")),
    }
}

fn normalize_configured_provider(configured: &str) -> String {
    if configured == "openrouter" {
        "openrouter".to_string()
    } else {
        "mistral".to_string()
    }
}

fn provider_endpoint(provider: &str) -> &'static str {
    if provider == "openrouter" {
        "https://openrouter.ai/api/v1/chat/completions"
    } else {
        "https://api.mistral.ai/v1/chat/completions"
    }
}

const MAX_CHAT_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHAT_MAX_TOKENS: u64 = 32_768;
const MAX_MODELS_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PNG_BASE64_BYTES: usize = 24 * 1024 * 1024;
const MAX_PNG_DECODED_BYTES: usize = 16 * 1024 * 1024;

fn build_http_agent(read_secs: u64, total_secs: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(read_secs))
        .timeout(std::time::Duration::from_secs(total_secs))
        .build()
}

fn read_bounded_json(resp: ureq::Response, max_bytes: u64) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let limit = max_bytes.saturating_add(1);
    let mut buf = Vec::new();
    resp.into_reader()
        .take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Error leyendo respuesta JSON: {e}"))?;
    if buf.len() as u64 > max_bytes {
        return Err(format!(
            "La respuesta del proveedor supera el límite permitido de {max_bytes} bytes"
        ));
    }
    serde_json::from_slice(&buf).map_err(|e| format!("JSON inválido del proveedor: {e}"))
}

#[tauri::command]
async fn mistral_chat(
    body: serde_json::Value,
    provider: Option<String>,
    state: State<'_, DbState>,
) -> Result<serde_json::Value, String> {
    // Validar forma y tamaño del payload antes de adjuntar la credencial.
    let obj = body
        .as_object()
        .ok_or_else(|| "El cuerpo de la solicitud debe ser un objeto JSON".to_string())?;
    let serialized_len = serde_json::to_vec(&body)
        .map_err(|e| format!("Payload JSON inválido: {e}"))?
        .len();
    if serialized_len > MAX_CHAT_BODY_BYTES {
        return Err(format!(
            "El cuerpo de la solicitud supera el límite de {MAX_CHAT_BODY_BYTES} bytes"
        ));
    }
    let req_model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| "La solicitud debe especificar un modelo válido".to_string())?;
    if let Some(max_tok) = obj.get("max_tokens").and_then(|v| v.as_u64()) {
        if max_tok == 0 || max_tok > MAX_CHAT_MAX_TOKENS {
            return Err(format!(
                "max_tokens fuera de rango permitido (1..={MAX_CHAT_MAX_TOKENS})"
            ));
        }
    }

    // El proveedor explícito de la solicitud aprobada manda y se usa su clave
    // (secret_path_for_provider). Solo sin proveedor se lee la configuración,
    // por compatibilidad con llamantes internos que aún no lo pasan.
    let (configured_provider, configured_model) = {
        let conn = state.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let cfg = cache::get_config(&conn, &state.secret_path)?;
        (cfg.provider, cfg.model)
    };
    let provider = match provider.as_deref().map(str::trim) {
        Some(p) if !p.is_empty() => resolve_provider(Some(p), "mistral")?,
        _ => resolve_provider(None, &configured_provider)?,
    };
    if normalize_configured_provider(&configured_provider) == provider
        && !configured_model.trim().is_empty()
        && req_model != configured_model.trim()
    {
        return Err(format!(
            "El modelo solicitado ({req_model}) no coincide con el modelo configurado ({})",
            configured_model.trim()
        ));
    }

    let secret_path = cache::secret_path_for_provider(&state.secret_path, &provider);
    let key = cache::read_api_key(&secret_path)?
        .ok_or_else(|| format!("Falta la API key de {provider}. Configúrala en Ajustes."))?;
    let trimmed = key.trim().to_string();
    if trimmed.is_empty() {
        return Err("Falta la API key. Configúrala en Ajustes.".to_string());
    }

    let endpoint = provider_endpoint(&provider);

    tauri::async_runtime::spawn_blocking(move || {
        let agent = build_http_agent(60, 120);
        let auth = format!("Bearer {trimmed}");
        let mut req = agent
            .post(endpoint)
            .set("Authorization", &auth)
            .set("Content-Type", "application/json");
        if provider == "openrouter" {
            req = req
                .set("HTTP-Referer", "https://diagram-projects.local")
                .set("X-Title", "Diagram Projects");
        }
        match req.send_json(body) {
            Ok(resp) => {
                let status = resp.status();
                let text = resp
                    .into_string()
                    .map_err(|e| format!("Error leyendo respuesta de la API: {e}"))?;
                Ok(serde_json::json!({ "status": status, "body": text }))
            }
            Err(ureq::Error::Status(code, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                Ok(serde_json::json!({ "status": code, "body": text }))
            }
            Err(e) => Err(format!("Error de red con la API: {e}")),
        }
    })
    .await
    .map_err(|e| format!("Error interno al llamar a la API: {e}"))?
}

/// Escribe un PNG (en base64) en la ruta elegida por el usuario en el
/// diálogo nativo de guardar. Portable: `std::path` acepta rutas de
/// Windows y POSIX por igual, y el diálogo lo provee el SO en cada caso.
fn write_png_file(path: &str, contents_base64: &str) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Write;

    let target = std::path::Path::new(path);
    let is_png = target
        .extension()
        .map(|ext| ext.eq_ignore_ascii_case("png"))
        .unwrap_or(false);
    if !is_png {
        return Err("La ruta elegida debe tener extensión .png".to_string());
    }
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!("La carpeta elegida no existe: {}", parent.display()));
        }
    }
    if let Ok(meta) = std::fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err("No se permite sobrescribir un enlace simbólico al guardar PNG".to_string());
        }
    }
    let trimmed = contents_base64.trim();
    if trimmed.len() > MAX_PNG_BASE64_BYTES {
        return Err(format!(
            "El contenido PNG excede el límite permitido ({MAX_PNG_BASE64_BYTES} bytes base64)"
        ));
    }
    let bytes = STANDARD
        .decode(trimmed)
        .map_err(|e| format!("El contenido PNG no es base64 válido: {e}"))?;
    if bytes.len() > MAX_PNG_DECODED_BYTES {
        return Err(format!(
            "El archivo PNG decodificado excede el límite permitido ({MAX_PNG_DECODED_BYTES} bytes)"
        ));
    }
    const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if !bytes.starts_with(&PNG_SIGNATURE) {
        return Err("El contenido elegido no es un PNG válido".to_string());
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(0o400000); // O_NOFOLLOW
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(0x0100); // O_NOFOLLOW
    }
    let mut file = opts
        .open(target)
        .map_err(|e| format!("No se pudo escribir el PNG en {}: {e}", target.display()))?;
    file.write_all(&bytes)
        .map_err(|e| format!("No se pudo escribir el PNG en {}: {e}", target.display()))
}

#[tauri::command]
fn save_png_file(path: String, contents_base64: String) -> Result<(), String> {
    write_png_file(&path, &contents_base64)
}

#[tauri::command]
async fn list_provider_models(
    provider: String,
    state: State<'_, DbState>,
) -> Result<Vec<String>, String> {
    let secret_path = cache::secret_path_for_provider(&state.secret_path, &provider);
    let key = cache::read_api_key(&secret_path)?.unwrap_or_default();
    let trimmed_key = key.trim().to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let agent = build_http_agent(20, 30);
        if provider == "openrouter" {
            let mut req = agent
                .get("https://openrouter.ai/api/v1/models")
                .set("HTTP-Referer", "https://diagram-projects.local")
                .set("X-Title", "Diagram Projects");
            if !trimmed_key.is_empty() {
                req = req.set("Authorization", &format!("Bearer {trimmed_key}"));
            }
            let resp = req
                .call()
                .map_err(|e| format!("No se pudieron cargar modelos de OpenRouter: {e}"))?;
            let json = read_bounded_json(resp, MAX_MODELS_RESPONSE_BYTES)
                .map_err(|e| format!("Respuesta inválida de OpenRouter: {e}"))?;
            let mut ids: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .take(5_000)
                        .filter(|m| {
                            let out = m
                                .get("architecture")
                                .and_then(|a| a.get("output_modalities"))
                                .and_then(|o| o.as_array());
                            match out {
                                Some(mods) => mods.iter().any(|v| v.as_str() == Some("text")),
                                None => true,
                            }
                        })
                        .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            ids.sort();
            ids.dedup();
            return Ok(ids);
        }

        if trimmed_key.is_empty() {
            return Ok(vec![
                "mistral-large-latest".to_string(),
                "codestral-latest".to_string(),
                "mistral-small-latest".to_string(),
            ]);
        }
        let resp = agent
            .get("https://api.mistral.ai/v1/models")
            .set("Authorization", &format!("Bearer {trimmed_key}"))
            .call()
            .map_err(|e| format!("No se pudieron cargar modelos de Mistral: {e}"))?;
        let json = read_bounded_json(resp, MAX_MODELS_RESPONSE_BYTES)
            .map_err(|e| format!("Respuesta inválida de Mistral: {e}"))?;
        let mut ids: Vec<String> = json
            .get("data")
            .and_then(|d| d.as_array())
            .map(|arr| {
                arr.iter()
                    .take(5_000)
                    .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        ids.sort();
        ids.dedup();
        Ok(ids)
    })
    .await
    .map_err(|e| format!("Error interno cargando modelos: {e}"))?
}

#[tauri::command]
async fn list_projects(
    state: State<'_, DbState>,
    root_dir: String,
) -> Result<Vec<ProjectSummary>, String> {
    let managed_dirs = cache::effective_managed_data_dirs_for_secret(&state.secret_path);
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let dirs = scanner::list_project_dirs_with_exclusions(Path::new(&root_dir), &managed_dirs)?;
        // El lock de la BD solo cubre la lectura de las filas de caché; se
        // libera antes de escanear para no bloquear otros comandos durante
        // el recorrido del sistema de archivos.
        let hints = {
            let conn = conn
                .lock()
                .map_err(|_| "estado de base de datos envenenado".to_string())?;
            scanner::read_project_cache_hints(&conn, &dirs)?
        };
        scanner::summarize_projects_with_cache_hints(dirs, hints, &managed_dirs)
    })
    .await
    .map_err(|e| format!("Error interno listando proyectos: {e}"))?
}

#[tauri::command]
async fn scan_project(
    state: State<'_, DbState>,
    project_path: String,
) -> Result<ProjectScan, String> {
    let managed_dirs = cache::effective_managed_data_dirs_for_secret(&state.secret_path);
    tauri::async_runtime::spawn_blocking(move || {
        scanner::compute_tree_hash_and_scan_with_exclusions(Path::new(&project_path), &managed_dirs)
    })
    .await
    .map_err(|e| format!("Error interno escaneando proyecto: {e}"))?
}

#[tauri::command]
async fn read_project_files(
    state: State<'_, DbState>,
    project_path: String,
    relative_paths: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let managed_dirs = cache::effective_managed_data_dirs_for_secret(&state.secret_path);
    tauri::async_runtime::spawn_blocking(move || {
        files::read_project_files_impl_with_exclusions(
            Path::new(&project_path),
            &relative_paths,
            &managed_dirs,
        )
    })
    .await
    .map_err(|e| format!("Error interno leyendo archivos del proyecto: {e}"))?
}

#[tauri::command]
fn search_project_code(
    state: State<'_, DbState>,
    project_path: String,
    query: String,
    max_results: Option<usize>,
) -> Result<Vec<CodeSearchHit>, String> {
    let managed_dirs = cache::effective_managed_data_dirs_for_secret(&state.secret_path);
    scanner::search_project_code_with_exclusions(
        Path::new(&project_path),
        &query,
        max_results.unwrap_or(20),
        &managed_dirs,
    )
}

#[tauri::command]
fn open_in_editor(
    state: State<'_, DbState>,
    project_path: String,
    relative_path: String,
    line: Option<u32>,
) -> Result<(), String> {
    let managed_dirs = cache::effective_managed_data_dirs_for_secret(&state.secret_path);
    let editor_cmd = {
        let conn = lock_conn(&state)?;
        cache::get_config(&conn, &state.secret_path)?.editor_cmd
    };
    files::open_in_editor_impl_with_exclusions(
        Path::new(&project_path),
        &relative_path,
        line,
        &editor_cmd,
        &managed_dirs,
    )
}

#[tauri::command]
fn cache_get(
    state: State<'_, DbState>,
    project_path: String,
) -> Result<Option<CachedDiagram>, String> {
    let conn = lock_conn(&state)?;
    cache::get_diagram(&conn, &project_path)
}

#[tauri::command]
async fn cache_put(state: State<'_, DbState>, item: CachedDiagram) -> Result<CachedDiagram, String> {
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = conn
            .lock()
            .map_err(|_| "estado de base de datos envenenado".to_string())?;
        cache_maintenance::save_desktop_diagram(&conn, &item)
    })
    .await
    .map_err(|e| format!("Error interno guardando caché: {e}"))?
}

#[tauri::command]
async fn cache_status(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<CacheStatusReport, String> {
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = conn
            .lock()
            .map_err(|_| "estado de base de datos envenenado".to_string())?;
        cache_maintenance::status(&conn, &project_path)
    })
    .await
    .map_err(|e| format!("Error interno consultando estado de caché: {e}"))?
}

#[tauri::command]
async fn cache_diff(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<CacheDiffReport, String> {
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = conn
            .lock()
            .map_err(|_| "estado de base de datos envenenado".to_string())?;
        cache_maintenance::diff(&conn, &project_path)
    })
    .await
    .map_err(|e| format!("Error interno consultando diff de caché: {e}"))?
}

#[tauri::command]
async fn cache_validate(
    project_path: String,
    request: SaveRequest,
    include_mermaid: Option<bool>,
    include_graph: Option<bool>,
    state: State<'_, DbState>,
) -> Result<ValidationReport, String> {
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = conn
            .lock()
            .map_err(|_| "estado de base de datos envenenado".to_string())?;
        cache_maintenance::validate(
            &conn,
            &project_path,
            &request,
            include_mermaid.unwrap_or(false),
            include_graph.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("Error interno validando caché: {e}"))?
}

#[tauri::command]
async fn cache_save(
    project_path: String,
    operation: String,
    request: SaveRequest,
    state: State<'_, DbState>,
) -> Result<CachedDiagram, String> {
    let conn = std::sync::Arc::clone(&state.conn);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = conn
            .lock()
            .map_err(|_| "estado de base de datos envenenado".to_string())?;
        let operation = match operation.as_str() {
            "create" => CacheOperation::Create,
            "update" => CacheOperation::Update,
            _ => return Err("operation debe ser create o update".into()),
        };
        cache_maintenance::save(&conn, &project_path, operation, &request)
    })
    .await
    .map_err(|e| format!("Error interno guardando caché: {e}"))?
}

#[tauri::command]
fn subsystem_wiki_get(
    project_path: String,
    group_id: String,
    state: State<'_, DbState>,
) -> Result<Option<SubsystemWiki>, String> {
    let conn = lock_conn(&state)?;
    cache::get_subsystem_wiki(&conn, &project_path, &group_id)
}

#[tauri::command]
fn subsystem_wiki_put(item: SubsystemWiki, state: State<'_, DbState>) -> Result<(), String> {
    let conn = lock_conn(&state)?;
    cache::put_subsystem_wiki(&conn, &item)
}

#[tauri::command]
fn subsystem_wiki_list(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<Vec<String>, String> {
    let conn = lock_conn(&state)?;
    cache::list_subsystem_wikis(&conn, &project_path)
}

#[tauri::command]
fn sequence_flow_list(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<Vec<SequenceFlowRecord>, String> {
    let conn = lock_conn(&state)?;
    cache::list_sequence_flows(&conn, &project_path)
}

#[tauri::command]
fn sequence_flow_get(
    project_path: String,
    flow_key: String,
    state: State<'_, DbState>,
) -> Result<Option<SequenceFlowRecord>, String> {
    let conn = lock_conn(&state)?;
    cache::get_sequence_flow(&conn, &project_path, &flow_key)
}

#[tauri::command]
fn sequence_flow_put(item: SequenceFlowRecord, state: State<'_, DbState>) -> Result<(), String> {
    let conn = lock_conn(&state)?;
    cache::put_sequence_flow(&conn, &item)
}

#[tauri::command]
fn sequence_flow_delete(
    project_path: String,
    flow_key: String,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let conn = lock_conn(&state)?;
    cache::delete_sequence_flow(&conn, &project_path, &flow_key)
}

#[tauri::command]
fn instructions_get(project_path: String, state: State<'_, DbState>) -> Result<String, String> {
    let conn = lock_conn(&state)?;
    cache::get_instructions(&conn, &project_path)
}

#[tauri::command]
fn instructions_set(
    project_path: String,
    instructions: String,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let conn = lock_conn(&state)?;
    cache::set_instructions(&conn, &project_path, &instructions)
}

#[tauri::command]
fn chat_list(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<Vec<ChatMessageRecord>, String> {
    let conn = lock_conn(&state)?;
    cache::list_chat_messages(&conn, &project_path)
}

#[tauri::command]
fn chat_state_get(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<ChatStateRecord, String> {
    // Una sola posesión del lock: generación, mensajes y memoria salen de la
    // misma lectura, sin ventana entre lecturas separadas.
    let conn = lock_conn(&state)?;
    cache::chat_state(&conn, &project_path)
}

#[tauri::command]
fn chat_generation_get(project_path: String, state: State<'_, DbState>) -> Result<i64, String> {
    let conn = lock_conn(&state)?;
    cache::chat_generation(&conn, &project_path)
}

#[tauri::command]
fn chat_append(
    project_path: String,
    role: String,
    content: String,
    trace_json: Option<String>,
    created_at: i64,
    conversation_generation: Option<i64>,
    state: State<'_, DbState>,
) -> Result<Option<ChatMessageRecord>, String> {
    let conn = lock_conn(&state)?;
    // Sin generación explícita se usa la actual (compatibilidad); con ella,
    // una limpieza posterior hace que la escritura tardía se descarte.
    let generation = match conversation_generation {
        Some(generation) => generation,
        None => cache::chat_generation(&conn, &project_path)?,
    };
    cache::append_chat_message(
        &conn,
        &project_path,
        &role,
        &content,
        trace_json.as_deref(),
        created_at,
        generation,
    )
}

#[tauri::command]
fn chat_failure_append(
    item: ChatFailureRecord,
    state: State<'_, DbState>,
) -> Result<ChatFailureRecord, String> {
    let conn = lock_conn(&state)?;
    cache::append_chat_failure(&conn, &item)
}

#[tauri::command]
fn chat_failure_list(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<Vec<ChatFailureRecord>, String> {
    let conn = lock_conn(&state)?;
    cache::list_chat_failures(&conn, &project_path)
}

#[tauri::command]
fn chat_clear(project_path: String, state: State<'_, DbState>) -> Result<i64, String> {
    let conn = lock_conn(&state)?;
    cache::clear_chat_messages(&conn, &project_path)
}

#[tauri::command]
fn chat_memory_get(
    project_path: String,
    state: State<'_, DbState>,
) -> Result<Option<ChatMemoryRecord>, String> {
    let conn = lock_conn(&state)?;
    cache::get_chat_memory(&conn, &project_path)
}

#[tauri::command]
fn chat_memory_set(item: ChatMemoryRecord, state: State<'_, DbState>) -> Result<bool, String> {
    let conn = lock_conn(&state)?;
    cache::set_chat_memory(&conn, &item)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let db_path =
        cache::default_db_path().expect("no se pudo resolver la ruta de la base de datos");
    let secret_path =
        cache::default_secret_path().expect("no se pudo resolver la ruta de la API key");
    let conn = cache::init_db(&db_path).expect("no se pudo inicializar la base de datos");
    cache::migrate_api_key(&conn, &secret_path).expect("no se pudo migrar la API key de Mistral");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DbState {
            conn: std::sync::Arc::new(Mutex::new(conn)),
            secret_path,
        })
        .invoke_handler(tauri::generate_handler![
            config_get,
            config_set,
            mistral_chat,
            save_png_file,
            list_provider_models,
            list_projects,
            scan_project,
            read_project_files,
            search_project_code,
            open_in_editor,
            cache_get,
            cache_put,
            cache_status,
            cache_diff,
            cache_validate,
            cache_save,
            instructions_get,
            instructions_set,
            subsystem_wiki_get,
            subsystem_wiki_put,
            subsystem_wiki_list,
            sequence_flow_list,
            sequence_flow_get,
            sequence_flow_put,
            sequence_flow_delete,
            chat_list,
            chat_state_get,
            chat_generation_get,
            chat_append,
            chat_failure_append,
            chat_failure_list,
            chat_clear,
            chat_memory_get,
            chat_memory_set
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_png_file_writes_decoded_png_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("diagram.png");
        // Firma PNG (8 bytes) en base64.
        write_png_file(path.to_str().unwrap(), "iVBORw0KGgo=").unwrap();
        assert_eq!(
            std::fs::read(&path).unwrap(),
            vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]
        );
    }

    #[test]
    fn write_png_file_rejects_bad_inputs() {
        let dir = tempfile::tempdir().unwrap();
        // Extensión distinta de .png.
        let txt = dir.path().join("diagram.txt");
        assert!(write_png_file(txt.to_str().unwrap(), "iVBORw0KGgo=").is_err());
        // Base64 inválido.
        let png = dir.path().join("diagram.png");
        assert!(write_png_file(png.to_str().unwrap(), "###").is_err());
        // Base64 válido pero contenido que no es PNG.
        assert!(write_png_file(png.to_str().unwrap(), "aGVsbG8=").is_err());
        assert!(!png.exists());
        // Carpeta inexistente.
        let missing = dir.path().join("nope/out.png");
        assert!(write_png_file(missing.to_str().unwrap(), "iVBORw0KGgo=").is_err());
    }

    #[test]
    fn explicit_provider_wins_over_configured() {
        // Solicitud aprobada para OpenRouter aunque la config diga Mistral, y viceversa.
        assert_eq!(
            resolve_provider(Some("openrouter"), "mistral").unwrap(),
            "openrouter"
        );
        assert_eq!(
            resolve_provider(Some("mistral"), "openrouter").unwrap(),
            "mistral"
        );
        assert_eq!(
            resolve_provider(Some(" openrouter "), "mistral").unwrap(),
            "openrouter"
        );
    }

    #[test]
    fn missing_provider_falls_back_to_configured() {
        // Compatibilidad: llamantes internos sin proveedor usan la configuración.
        assert_eq!(resolve_provider(None, "openrouter").unwrap(), "openrouter");
        assert_eq!(resolve_provider(None, "mistral").unwrap(), "mistral");
        assert_eq!(
            resolve_provider(Some(""), "openrouter").unwrap(),
            "openrouter"
        );
        assert_eq!(resolve_provider(Some("  "), "mistral").unwrap(), "mistral");
        // Una configuración desconocida ya guardada se normaliza a Mistral.
        assert_eq!(resolve_provider(None, "otro").unwrap(), "mistral");
    }

    #[test]
    fn unknown_explicit_provider_is_rejected() {
        let err = resolve_provider(Some("deepseek"), "mistral").unwrap_err();
        assert!(err.contains("deepseek"), "error inesperado: {err}");
    }

    #[test]
    fn endpoint_matches_resolved_provider() {
        assert_eq!(
            provider_endpoint("openrouter"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            provider_endpoint("mistral"),
            "https://api.mistral.ai/v1/chat/completions"
        );
        // Cada proveedor resuelto usa su propia ruta de clave.
        let base = std::path::Path::new("/datos/.mistral_key");
        assert_eq!(
            cache::secret_path_for_provider(base, "openrouter"),
            std::path::PathBuf::from("/datos/.openrouter_key")
        );
        assert_eq!(
            cache::secret_path_for_provider(base, "mistral"),
            std::path::PathBuf::from("/datos/.mistral_key")
        );
    }
}
