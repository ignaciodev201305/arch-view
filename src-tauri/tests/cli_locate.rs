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
    // Sin tablas, una consulta que solo existía como símbolo no da error:
    // devuelve cero coincidencias (no mapeado, no inexistente).
    let before = fs::read(&db).unwrap();
    let symbolless = run_cli_json(
        &db,
        &[
            "locate",
            "ResumenPanel",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert_eq!(symbolless["totalMatches"], 0);
    assert!(symbolless["results"].as_array().unwrap().is_empty());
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
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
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

// --- Tests dorados del desacople cache/DB -----------------------------------
//
// `locate` siempre sirve desde la caché y nunca escribe la base: estos tests
// fijan ese contrato antes de añadir frescura estructurada y verificación.

/// Caché fresca con coincidencia: resultados normales, sin aviso y con la
/// base idéntica tras la consulta.
#[test]
fn cli_locate_fresh_cache_hit_keeps_db_untouched() {
    let (_dir, _project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    let before = fs::read(&db).unwrap();
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "guardar_imagen",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert_eq!(report["symbolIndexAvailable"], true);
    assert!(
        report["warning"].is_null(),
        "caché fresca: sin aviso de desactualización, {report}"
    );
    assert!(report["results"].as_array().unwrap().iter().any(|r| r["id"]
        == "guardar_imagen"
        && r["path"] == "src/api.rs"
        && r["line"] == 4));
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}

/// Archivo modificado tras cachear: un símbolo nuevo solo en vivo es
/// invisible para `locate` (no mapeado) y el símbolo viejo sigue devolviendo
/// la línea cacheada. La consulta no repara nada por sí sola.
#[test]
fn cli_locate_stale_edits_stay_invisible_until_cache_update() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    // En vivo: un símbolo nuevo y el viejo movido de línea.
    write_file(
        &project.join("src/api.rs"),
        "// comentario nuevo\n\npub fn exportar_png() -> String {\n    String::new()\n}\n\n#[tauri::command]\npub fn guardar_imagen(ruta: String) -> String {\n    ruta\n}\n",
    );
    let before = fs::read(&db).unwrap();
    let live_only = run_cli_json(
        &db,
        &["locate", "exportar_png", &project_str, "--format", "json"],
    );
    assert_eq!(
        live_only["totalMatches"], 0,
        "un símbolo solo en vivo no puede verse desde la caché: {live_only}"
    );
    assert!(live_only["results"].as_array().unwrap().is_empty());
    // El viejo sigue en la posición cacheada (línea 4), no en la viva (10).
    let stale = run_cli_json(
        &db,
        &[
            "locate",
            "guardar_imagen",
            &project_str,
            "--format",
            "json",
        ],
    );
    let symbol = stale["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "guardar_imagen")
        .expect("el símbolo cacheado sigue visible");
    assert_eq!(symbol["line"], 4);
    assert_eq!(
        stale["warning"].as_str().unwrap_or_default(),
        "⚠️ Caché desactualizada: el código cambió desde la última generación; usa $arch-view-cache para revisarla incrementalmente."
    );
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}

/// Archivo borrado tras cachear: `locate` sigue respondiendo desde la caché
/// (el símbolo sigue listado) y avisa que la caché está desactualizada.
#[test]
fn cli_locate_deleted_file_still_served_from_cache() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    fs::remove_file(project.join("src/herramientas.py")).unwrap();
    let before = fs::read(&db).unwrap();
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "procesar",
            "pedido",
            &project_str,
            "--format",
            "json",
        ],
    );
    assert!(
        report["results"].as_array().unwrap().iter().any(|r| r["id"]
            == "procesar"
            && r["path"] == "src/herramientas.py"),
        "el símbolo del archivo borrado sigue en la caché: {report}"
    );
    assert!(report["warning"]
        .as_str()
        .unwrap_or_default()
        .contains("Caché desactualizada"));
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}

