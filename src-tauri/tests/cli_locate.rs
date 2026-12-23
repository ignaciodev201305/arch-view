use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use tempfile::TempDir;

fn cli_bin() -> &'static str {
    env!("CARGO_BIN_EXE_arch-view-cli")
}

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn run_cli(db_path: &Path, args: &[&str], stdin_data: Option<&str>) -> Output {
    let mut cmd = Command::new(cli_bin());
    cmd.args(args)
        .env("ARCHVIEW_DB_PATH", db_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().expect("failed to spawn arch-view-cli");
    if let Some(input) = stdin_data {
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
    }
    child.wait_with_output().expect("failed to wait on cli")
}

fn run_cli_json(db_path: &Path, args: &[&str]) -> Value {
    let output = run_cli(db_path, args, None);
    assert!(
        output.status.success(),
        "cli {:?} failed.\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        panic!(
            "invalid json from cli {:?}: {e}\nstdout: {}",
            args,
            String::from_utf8_lossy(&output.stdout)
        )
    })
}

/// Proyecto temporal con fuentes Rust, TS y Python; `hidden.py` no tiene nodo.
fn setup_project() -> (TempDir, PathBuf, PathBuf, String) {
    let dir = TempDir::new().unwrap();
    let project = dir.path().join("demo");
    write_file(
        &project.join("src/api.rs"),
        "// punto de entrada\n\n#[tauri::command]\npub fn guardar_imagen(ruta: String) -> String {\n    ruta\n}\n",
    );
    write_file(
        &project.join("src/panel.tsx"),
        "export function ResumenPanel() {\n  const [abierto, setAbierto] = useState(false);\n  return null;\n}\n",
    );
    write_file(
        &project.join("src/herramientas.py"),
        "class GestorPedidos:\n    def procesar(self, pedido):\n        return pedido\n",
    );
    let db = dir.path().join("archview.db");
    let project_str = project.to_string_lossy().into_owned();
    (dir, project, db, project_str)
}

fn sample_graph() -> Value {
    json!({
        "explanation": "Arquitectura de integración para locate",
        "groups": [{"id": "core", "label": "Núcleo"}],
        "nodes": [
            {
                "id": "api",
                "label": "API",
                "groupId": "core",
                "shape": "box",
                "path": "src/api.rs",
                "summary": "Comandos de guardado de imágenes"
            }
        ],
        "edges": []
    })
}

