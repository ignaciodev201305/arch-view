//! Servidor MCP sobre stdio (JSON-RPC 2.0) para ArchView.
//!
//! Expone las consultas de arquitectura de `crate::arch_query` como tools
//! MCP (`tools/list` + `tools/call`) sobre una conexión SQLite. El transporte
//! es una línea JSON por mensaje, sin cabeceras Content-Length.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

/// Procesa una línea JSON-RPC 2.0 y devuelve la línea de respuesta, si la hay.
///
/// Devuelve `None` para líneas vacías y para notificaciones (sin `id`).
pub fn handle_message(conn: &rusqlite::Connection, line: &str) -> Option<String> {
    handle_message_scoped(conn, line, None)
}

/// Variante con alcance opcional a un único proyecto (`allowed_project`).
/// Cuando se fija, `list_projects` solo muestra ese proyecto y las consultas
/// sobre otros proyectos se rechazan.
pub fn handle_message_scoped(
    conn: &rusqlite::Connection,
    line: &str,
    allowed_project: Option<&str>,
) -> Option<String> {
    if line.trim().is_empty() {
        return None;
    }

    let request: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(err) => {
            return Some(error_response(
                Value::Null,
                -32700,
                &format!("Parse error: {err}"),
            ));
        }
    };

    let Some(request_obj) = request.as_object() else {
        return Some(error_response(
            Value::Null,
            -32600,
            "Invalid Request: se esperaba un objeto JSON-RPC",
        ));
    };

    // Sin `id` es una notificación: nunca se responde.
    let id = request_obj.get("id")?.clone();

    let Some(method) = request_obj.get("method").and_then(Value::as_str) else {
        return Some(error_response(
            id,
            -32600,
            "Invalid Request: falta el método ('method')",
        ));
    };

    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": "arch-view-mcp",
                "version": env!("CARGO_PKG_VERSION"),
            },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools_list() }),
        "tools/call" => match call_tool_scoped(conn, request_obj.get("params"), allowed_project) {
            Ok(result) => result,
            Err(ToolCallError::UnknownTool(name)) => {
                return Some(error_response(
                    id,
                    -32601,
                    &format!("Method not found: tool '{name}' no existe"),
                ));
            }
            Err(ToolCallError::Failed(message)) => tool_text_result(&message, true),
        },
        other => {
            return Some(error_response(
                id,
                -32601,
                &format!("Method not found: '{other}'"),
            ));
        }
    };

    Some(success_response(id, result))
}

/// Sirve MCP leyendo líneas de stdin y escribiendo respuestas en stdout.
///
/// Cada respuesta va seguida de `\n` y se vacía el búfer antes de seguir.
pub fn run_stdio(conn: &rusqlite::Connection) -> Result<(), String> {
    run_stdio_scoped(conn, None)
}

/// Sirve MCP sobre stdio confinando opcionalmente la sesión a un único proyecto.
/// Nota de confianza: el pipe stdio pertenece al mismo usuario del SO que lanza
/// el proceso; usar `--project` (o `ARCHVIEW_MCP_PROJECT`) evita exponer otros
/// proyectos presentes en la caché local.
pub fn run_stdio_scoped(
    conn: &rusqlite::Connection,
    allowed_project: Option<&str>,
) -> Result<(), String> {
    let reader = std::io::stdin().lock();
    let mut writer = std::io::stdout().lock();
    for line in reader.lines() {
        let line = line.map_err(|err| format!("error leyendo de stdin: {err}"))?;
        if let Some(response) = handle_message_scoped(conn, &line, allowed_project) {
            writer
                .write_all(response.as_bytes())
                .map_err(|err| format!("error escribiendo en stdout: {err}"))?;
            writer
                .write_all(b"\n")
                .map_err(|err| format!("error escribiendo en stdout: {err}"))?;
            writer
                .flush()
                .map_err(|err| format!("error vaciando stdout: {err}"))?;
        }
    }
    Ok(())
}

