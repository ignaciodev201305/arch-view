use diagram_projects_lib::{arch_query, cache, cache_maintenance, mcp};
use std::io::Read;
use std::path::Path;

const HELP: &str = "Uso: arch-view-cli <comando> [argumentos]\n\n  projects\n  map [path] [--format markdown|mermaid|json]\n  component <query> [path]\n  locate <query> [path] [--format markdown|json] [--limit N] [--live]\n  wiki [group_id] [path]\n  flows [flow_key] [path] [--format markdown|mermaid]\n  health [path] [--format markdown|json] [--god-threshold N]\n  cache status [path]\n  cache diff [path]\n  cache validate [path] [--input FILE|-] [--mermaid] [--graph]\n  cache create [path] --input FILE|-\n  cache update [path] --input FILE|-\n  mcp\n\nLa ruta predeterminada es el directorio actual. ARCHVIEW_DB_PATH permite elegir la caché.\ncache validate acepta un ArchitectureGraph o un SaveRequest JSON; create/update requieren un SaveRequest.\nLas escrituras exigen el token review devuelto por cache status/diff. MCP permanece en solo lectura.\nlocate busca componentes, grupos, relaciones y símbolos (funciones, métodos, comandos) de la caché;\nes de solo lectura y acepta consultas multi-palabra con o sin acentos, snake_case o camelCase.\n--live añade una búsqueda acotada en el código actual cuando la caché está desactualizada.";

fn is_path(arg: &str) -> bool {
    arg == "." || arg.starts_with('/') || Path::new(arg).is_dir()
}

fn json_print<T: serde::Serialize>(value: &T) -> Result<(), String> {
    println!(
        "{}",
        serde_json::to_string_pretty(value)
            .map_err(|e| format!("no se pudo serializar la salida JSON: {e}"))?
    );
    Ok(())
}

fn read_input(path: &str) -> Result<String, String> {
    if path == "-" {
        let mut input = String::new();
        std::io::stdin()
            .read_to_string(&mut input)
            .map_err(|e| format!("no se pudo leer stdin: {e}"))?;
        Ok(input)
    } else {
        let bytes =
            std::fs::read(path).map_err(|e| format!("no se pudo leer la entrada {path}: {e}"))?;
        if bytes.len() as u64 > 8 * 1024 * 1024 {
            return Err("la entrada supera el límite de 8 MiB".into());
        }
        String::from_utf8(bytes).map_err(|e| format!("la entrada debe ser UTF-8: {e}"))
    }
}