fn create_initial_cache(db: &Path, project_str: &str) {
    let status = run_cli_json(db, &["cache", "status", project_str]);
    assert_eq!(status["status"], "none");
    let request = json!({
        "graph": sample_graph(),
        "review": status["review"],
        "model": "test-agent"
    })
    .to_string();
    let output = run_cli(
        db,
        &["cache", "create", project_str, "--input", "-"],
        Some(&request),
    );
    assert!(
        output.status.success(),
        "cache create failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn cli_locate_finds_graph_and_symbols_with_defaults() {
    let (_dir, _project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    // Markdown por defecto: componente exacto primero, símbolos después.
    let markdown = run_cli(&db, &["locate", "api", &project_str], None);
    assert!(markdown.status.success(), "{markdown:?}");
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(text.contains("# Locate: «api»"), "{text}");
    assert!(text.contains("Componente: API (`api`)"), "{text}");
    assert!(text.contains("coincidencia exacta"), "{text}");

    // JSON con ruta: símbolo tauri::command con ruta:línea.
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "guardar",
            "imagen",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert_eq!(report["symbolIndexAvailable"], true);
    let symbols: Vec<&Value> = report["results"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["resultType"] == "symbol")
        .collect();
    assert!(
        symbols.iter().any(|s| s["id"] == "guardar_imagen"
            && s["kind"] == "command"
            && s["path"] == "src/api.rs"
            && s["line"] == 4),
        "{report}"
    );

    // Archivos sin nodo en el grafo (React y Python) son localizables.
    let react = run_cli_json(
        &db,
        &["locate", "ResumenPanel", &project_str, "--format", "json"],
    );
    assert!(
        react["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["resultType"] == "symbol"
                && r["kind"] == "component"
                && r["path"] == "src/panel.tsx"),
        "{react}"
    );
    let python = run_cli_json(
        &db,
        &[
            "locate",
            "procesar pedido",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert!(
        python["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == "procesar"
                && r["kind"] == "method"
                && r["path"] == "src/herramientas.py"),
        "{python}"
    );
}

#[test]
fn cli_locate_limit_format_and_errors() {
    let (_dir, _project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    // Varios símbolos coinciden con "guardar imagen": el límite acota.
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "guardar",
            "imagen",
            &project_str,
            "--format",
            "json",
            "--limit",
            "1",
        ],
    );
    assert_eq!(report["returned"], 1);
    assert_eq!(report["limit"], 1);
    assert_eq!(report["truncated"], true);
    assert!(report["totalMatches"].as_i64().unwrap() >= 2);

    // Consultas con acentos y mayúsculas encuentran el resumen del nodo.
    let accented = run_cli_json(
        &db,
        &[
            "locate",
            "GUARDADO",
            "de",
            "imágenes",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert!(
        accented["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["resultType"] == "component" && r["id"] == "api"),
        "{accented}"
    );

    // Errores: formato desconocido, límite inválido y consulta vacía.
    let bad_format = run_cli(
        &db,
        &["locate", "api", &project_str, "--format", "yaml"],
        None,
    );
    assert!(!bad_format.status.success());
    let bad_limit = run_cli(&db, &["locate", "api", &project_str, "--limit", "0"], None);
    assert!(!bad_limit.status.success());
    let empty = run_cli(&db, &["locate", "   ", &project_str], None);
    assert!(!empty.status.success());
    // --limit solo se admite en locate.
    let misplaced = run_cli(&db, &["health", &project_str, "--limit", "5"], None);
    assert!(!misplaced.status.success());

    // Proyecto sin base: error claro y sin crear el archivo.
    let missing_db = db.parent().unwrap().join("missing.db");
    let uncached = run_cli(&missing_db, &["locate", "api", &project_str], None);
    assert!(!uncached.status.success());
    assert!(
        String::from_utf8_lossy(&uncached.stderr).contains("solo lectura"),
        "stderr inesperado: {}",
        String::from_utf8_lossy(&uncached.stderr)
    );
    assert!(!missing_db.exists(), "locate no debe crear la base");
}

#[test]
fn cli_locate_symbol_index_follows_cache_updates() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    // Cambia el archivo: el símbolo cambia de línea tras cache update.
    write_file(
        &project.join("src/api.rs"),
        "// comentario extra\n// segunda línea\n\n#[tauri::command]\npub fn guardar_imagen(ruta: String) -> String {\n    ruta\n}\n",
    );
    let diff = run_cli_json(&db, &["cache", "diff", &project_str]);
    let request = json!({
        "review": diff["review"],
        "snapshotOnly": true
    })
    .to_string();
    let update = run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&request),
    );
    assert!(
        update.status.success(),
        "cache update falló: {}",
        String::from_utf8_lossy(&update.stderr)
    );

    let report = run_cli_json(
        &db,
        &[
            "locate",
            "guardar",
            "imagen",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert!(
        report["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == "guardar_imagen" && r["line"] == 5),
        "el símbolo debe moverse a la línea 5: {report}"
    );

    // Renombrar el archivo mueve los símbolos a la nueva ruta; el nodo del
    // grafo que apuntaba a la ruta vieja requiere un parche revisado (un
    // snapshotOnly solo no puede reparar la referencia).
    fs::rename(project.join("src/api.rs"), project.join("src/nuevo_api.rs")).unwrap();
    let diff = run_cli_json(&db, &["cache", "diff", &project_str]);
    let request = json!({
        "review": diff["review"],
        "patch": {
            "nodes": {
                "upsert": [{
                    "id": "api",
                    "label": "API",
                    "groupId": "core",
                    "shape": "box",
                    "path": "src/nuevo_api.rs",
                    "summary": "Comandos de guardado de imágenes"
                }]
            }
        }
    })
    .to_string();
    let update = run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&request),
    );
    assert!(
        update.status.success(),
        "cache update falló: {}",
        String::from_utf8_lossy(&update.stderr)
    );
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "guardar",
            "imagen",
            &project_str,
            "--format",
            "json",
        ],
    );
    let paths: Vec<&str> = report["results"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["resultType"] == "symbol")
        .map(|r| r["path"].as_str().unwrap())
        .collect();
    assert!(
        !paths.contains(&"src/api.rs") && paths.contains(&"src/nuevo_api.rs"),
        "{report}"
    );
}

#[test]
fn cli_locate_works_without_symbol_tables_and_shows_suggestion() {
    // Base legacy sin tablas de símbolos: locate sigue funcionando (solo grafo).
    let (_dir, _project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    {
        use diagram_projects_lib::cache;
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        conn.execute_batch(
            "DROP TABLE symbol_index; DROP TABLE symbol_index_files; DROP TABLE symbol_index_meta;",
        )
        .unwrap();
    }
    let report = run_cli_json(&db, &["locate", "api", &project_str, "--format", "json"]);
    assert_eq!(report["symbolIndexAvailable"], false);
    assert!(
        report["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["resultType"] == "component" && r["id"] == "api"),
        "{report}"
    );
    let markdown = run_cli(&db, &["locate", "api", &project_str], None);
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(text.contains("Índice de símbolos: no disponible"), "{text}");
    // Y la consulta no recrea las tablas: se comprueba con una conexión
    // directa, sin `init_db_for_maintenance` (que ejecutaría ensure_schema).
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let exists: i64 = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'symbol_index')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 0);
    }
}

#[test]
fn locate_without_path_keeps_the_entire_query() {
    let (_dir, project, db, root) = setup_project();
    create_initial_cache(&db, &root);
    for args in [
        vec!["guardar imagen"],
        vec!["guardar", "imagen"],
        vec!["src"],
    ] {
        let output = Command::new(cli_bin())
            .current_dir(&project)
            .env("ARCHVIEW_DB_PATH", &db)
            .arg("locate")
            .args(&args)
            .args(["--format", "json"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["query"], args.join(" "));
    }
}