fn success_response(id: Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

fn error_response(id: Value, code: i64, message: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
    .to_string()
}

/// Error de una llamada a una tool: la tool no existe o falló su ejecución.
enum ToolCallError {
    UnknownTool(String),
    Failed(String),
}

fn tool_text_result(text: &str, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
}

fn tools_list() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "Lista los proyectos conocidos por ArchView (con diagrama, wikis o flujos en caché) y sus rutas.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "required": [],
                "additionalProperties": false,
            },
        },
        {
            "name": "get_architecture_map",
            "description": "Devuelve el mapa de arquitectura de un proyecto: explicación y/o grafo del diagrama cacheado, en el formato pedido.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto tal como la devuelve list_projects.",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["markdown", "mermaid", "json"],
                        "default": "markdown",
                        "description": "Formato de salida (por defecto: markdown).",
                    },
                },
                "required": ["project_path"],
                "additionalProperties": false,
            },
        },
        {
            "name": "get_component_context",
            "description": "Devuelve el contexto de un componente o consulta dentro de un proyecto: nodos y relaciones relevantes encontrados en el grafo cacheado.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto tal como la devuelve list_projects.",
                    },
                    "query": {
                        "type": "string",
                        "description": "Nombre del componente o términos de búsqueda.",
                    },
                },
                "required": ["project_path", "query"],
                "additionalProperties": false,
            },
        },
        {
            "name": "arch_locate",
            "description": "Localiza por palabras clave una funcionalidad en el grafo y los símbolos de la caché, con frescura estructurada y verificación por resultado. Con live_fallback busca además símbolos en el código actual con alcance acotado.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto o de un subdirectorio.",
                    },
                    "query": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Palabras de la funcionalidad, nombre de símbolo o ruta.",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["markdown", "json"],
                        "default": "markdown",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "default": crate::locate::DEFAULT_LOCATE_LIMIT,
                        "maximum": crate::locate::MAX_LOCATE_LIMIT,
                        "description": "Cantidad máxima de candidatos.",
                    },
                    "live_fallback": {
                        "type": "boolean",
                        "default": false,
                        "description": "Buscar además símbolos en el código actual con alcance acotado; por defecto solo se consulta la caché.",
                    },
                },
                "required": ["project_path", "query"],
                "additionalProperties": false,
            },
        },
        {
            "name": "get_subsystem_wiki",
            "description": "Devuelve la wiki Markdown de un subsistema de un proyecto. Sin group_id, devuelve el conjunto de wikis disponibles.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto tal como la devuelve list_projects.",
                    },
                    "group_id": {
                        "type": "string",
                        "description": "Identificador del subsistema (opcional).",
                    },
                },
                "required": ["project_path"],
                "additionalProperties": false,
            },
        },
        {
            "name": "get_sequence_flows",
            "description": "Devuelve los flujos de secuencia de un proyecto en Markdown o Mermaid, filtrados por flow_key si se indica.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto tal como la devuelve list_projects.",
                    },
                    "flow_key": {
                        "type": "string",
                        "description": "Clave del flujo concreto (opcional; sin ella, todos los flujos).",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["markdown", "mermaid"],
                        "default": "markdown",
                        "description": "Formato de salida (por defecto: markdown).",
                    },
                },
                "required": ["project_path"],
                "additionalProperties": false,
            },
        },
        {
            "name": "arch_health",
            "description": "Informe determinista de salud estructural del grafo cacheado (sin LLM): dependencias circulares, god modules por alto acoplamiento y nodos huérfanos, con el aviso de frescura de la caché. Úsala antes de refactorizar o al auditar deuda estructural.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_path": {
                        "type": "string",
                        "description": "Ruta del proyecto tal como la devuelve list_projects.",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["markdown", "json"],
                        "default": "markdown",
                        "description": "Formato de salida (por defecto: markdown).",
                    },
                    "god_threshold": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Grado total mínimo (fan_in + fan_out) para marcar un god module (por defecto: 10).",
                    },
                },
                "required": ["project_path"],
                "additionalProperties": false,
            },
        },
    ])
}

fn required_str<'a>(arguments: &'a Value, tool: &str, key: &str) -> Result<&'a str, ToolCallError> {
    match arguments.get(key) {
        Some(Value::String(value)) => Ok(value.as_str()),
        Some(_) => Err(ToolCallError::Failed(format!(
            "{tool}: el argumento '{key}' debe ser una cadena de texto"
        ))),
        None => Err(ToolCallError::Failed(format!(
            "{tool}: falta el argumento requerido '{key}'"
        ))),
    }
}

fn optional_str<'a>(
    arguments: &'a Value,
    tool: &str,
    key: &str,
) -> Result<Option<&'a str>, ToolCallError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(ToolCallError::Failed(format!(
            "{tool}: el argumento '{key}' debe ser una cadena de texto"
        ))),
    }
}

fn optional_format<'a>(
    arguments: &'a Value,
    tool: &str,
    key: &str,
    default: &'a str,
) -> Result<&'a str, ToolCallError> {
    Ok(optional_str(arguments, tool, key)?.unwrap_or(default))
}