fn run_cache(args: Vec<String>) -> Result<(), String> {
    let Some(operation) = args.first().map(String::as_str) else {
        return Err(format!("falta la operación de cache\n{HELP}"));
    };
    if !matches!(
        operation,
        "status" | "diff" | "validate" | "create" | "update"
    ) {
        return Err(format!(
            "operación de cache desconocida: {operation}\n{HELP}"
        ));
    }
    let mut positional = Vec::new();
    let mut input = None;
    let mut include_mermaid = false;
    let mut include_graph = false;
    let mut index = 1;
    while index < args.len() {
        match args[index].as_str() {
            "--input" => {
                if input.is_some() {
                    return Err("--input solo puede indicarse una vez".into());
                }
                index += 1;
                input = Some(args.get(index).ok_or("falta el valor de --input")?.clone());
            }
            "--mermaid" if operation == "validate" => include_mermaid = true,
            "--graph" if operation == "validate" => include_graph = true,
            option if option.starts_with('-') && option != "-" => {
                return Err(format!(
                    "opción desconocida para cache {operation}: {option}"
                ));
            }
            value => positional.push(value.to_string()),
        }
        index += 1;
    }
    if positional.len() > 1 {
        return Err(format!(
            "argumentos inválidos para cache {operation}\n{HELP}"
        ));
    }
    if matches!(operation, "create" | "update") && input.is_none() {
        return Err(format!("cache {operation} requiere --input FILE|-"));
    }
    if operation == "validate" && input.is_none() {
        return Err("cache validate requiere --input FILE|-".into());
    }
    if matches!(operation, "status" | "diff") && input.is_some() {
        return Err(format!("cache {operation} no admite --input"));
    }
    let path = positional.first().map(String::as_str).unwrap_or(".");
    let db_path = arch_query::resolve_db_path()?;
    if matches!(operation, "status" | "validate") && !db_path.exists() {
        // A missing DB is a valid `none` state, not an I/O error.  Use an
        // in-memory empty schema solely to compute the project scan/review;
        // no file is created and no user cache is touched.
        let conn = cache::init_db_for_maintenance(Path::new(":memory:"))?;
        if operation == "status" {
            return json_print(&cache_maintenance::status(&conn, path)?);
        }
        let request =
            cache_maintenance::parse_save_request(&read_input(input.as_deref().unwrap())?)?;
        return json_print(&cache_maintenance::validate(
            &conn,
            path,
            &request,
            include_mermaid,
            include_graph,
        )?);
    }
    if matches!(operation, "status" | "diff" | "validate") {
        // Do not create or migrate a database for read-only maintenance.
        let conn = arch_query::open_readonly(&db_path)?;
        if operation == "status" {
            return json_print(&cache_maintenance::status(&conn, path)?);
        }
        if operation == "diff" {
            return json_print(&cache_maintenance::diff(&conn, path)?);
        }
        let request =
            cache_maintenance::parse_save_request(&read_input(input.as_deref().unwrap())?)?;
        return json_print(&cache_maintenance::validate(
            &conn,
            path,
            &request,
            include_mermaid,
            include_graph,
        )?);
    }
    let request = cache_maintenance::parse_save_request(&read_input(input.as_deref().unwrap())?)?;
    let operation = if operation == "create" {
        cache_maintenance::CacheOperation::Create
    } else {
        cache_maintenance::CacheOperation::Update
    };
    if !db_path.exists() {
        let empty = cache::init_db_for_maintenance(Path::new(":memory:"))?;
        cache_maintenance::preflight_new_database(&empty, path, operation, &request)?;
    }
    let conn = cache::open_writable_cache(&db_path)?;
    let item = cache_maintenance::save(&conn, path, operation, &request)?;
    json_print(&item)
}