/// Frescura estructurada en la ruta real de guardado: `cacheStatus`,
/// `baselineRequired` y `changedFiles` acompañan a `warning`, y el markdown
/// siempre muestra la línea de estado de la caché.
#[test]
fn cli_locate_reports_structured_cache_freshness() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    let fresh = run_cli_json(&db, &["locate", "api", &project_str, "--format", "json"]);
    assert_eq!(fresh["cacheStatus"], "fresh");
    assert_eq!(fresh["baselineRequired"], false);
    assert_eq!(fresh["changedFiles"], 0);
    assert!(fresh["warning"].is_null(), "{fresh}");
    let markdown = run_cli(&db, &["locate", "api", &project_str], None);
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(
        text.contains("- Caché: fresh (al día con el código actual)"),
        "{text}"
    );

    // Un archivo modificado: stale con un archivo contado.
    write_file(
        &project.join("src/api.rs"),
        "// comentario extra\n\n#[tauri::command]\npub fn guardar_imagen(ruta: String) -> String {\n    ruta\n}\n",
    );
    let stale = run_cli_json(&db, &["locate", "api", &project_str, "--format", "json"]);
    assert_eq!(stale["cacheStatus"], "stale");
    assert_eq!(stale["baselineRequired"], false);
    assert_eq!(stale["changedFiles"], 1);
    assert!(stale["warning"]
        .as_str()
        .unwrap_or_default()
        .contains("Caché desactualizada"));
    let markdown = run_cli(&db, &["locate", "api", &project_str], None);
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(
        text.contains("- Caché: stale (1 archivo cambió desde la generación guardada)"),
        "{text}"
    );

    // Modificado más uno borrado: la cuenta suma ambos.
    fs::remove_file(project.join("src/herramientas.py")).unwrap();
    let both = run_cli_json(&db, &["locate", "api", &project_str, "--format", "json"]);
    assert_eq!(both["cacheStatus"], "stale");
    assert_eq!(both["changedFiles"], 2);
    let markdown = run_cli(&db, &["locate", "api", &project_str], None);
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(
        text.contains("- Caché: stale (2 archivos cambiaron desde la generación guardada)"),
        "{text}"
    );

    // El vacío no afirma ausencia.
    let empty = run_cli_json(
        &db,
        &["locate", "zzz_inexistente_zzz", &project_str, "--format", "json"],
    );
    assert_eq!(empty["totalMatches"], 0);
    let markdown = run_cli(&db, &["locate", "zzz_inexistente_zzz", &project_str], None);
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(text.contains("Sin coincidencias en la caché (no mapeado)."), "{text}");
    assert!(text.contains("«No mapeado» no significa «no existe»"), "{text}");
    assert!(text.contains("actualiza la caché"), "{text}");
}