fn optional_bool(
    arguments: &Value,
    tool: &str,
    key: &str,
) -> Result<Option<bool>, ToolCallError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ToolCallError::Failed(format!(
            "{tool}: el argumento '{key}' debe ser un booleano"
        ))),
    }
}

fn optional_usize(
    arguments: &Value,
    tool: &str,
    key: &str,
) -> Result<Option<usize>, ToolCallError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => match number
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
        {
            Some(value) if value >= 1 => Ok(Some(value)),
            _ => Err(ToolCallError::Failed(format!(
                "{tool}: el argumento '{key}' debe ser un entero mayor o igual que 1"
            ))),
        },
        Some(_) => Err(ToolCallError::Failed(format!(
            "{tool}: el argumento '{key}' debe ser un número entero"
        ))),
    }
}

fn map_tool_result(result: Result<String, String>) -> Result<Value, ToolCallError> {
    Ok(match result {
        Ok(text) => tool_text_result(&text, false),
        Err(message) => tool_text_result(&message, true),
    })
}

fn enforce_project_scope(
    conn: &rusqlite::Connection,
    requested_path: &str,
    allowed_project: Option<&str>,
) -> Result<(), ToolCallError> {
    let Some(scope) = allowed_project else {
        return Ok(());
    };
    let allowed_key = crate::arch_query::project(conn, scope)
        .map_err(|e| ToolCallError::Failed(format!("proyecto permitido no disponible: {e}")))?;
    let requested_key = crate::arch_query::project(conn, requested_path).map_err(|_| {
        ToolCallError::Failed(format!(
            "proyecto fuera del alcance de esta sesión MCP: {requested_path}"
        ))
    })?;
    if requested_key != allowed_key {
        return Err(ToolCallError::Failed(format!(
            "acceso denegado: la sesión MCP está restringida a {allowed_key}"
        )));
    }
    Ok(())
}