/// `locate <query> [path]`: la última ruta posicional (si es ruta) es el
/// proyecto y el resto se une como consulta multi-palabra. Sin ruta
/// reconocida, todos los posicionales forman la consulta y el proyecto es `.`.
fn run_locate(
    positional: Vec<String>,
    format: &str,
    limit: usize,
    live: bool,
) -> Result<(), String> {
    let (query, path) = match positional.split_last() {
        None => return Err(format!("locate requiere una búsqueda\n{HELP}")),
        Some((last, rest)) if !rest.is_empty() && is_path(last) => (rest.join(" "), last.as_str()),
        Some(_) => (positional.join(" "), "."),
    };
    let conn = arch_query::open_readonly(&arch_query::resolve_db_path()?)?;
    let output = arch_query::locate(&conn, path, &query, format, limit, live)?;
    println!("{output}");
    Ok(())
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_else(|| "--help".into());
    if matches!(cmd.as_str(), "--help" | "-h" | "help") {
        println!("{HELP}");
        return Ok(());
    }
    if cmd == "cache" {
        return run_cache(args.collect());
    }
    let mut positional = Vec::new();
    let mut format = None;
    let mut god_threshold = None;
    let mut limit = None;
    let mut live = false;
    let mut mcp_project: Option<String> = None;
    while let Some(arg) = args.next() {
        if arg == "--format" {
            if format.is_some() {
                return Err("--format solo puede indicarse una vez".into());
            }
            format = Some(args.next().ok_or("falta el valor de --format")?);
        } else if arg == "--god-threshold" {
            if god_threshold.is_some() {
                return Err("--god-threshold solo puede indicarse una vez".into());
            }
            let value = args.next().ok_or("falta el valor de --god-threshold")?;
            let parsed: usize = value
                .parse()
                .map_err(|_| format!("--god-threshold debe ser un entero positivo: {value}"))?;
            if parsed == 0 {
                return Err("--god-threshold debe ser al menos 1".into());
            }
            god_threshold = Some(parsed);
        } else if arg == "--limit" {
            if limit.is_some() {
                return Err("--limit solo puede indicarse una vez".into());
            }
            let value = args.next().ok_or("falta el valor de --limit")?;
            let parsed: usize = value
                .parse()
                .map_err(|_| format!("--limit debe ser un entero positivo: {value}"))?;
            if parsed == 0 {
                return Err("--limit debe ser al menos 1".into());
            }
            limit = Some(parsed);
        } else if arg == "--live" {
            if live {
                return Err("--live solo puede indicarse una vez".into());
            }
            live = true;
        } else if arg == "--project" {
            if mcp_project.is_some() {
                return Err("--project solo puede indicarse una vez".into());
            }
            mcp_project = Some(args.next().ok_or("falta el valor de --project")?);
        } else if arg.starts_with('-') {
            return Err(format!("opción desconocida: {arg}"));
        } else {
            positional.push(arg);
        }
    }
    if format.is_some() && !matches!(cmd.as_str(), "map" | "flows" | "health" | "locate") {
        return Err("--format solo se admite en map, flows, health y locate".into());
    }
    if god_threshold.is_some() && cmd != "health" {
        return Err("--god-threshold solo se admite en health".into());
    }
    if limit.is_some() && cmd != "locate" {
        return Err("--limit solo se admite en locate".into());
    }
    if live && cmd != "locate" {
        return Err("--live solo se admite en locate".into());
    }
    if mcp_project.is_some() && cmd != "mcp" {
        return Err("--project solo se admite en mcp".into());
    }
    if cmd == "locate" {
        return run_locate(
            positional,
            format.as_deref().unwrap_or("markdown"),
            limit.unwrap_or(diagram_projects_lib::locate::DEFAULT_LOCATE_LIMIT),
            live,
        );
    }
    let fmt = format.as_deref().unwrap_or("markdown");
    let (key, path) = match cmd.as_str() {
        "projects" | "mcp" if positional.is_empty() => (None, "."),
        "map" | "health" if positional.len() <= 1 => {
            (None, positional.first().map(String::as_str).unwrap_or("."))
        }
        "component" if (1..=2).contains(&positional.len()) => (
            Some(positional[0].as_str()),
            positional.get(1).map(String::as_str).unwrap_or("."),
        ),
        "wiki" | "flows" if positional.len() <= 2 => match positional.as_slice() {
            [] => (None, "."),
            [a] if is_path(a) => (None, a.as_str()),
            [a] => (Some(a.as_str()), "."),
            [a, b] if !is_path(a) => (Some(a.as_str()), b.as_str()),
            _ => return Err(format!("argumentos inválidos para {cmd}\n{HELP}")),
        },
        _ => return Err(format!("comando o argumentos inválidos: {cmd}\n{HELP}")),
    };
    let conn = arch_query::open_readonly(&arch_query::resolve_db_path()?)?;
    let output = match cmd.as_str() {
        "projects" => arch_query::list_projects(&conn)?,
        "map" => arch_query::get_architecture_map(&conn, path, fmt)?,
        "component" => arch_query::get_component_context(&conn, path, key.unwrap())?,
        "wiki" => arch_query::get_subsystem_wiki(&conn, path, key)?,
        "flows" => arch_query::get_sequence_flows(&conn, path, key, fmt)?,
        "health" => match god_threshold {
            Some(threshold) => {
                arch_query::get_arch_health_with_threshold(&conn, path, fmt, threshold)?
            }
            None => arch_query::get_arch_health(&conn, path, fmt)?,
        },
        "mcp" => {
            let scoped = mcp_project.or_else(|| {
                std::env::var("ARCHVIEW_MCP_PROJECT")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            });
            return mcp::run_stdio_scoped(&conn, scoped.as_deref());
        }
        _ => unreachable!(),
    };
    if matches!(cmd.as_str(), "map" | "component" | "wiki" | "flows") {
        if let Some(warning) = arch_query::cache_freshness_warning(&conn, path) {
            eprintln!("{warning}");
        }
    }
    println!("{output}");
    Ok(())
}
fn main() {
    if let Err(err) = run() {
        if std::env::args().nth(1).as_deref() == Some("cache") {
            eprintln!("{}", serde_json::json!({"error": err, "ok": false}));
        } else {
            eprintln!("Error: {err}");
        }
        std::process::exit(1);
    }
}
