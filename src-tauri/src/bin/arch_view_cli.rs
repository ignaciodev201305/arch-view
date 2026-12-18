use diagram_projects_lib::{arch_query, mcp};
use std::path::Path;

const HELP: &str = "Uso: arch-view-cli <comando> [argumentos]\n\n  projects\n  map [path] [--format markdown|mermaid|json]\n  component <query> [path]\n  wiki [group_id] [path]\n  flows [flow_key] [path] [--format markdown|mermaid]\n  health [path] [--format markdown|json] [--god-threshold N]\n  mcp\n\nLa ruta predeterminada es el directorio actual. ARCHVIEW_DB_PATH permite elegir la caché.";

fn is_path(arg: &str) -> bool {
    arg == "." || arg.starts_with('/') || Path::new(arg).is_dir()
}
fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_else(|| "--help".into());
    if matches!(cmd.as_str(), "--help" | "-h" | "help") {
        println!("{HELP}");
        return Ok(());
    }
    let mut positional = Vec::new();
    let mut format = None;
    let mut god_threshold = None;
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
        } else if arg.starts_with('-') {
            return Err(format!("opción desconocida: {arg}"));
        } else {
            positional.push(arg);
        }
    }
    if format.is_some() && !matches!(cmd.as_str(), "map" | "flows" | "health") {
        return Err("--format solo se admite en map, flows y health".into());
    }
    if god_threshold.is_some() && cmd != "health" {
        return Err("--god-threshold solo se admite en health".into());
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
        "mcp" => return mcp::run_stdio(&conn),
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
        eprintln!("Error: {err}");
        std::process::exit(1);
    }
}