fn call_tool_scoped(
    conn: &rusqlite::Connection,
    params: Option<&Value>,
    allowed_project: Option<&str>,
) -> Result<Value, ToolCallError> {
    let params = params.ok_or_else(|| {
        ToolCallError::Failed("tools/call: faltan los params de la llamada".to_string())
    })?;
    let name = params.get("name").and_then(Value::as_str).ok_or_else(|| {
        ToolCallError::Failed("tools/call: falta el nombre de la tool ('name')".to_string())
    })?;

    let default_arguments = json!({});
    let arguments = match params.get("arguments") {
        None | Some(Value::Null) => &default_arguments,
        Some(arguments) => arguments,
    };
    if !arguments.is_object() {
        return Err(ToolCallError::Failed(
            "tools/call: 'arguments' debe ser un objeto JSON".to_string(),
        ));
    }

    match name {
        "list_projects" => {
            if let Some(scope) = allowed_project {
                let allowed_key = crate::arch_query::project(conn, scope).map_err(|e| {
                    ToolCallError::Failed(format!("proyecto permitido no disponible: {e}"))
                })?;
                let all =
                    crate::arch_query::list_projects(conn).map_err(ToolCallError::Failed)?;
                let filtered: Vec<&str> = all
                    .lines()
                    .filter(|line| {
                        line.starts_with('#') || line.contains(&format!("`{allowed_key}`"))
                    })
                    .collect();
                Ok(tool_text_result(&filtered.join("\n"), false))
            } else {
                map_tool_result(crate::arch_query::list_projects(conn))
            }
        }
        "get_architecture_map" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let format = optional_format(arguments, name, "format", "markdown")?;
            map_tool_result(crate::arch_query::get_architecture_map(
                conn,
                project_path,
                format,
            ))
        }
        "get_component_context" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let query = required_str(arguments, name, "query")?;
            map_tool_result(crate::arch_query::get_component_context(
                conn,
                project_path,
                query,
            ))
        }
        "arch_locate" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let query = required_str(arguments, name, "query")?;
            let format = optional_format(arguments, name, "format", "markdown")?;
            let limit = optional_usize(arguments, name, "limit")?
                .unwrap_or(crate::locate::DEFAULT_LOCATE_LIMIT);
            let live_fallback =
                optional_bool(arguments, name, "live_fallback")?.unwrap_or(false);
            map_tool_result(crate::arch_query::locate(
                conn,
                project_path,
                query,
                format,
                limit,
                live_fallback,
            ))
        }
        "get_subsystem_wiki" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let group_id = optional_str(arguments, name, "group_id")?;
            map_tool_result(crate::arch_query::get_subsystem_wiki(
                conn,
                project_path,
                group_id,
            ))
        }
        "get_sequence_flows" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let flow_key = optional_str(arguments, name, "flow_key")?;
            let format = optional_format(arguments, name, "format", "markdown")?;
            map_tool_result(crate::arch_query::get_sequence_flows(
                conn,
                project_path,
                flow_key,
                format,
            ))
        }
        "arch_health" => {
            let project_path = required_str(arguments, name, "project_path")?;
            enforce_project_scope(conn, project_path, allowed_project)?;
            let format = optional_format(arguments, name, "format", "markdown")?;
            match optional_usize(arguments, name, "god_threshold")? {
                Some(threshold) => {
                    map_tool_result(crate::arch_query::get_arch_health_with_threshold(
                        conn,
                        project_path,
                        format,
                        threshold,
                    ))
                }
                None => map_tool_result(crate::arch_query::get_arch_health(
                    conn,
                    project_path,
                    format,
                )),
            }
        }
        other => Err(ToolCallError::UnknownTool(other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_conn() -> (tempfile::TempDir, rusqlite::Connection) {
        let dir = tempfile::tempdir().expect("no se pudo crear el directorio temporal");
        let conn = crate::cache::init_db(&dir.path().join("cache.db"))
            .expect("no se pudo inicializar la base de datos temporal");
        (dir, conn)
    }

    fn parse_response(conn: &rusqlite::Connection, line: &str) -> Value {
        let response = handle_message(conn, line).expect("se esperaba una respuesta");
        serde_json::from_str(&response).expect("la respuesta debe ser JSON válido")
    }

    fn find_tool<'a>(tools: &'a [Value], name: &str) -> &'a Value {
        tools
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            .unwrap_or_else(|| panic!("falta la tool '{name}' en tools/list"))
    }

    fn required_names<'a>(tool: &'a Value, name: &str) -> Vec<&'a str> {
        tool.get("inputSchema")
            .and_then(|schema| schema.get("required"))
            .and_then(Value::as_array)
            .unwrap_or_else(|| panic!("la tool '{name}' debe declarar 'required'"))
            .iter()
            .filter_map(Value::as_str)
            .collect()
    }

    #[test]
    fn initialize_returns_protocol_capabilities_and_server_info() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" },
        })
        .to_string();
        let response = parse_response(&conn, &request);

        assert_eq!(response.get("jsonrpc").and_then(Value::as_str), Some("2.0"));
        assert_eq!(response.get("id").and_then(Value::as_i64), Some(1));
        let result = response
            .get("result")
            .expect("initialize debe devolver result");
        assert_eq!(
            result.get("protocolVersion").and_then(Value::as_str),
            Some("2024-11-05")
        );
        assert!(
            result
                .get("capabilities")
                .and_then(|capabilities| capabilities.get("tools"))
                .is_some_and(Value::is_object),
            "capabilities.tools debe ser un objeto"
        );
        assert_eq!(
            result
                .get("serverInfo")
                .and_then(|info| info.get("name"))
                .and_then(Value::as_str),
            Some("arch-view-mcp")
        );
        assert_eq!(
            result
                .get("serverInfo")
                .and_then(|info| info.get("version"))
                .and_then(Value::as_str),
            Some(env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn ping_returns_empty_result_and_preserves_string_id() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": "ping-1",
            "method": "ping",
        })
        .to_string();
        let response = parse_response(&conn, &request);

        assert_eq!(response.get("id").and_then(Value::as_str), Some("ping-1"));
        assert_eq!(response.get("result"), Some(&json!({})));
    }

    #[test]
    fn notifications_and_empty_lines_return_none() {
        let (_dir, conn) = temp_conn();

        let initialized = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        })
        .to_string();
        assert_eq!(handle_message(&conn, &initialized), None);

        let cancelled = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 1 },
        })
        .to_string();
        assert_eq!(handle_message(&conn, &cancelled), None);
        assert_eq!(handle_message(&conn, ""), None);
        assert_eq!(handle_message(&conn, "   "), None);
    }

    #[test]
    fn tools_list_returns_six_tools_with_valid_schemas() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {},
        })
        .to_string();
        let response = parse_response(&conn, &request);
        let tools = response
            .get("result")
            .and_then(|result| result.get("tools"))
            .and_then(Value::as_array)
            .expect("tools/list debe devolver un array de tools");

        let names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(
            names,
            [
                "list_projects",
                "get_architecture_map",
                "get_component_context",
                "arch_locate",
                "get_subsystem_wiki",
                "get_sequence_flows",
                "arch_health",
            ]
        );

        for tool in tools {
            assert!(
                tool.get("description")
                    .and_then(Value::as_str)
                    .is_some_and(|description| !description.trim().is_empty()),
                "cada tool debe tener una descripción clara"
            );
            assert_eq!(
                tool.get("inputSchema")
                    .and_then(|schema| schema.get("type"))
                    .and_then(Value::as_str),
                Some("object"),
                "el inputSchema de cada tool debe ser un objeto JSON Schema"
            );
        }

        let list_projects = find_tool(tools, "list_projects");
        assert!(required_names(list_projects, "list_projects").is_empty());

        let architecture_map = find_tool(tools, "get_architecture_map");
        assert_eq!(
            required_names(architecture_map, "get_architecture_map"),
            ["project_path"]
        );
        assert_eq!(
            architecture_map
                .get("inputSchema")
                .and_then(|schema| schema.get("properties"))
                .and_then(|properties| properties.get("format"))
                .and_then(|format| format.get("enum")),
            Some(&json!(["markdown", "mermaid", "json"]))
        );

        let component_context = find_tool(tools, "get_component_context");
        assert_eq!(
            required_names(component_context, "get_component_context"),
            ["project_path", "query"]
        );

        let locate = find_tool(tools, "arch_locate");
        assert_eq!(
            required_names(locate, "arch_locate"),
            ["project_path", "query"]
        );
        assert_eq!(
            locate["inputSchema"]["properties"]["format"]["enum"],
            json!(["markdown", "json"])
        );
        assert_eq!(locate["inputSchema"]["properties"]["live_fallback"]["type"], "boolean");
        assert_eq!(locate["inputSchema"]["properties"]["live_fallback"]["default"], false);

        let subsystem_wiki = find_tool(tools, "get_subsystem_wiki");
        assert_eq!(
            required_names(subsystem_wiki, "get_subsystem_wiki"),
            ["project_path"]
        );

        let sequence_flows = find_tool(tools, "get_sequence_flows");
        assert_eq!(
            required_names(sequence_flows, "get_sequence_flows"),
            ["project_path"]
        );
        assert_eq!(
            sequence_flows
                .get("inputSchema")
                .and_then(|schema| schema.get("properties"))
                .and_then(|properties| properties.get("format"))
                .and_then(|format| format.get("enum")),
            Some(&json!(["markdown", "mermaid"]))
        );

        let arch_health = find_tool(tools, "arch_health");
        assert_eq!(required_names(arch_health, "arch_health"), ["project_path"]);
        assert_eq!(
            arch_health
                .get("inputSchema")
                .and_then(|schema| schema.get("properties"))
                .and_then(|properties| properties.get("format"))
                .and_then(|format| format.get("enum")),
            Some(&json!(["markdown", "json"]))
        );
        let god_threshold = arch_health
            .get("inputSchema")
            .and_then(|schema| schema.get("properties"))
            .and_then(|properties| properties.get("god_threshold"))
            .expect("arch_health debe declarar god_threshold");
        assert_eq!(
            god_threshold.get("type").and_then(Value::as_str),
            Some("integer")
        );
        assert_eq!(
            god_threshold.get("minimum").and_then(Value::as_i64),
            Some(1)
        );
    }

    #[test]
    fn invalid_json_returns_parse_error() {
        let (_dir, conn) = temp_conn();
        let response = parse_response(&conn, "esto no es json {");

        assert_eq!(response.get("id"), Some(&Value::Null));
        assert_eq!(
            response
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_i64),
            Some(-32700)
        );
    }

    #[test]
    fn unknown_method_returns_method_not_found() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "metodo/que/no/existe",
            "params": {},
        })
        .to_string();
        let response = parse_response(&conn, &request);

        assert_eq!(response.get("id").and_then(Value::as_i64), Some(99));
        assert_eq!(
            response
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_i64),
            Some(-32601)
        );
    }

    #[test]
    fn tools_call_list_projects_uses_temp_database() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "list_projects",
                "arguments": {},
            },
        })
        .to_string();
        let response = parse_response(&conn, &request);

        assert_eq!(response.get("id").and_then(Value::as_i64), Some(3));
        let result = response
            .get("result")
            .expect("tools/call debe devolver result");
        assert_eq!(result.get("isError").and_then(Value::as_bool), Some(false));
        let content = result
            .get("content")
            .and_then(Value::as_array)
            .expect("el result debe traer content");
        assert_eq!(content.len(), 1);
        assert_eq!(content[0].get("type").and_then(Value::as_str), Some("text"));
        assert!(
            content[0].get("text").is_some_and(Value::is_string),
            "el contenido de texto debe ser una cadena"
        );
    }

    #[test]
    fn tools_call_unknown_tool_returns_method_not_found() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "tool_que_no_existe",
                "arguments": {},
            },
        })
        .to_string();
        let response = parse_response(&conn, &request);

        assert_eq!(
            response
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_i64),
            Some(-32601)
        );
    }

    #[test]
    fn tools_call_missing_required_argument_is_tool_error() {
        let (_dir, conn) = temp_conn();
        let request = json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "get_architecture_map",
                "arguments": { "format": "mermaid" },
            },
        })
        .to_string();
        let response = parse_response(&conn, &request);
        let result = response
            .get("result")
            .expect("debe devolver result de tool");

        assert_eq!(result.get("isError").and_then(Value::as_bool), Some(true));
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|content| content.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            text.contains("project_path"),
            "el error debe nombrar el argumento que falta: {text}"
        );
    }

    fn seed_health_project(dir: &tempfile::TempDir, conn: &rusqlite::Connection) -> String {
        let project_dir = dir.path().join("project");
        std::fs::create_dir_all(project_dir.join("src")).unwrap();
        std::fs::write(project_dir.join("src/api.rs"), "pub fn run() {}\n").unwrap();
        let path = project_dir.to_str().unwrap().to_string();
        let graph = r#"{"groups":[],"nodes":[{"id":"a","label":"A","groupId":null,"path":"src/a.rs","summary":""},{"id":"b","label":"B","groupId":null,"path":"src/b.rs","summary":""},{"id":"x","label":"X","groupId":null,"path":"src/x.rs","summary":""}],"edges":[{"from":"a","to":"b","label":""},{"from":"b","to":"a","label":""}]}"#;
        crate::cache::put_diagram(
            conn,
            &crate::models::CachedDiagram {
                project_path: path.clone(),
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
        path
    }

    fn call_arch_health(conn: &rusqlite::Connection, arguments: Value) -> Value {
        let request = json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": "arch_health", "arguments": arguments },
        })
        .to_string();
        parse_response(conn, &request)
    }

    fn tool_text(response: &Value) -> (bool, String) {
        let result = response
            .get("result")
            .expect("tools/call debe devolver result");
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|content| content.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        (is_error, text)
    }

    #[test]
    fn tools_call_arch_health_markdown_json_and_errors() {
        let (dir, conn) = temp_conn();
        let path = seed_health_project(&dir, &conn);

        // Markdown por defecto.
        let response = call_arch_health(&conn, json!({ "project_path": path }));
        let (is_error, text) = tool_text(&response);
        assert!(!is_error, "{text}");
        assert!(text.contains("# Salud estructural:"), "{text}");
        assert!(text.contains("A → B; B → A"), "{text}");
        assert!(text.contains("X (`x`)"), "{text}");

        // JSON con umbral configurable: `a` y `b` tienen grado 2.
        let response = call_arch_health(
            &conn,
            json!({ "project_path": path, "format": "json", "god_threshold": 2 }),
        );
        let (is_error, text) = tool_text(&response);
        assert!(!is_error, "{text}");
        let report: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(report["summary"]["cycles"], 1);
        assert_eq!(report["summary"]["god_modules"], 2);
        assert_eq!(report["summary"]["orphans"], 1);
        assert_eq!(report["summary"]["god_threshold"], 2);
        assert_eq!(report["cycles"][0]["node_ids"], json!(["a", "b"]));
        assert_eq!(report["orphans"][0]["id"], "x");

        // Formato desconocido: error de la tool, no del servidor JSON-RPC.
        let response = call_arch_health(&conn, json!({ "project_path": path, "format": "yaml" }));
        let (is_error, text) = tool_text(&response);
        assert!(is_error);
        assert!(text.contains("formato de salud desconocido"), "{text}");

        // Umbral no entero y argumento requerido ausente.
        let response =
            call_arch_health(&conn, json!({ "project_path": path, "god_threshold": "2" }));
        let (is_error, text) = tool_text(&response);
        assert!(is_error);
        assert!(text.contains("god_threshold"), "{text}");

        let response = call_arch_health(&conn, json!({}));
        let (is_error, text) = tool_text(&response);
        assert!(is_error);
        assert!(text.contains("project_path"), "{text}");
    }
}