/// Verificación por resultado: cada símbolo devuelto se comprueba contra el
/// archivo vivo; los resultados del grafo quedan `unverified` en esta fase.
#[test]
fn cli_locate_verifies_returned_symbols_against_live_files() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    let before = fs::read(&db).unwrap();
    let find_symbol = |report: &Value, id: &str| {
        report["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["resultType"] == "symbol" && r["id"] == id)
            .unwrap_or_else(|| panic!("falta el símbolo {id}: {report}"))
            .clone()
    };

    // Vigente: la línea cacheada sigue definiendo el símbolo.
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
    let verified = find_symbol(&report, "guardar_imagen");
    assert_eq!(verified["source"], "cache");
    assert_eq!(verified["verification"], "verified");
    assert!(verified["verificationReason"].is_null(), "{verified}");

    // Componente del grafo: unverified en esta fase.
    let report = run_cli_json(&db, &["locate", "api", &project_str, "--format", "json"]);
    let component = report["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["resultType"] == "component" && r["id"] == "api")
        .unwrap()
        .clone();
    assert_eq!(component["verification"], "unverified", "{component}");
    assert!(component["verificationReason"].is_string());

    // Modificado tras cachear: la línea 4 ya no contiene el símbolo.
    write_file(
        &project.join("src/api.rs"),
        "// comentario nuevo\n// segunda línea\n\n#[tauri::command]\npub fn guardar_imagen(ruta: String) -> String {\n    ruta\n}\n",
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
    let stale = find_symbol(&report, "guardar_imagen");
    assert_eq!(stale["verification"], "stale_line", "{stale}");
    assert!(stale["verificationReason"]
        .as_str()
        .unwrap_or_default()
        .contains("ya no contiene"));

    // Borrado tras cachear: missing_file.
    fs::remove_file(project.join("src/herramientas.py")).unwrap();
    let report = run_cli_json(
        &db,
        &[
            "locate",
            "procesar",
            "pedido",
            &project_str,
            "--format",
            "json",
        ],
    );
    let missing = find_symbol(&report, "procesar");
    assert_eq!(missing["verification"], "missing_file", "{missing}");
    assert!(missing["verificationReason"]
        .as_str()
        .unwrap_or_default()
        .contains("ya no existe"));

    // El markdown muestra la verificación de cada símbolo.
    let markdown = run_cli(
        &db,
        &["locate", "guardar", "imagen", &project_str],
        None,
    );
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(text.contains("- Verificación: stale_line"), "{text}");
    assert!(text.contains("ya no contiene"), "{text}");

    // La verificación jamás escribe la base.
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}

/// Fallback vivo ópt-in: `--live` encuentra símbolos nuevos que la caché no
/// conoce; el default sigue consultando solo la caché.
#[test]
fn cli_locate_live_fallback_is_opt_in_and_read_only() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    // Símbolo nuevo solo en el código vivo.
    write_file(
        &project.join("src/nuevo.ts"),
        "export function sincronizar() {}\n",
    );
    let before = fs::read(&db).unwrap();

    // Gate: sin --live el símbolo es invisible (no mapeado) y los campos de
    // cobertura del escaneo vivo no se serializan.
    let cached = run_cli_json(
        &db,
        &["locate", "sincronizar", &project_str, "--format", "json"],
    );
    assert_eq!(cached["totalMatches"], 0);
    assert_eq!(cached["liveFallback"], false);
    assert!(cached["liveScanTruncated"].is_null());
    assert!(cached["liveFilesScanned"].is_null());
    assert!(cached["liveFilesSkipped"].is_null());

    // Con --live aparece marcado live/verified y la cobertura del escaneo
    // se reporta completa (proyecto chico: sin truncado).
    let live = run_cli_json(
        &db,
        &[
            "locate",
            "sincronizar",
            &project_str,
            "--format",
            "json",
            "--live",
        ],
    );
    assert_eq!(live["liveFallback"], true);
    assert_eq!(live["liveScanTruncated"], false);
    assert!(live["liveFilesScanned"].as_i64().unwrap() >= 1);
    assert_eq!(live["liveFilesSkipped"], 0);
    let found = live["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "sincronizar")
        .unwrap_or_else(|| panic!("falta sincronizar: {live}"));
    assert_eq!(found["source"], "live");
    assert_eq!(found["verification"], "verified");
    assert_eq!(found["path"], "src/nuevo.ts");

    // El markdown anuncia la búsqueda en vivo.
    let markdown = run_cli(
        &db,
        &["locate", "sincronizar", &project_str, "--live"],
        None,
    );
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(text.contains("Búsqueda en vivo: activada"), "{text}");

    // --live solo se admite en locate.
    let misplaced = run_cli(&db, &["health", &project_str, "--live"], None);
    assert!(!misplaced.status.success());

    // El fallback jamás escribe la base.
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}

/// Escaneo vivo completo a través de la CLI real: un archivo nuevo en
/// posición alfabética tardía (`z_new_results.py`) se encuentra por el tier
/// de cambiados aunque 210 archivos con afinidad de ruta (`a_test_*`)
/// ordenen antes; el tope de archivos trunca el escaneo y el informe lo
/// declara en `liveScanTruncated`/`liveFilesScanned`/`liveFilesSkipped`,
/// en `warning` y en el markdown, sin escribir la base.
#[test]
fn cli_locate_live_prioritizes_changed_files_and_reports_truncation() {
    let (_dir, project, db, project_str) = setup_project();
    // Archivos con afinidad de ruta creados ANTES de la caché inicial: el
    // snapshot los registra como sin cambios (tier 2, no cambiados).
    const CROWD: usize = 210;
    for index in 0..CROWD {
        write_file(
            &project.join(format!("a_test_{index:03}.py")),
            &format!("def caso_{index:03}():\n    return {index}\n"),
        );
    }
    create_initial_cache(&db, &project_str);
    // Archivo nuevo en posición alfabética tardía: solo existe en vivo.
    write_file(
        &project.join("z_new_results.py"),
        "def results_aggregate():\n    return []\n",
    );
    let before = fs::read(&db).unwrap();

    // Sin --live: sin campos de cobertura y el símbolo nuevo sigue
    // invisible (no mapeado).
    let cached = run_cli_json(
        &db,
        &["locate", "test", "results", &project_str, "--format", "json"],
    );
    assert!(cached["liveScanTruncated"].is_null());
    assert!(cached["liveFilesScanned"].is_null());
    assert!(cached["liveFilesSkipped"].is_null());
    assert!(cached["results"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["id"] != "results_aggregate"));

    // Con --live el tier de cambiados lo lee antes que los CROWD a_test_*.
    let live = run_cli_json(
        &db,
        &[
            "locate",
            "test",
            "results",
            &project_str,
            "--format",
            "json",
            "--live",
        ],
    );
    let found = live["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "results_aggregate")
        .unwrap_or_else(|| panic!("falta results_aggregate: {live}"));
    assert_eq!(found["source"], "live");
    assert_eq!(found["verification"], "verified");
    assert_eq!(found["path"], "z_new_results.py");
    assert_eq!(live["liveScanTruncated"], true);
    assert_eq!(live["liveFilesScanned"], 200);
    assert!(live["liveFilesSkipped"].as_i64().unwrap() > 0);
    assert!(
        live["warning"]
            .as_str()
            .unwrap_or_default()
            .contains("Búsqueda en vivo truncada"),
        "{live}"
    );

    // El markdown avisa el truncado con los contadores.
    let markdown = run_cli(
        &db,
        &["locate", "test", "results", &project_str, "--live"],
        None,
    );
    let text = String::from_utf8(markdown.stdout).unwrap();
    assert!(
        text.contains("Búsqueda en vivo: truncada por los topes de alcance"),
        "{text}"
    );
    assert!(text.contains("no son exhaustivos"), "{text}");

    // La consulta priorizada jamás escribe la base.
    assert_eq!(fs::read(&db).unwrap(), before, "locate no debe escribir la DB");
}
