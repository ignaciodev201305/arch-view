//! Índice local incremental de símbolos para `locate`.
//!
//! El índice vive en las tablas `symbol_index*` de la misma caché SQLite y se
//! mantiene exclusivamente dentro de la transacción existente de
//! `cache_maintenance::save` (create/update/snapshotOnly), comparando los
//! content hashes del escaneo que alimenta el snapshot para reextraer solo
//! lo cambiado. Nunca se persiste código fuente: solo `ruta:línea`, nombre,
//! tipo y lenguaje. No hay red ni LLM; las lecturas son confinadas y
//! reutilizan las exclusiones del escáner (sensibles, ignoradas,
//! `.gitignore`, directorios gestionados).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use crate::cache::table_exists;
use crate::files::{open_confined_file_prechecked, read_confined_from_open_file, ConfinedRoot};
use crate::models::ProjectScan;
pub use crate::symbol_extract::{extract_symbols, language_for_path, Symbol};
use sha2::{Digest, Sha256};

/// Versión del esquema del índice. Una fila `symbol_index_meta` con otra
/// versión (o ausente en una base con tablas legacy) provoca un reindexado
/// completo del proyecto en la siguiente escritura.
pub const SCHEMA_VERSION: i64 = 1;

/// Tamaño máximo de archivo indexado; los mayores se registran sin símbolos.
/// También es el tope de lectura de la verificación en vivo de `locate`.
pub(crate) const MAX_SYMBOL_FILE_BYTES: u64 = 1024 * 1024;

fn stored_schema_version(conn: &Connection, project_path: &str) -> Result<Option<i64>, String> {
    if !table_exists(conn, "symbol_index_meta")? {
        return Ok(None);
    }
    conn.query_row(
        "SELECT schema_version FROM symbol_index_meta WHERE project_path = ?1",
        params![project_path],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map_err(|e| format!("error leyendo la versión del índice de símbolos: {e}"))
}

/// Una versión anterior de la app puede guardar un diagrama sin actualizar
/// símbolos. No mezclar ese diagrama con definiciones de otro snapshot.
pub(crate) fn project_index_available(
    conn: &Connection,
    path: &str,
    hash: Option<&str>,
) -> Result<bool, String> {
    let Some(hash) = hash else { return Ok(false) };
    if !table_exists(conn, "symbol_index")? || !table_exists(conn, "symbol_index_meta")? {
        return Ok(false);
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM symbol_index_meta WHERE project_path = ?1 AND schema_version = ?2 AND content_hash = ?3)",
        params![path, SCHEMA_VERSION, hash], |row| row.get(0)
    ).map_err(|e| format!("error comprobando el índice de símbolos: {e}"))
}

/// Actualiza el índice de símbolos de un proyecto dentro de la transacción de
/// escritura del llamador (`cache_maintenance::save`). Compara los content
/// hashes del escaneo con los registrados en `symbol_index_files`:
///
/// - archivos nuevos o con contenido cambiado se reextraen (lectura confinada
///   con las mismas exclusiones del escáner);
/// - archivos eliminados o renombrados pierden sus filas (un renombre se ve
///   como eliminación de la ruta vieja + alta de la nueva);
/// - una versión del esquema distinta (índice legacy) fuerza un reindexado
///   completo;
/// - si cambia el contenido entre el escaneo y la extracción, se cancela
///   la escritura para evitar mezclar dos versiones del mismo archivo.
///
/// Solo persiste `ruta:línea`, nombre, tipo y lenguaje; nunca código fuente.
pub fn update_index(
    conn: &Connection,
    project_path: &str,
    scan: &ProjectScan,
    managed_dirs: &[std::path::PathBuf],
) -> Result<(), String> {
    let version = stored_schema_version(conn, project_path)?;
    if version != Some(SCHEMA_VERSION) {
        conn.execute(
            "DELETE FROM symbol_index WHERE project_path = ?1",
            params![project_path],
        )
        .map_err(|e| format!("error limpiando el índice de símbolos legacy: {e}"))?;
        conn.execute(
            "DELETE FROM symbol_index_files WHERE project_path = ?1",
            params![project_path],
        )
        .map_err(|e| format!("error limpiando el registro de símbolos legacy: {e}"))?;
    }
    let mut known: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, content_hash FROM symbol_index_files WHERE project_path = ?1")
            .map_err(|e| format!("error preparando el registro del índice: {e}"))?;
        let rows = stmt
            .query_map(params![project_path], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("error leyendo el registro del índice: {e}"))?;
        for row in rows {
            let (path, hash) =
                row.map_err(|e| format!("error leyendo el registro del índice: {e}"))?;
            known.insert(path, hash);
        }
    }
    let current: HashSet<&str> = scan.files.iter().map(|file| file.path.as_str()).collect();

    // Rutas desaparecidas del escaneo: eliminadas o renombradas.
    for path in known.keys() {
        if !current.contains(path.as_str()) {
            conn.execute(
                "DELETE FROM symbol_index WHERE project_path = ?1 AND path = ?2",
                params![project_path, path],
            )
            .map_err(|e| format!("error limpiando símbolos de {path}: {e}"))?;
            conn.execute(
                "DELETE FROM symbol_index_files WHERE project_path = ?1 AND path = ?2",
                params![project_path, path],
            )
            .map_err(|e| format!("error limpiando el registro de {path}: {e}"))?;
        }
    }

    let canonical_root = std::fs::canonicalize(Path::new(project_path))
        .map_err(|e| format!("no se pudo resolver {}: {e}", project_path))?;

    let root = ConfinedRoot::new(&canonical_root).ok_or("no se pudo abrir la raíz para indexar")?;
    let mut insert = conn
        .prepare(
            "INSERT OR IGNORE INTO symbol_index (project_path, path, line, name, kind, language)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )
        .map_err(|e| format!("error preparando la inserción de símbolos: {e}"))?;
    for file in &scan.files {
        if language_for_path(&file.path).is_none()
            || known.get(&file.path) == Some(&file.content_hash)
        {
            continue;
        }
        if known.contains_key(&file.path) {
            conn.execute(
                "DELETE FROM symbol_index WHERE project_path = ?1 AND path = ?2",
                params![project_path, file.path],
            )
            .map_err(|e| format!("error limpiando símbolos de {}: {e}", file.path))?;
        }
        record_file_hash(conn, project_path, &file.path, &file.content_hash)?;
        if file.size > MAX_SYMBOL_FILE_BYTES {
            continue;
        }
        // El escáner ya aplicó las exclusiones. Reabrir bajo la misma raíz
        // y verificar el contenido antes de extraer símbolos del snapshot.
        let bytes = open_confined_file_prechecked(
            &root,
            &canonical_root.join(&file.path),
            managed_dirs,
            MAX_SYMBOL_FILE_BYTES,
        )
        .and_then(|handle| read_confined_from_open_file(handle, MAX_SYMBOL_FILE_BYTES))
        .ok_or_else(|| format!("no se pudo releer {} para el índice de símbolos", file.path))?;
        if hex::encode(Sha256::digest(&bytes)) != file.content_hash {
            return Err(format!(
                "{} cambió al indexar. Vuelve a revisar la caché.",
                file.path
            ));
        }
        if bytes.contains(&0) {
            continue;
        }
        let Ok(content) = std::str::from_utf8(&bytes) else {
            continue;
        };
        for symbol in extract_symbols(&file.path, content) {
            insert
                .execute(params![
                    project_path,
                    file.path,
                    symbol.line as i64,
                    symbol.name,
                    symbol.kind,
                    symbol.language
                ])
                .map_err(|e| format!("error guardando símbolo de {}: {e}", file.path))?;
        }
    }

    conn.execute(
        "INSERT INTO symbol_index_meta (project_path, schema_version, content_hash) VALUES (?1, ?2, ?3)
         ON CONFLICT(project_path) DO UPDATE SET schema_version = excluded.schema_version, content_hash = excluded.content_hash",
        params![project_path, SCHEMA_VERSION, scan.content_hash],
    )
    .map_err(|e| format!("error guardando la versión del índice de símbolos: {e}"))?;
    Ok(())
}

fn record_file_hash(
    conn: &Connection,
    project_path: &str,
    path: &str,
    content_hash: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO symbol_index_files (project_path, path, content_hash) VALUES (?1, ?2, ?3) \
         ON CONFLICT(project_path, path) DO UPDATE SET content_hash = excluded.content_hash",
        params![project_path, path, content_hash],
    )
    .map_err(|e| format!("error guardando el registro de {path}: {e}"))?;
    Ok(())
}

/// Procesa el índice fila a fila sin materializar todos los símbolos en memoria.
pub(crate) fn visit_symbols(
    conn: &Connection,
    project_path: &str,
    mut visit: impl FnMut(String, Symbol),
) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, line, name, kind, language FROM symbol_index WHERE project_path = ?1",
        )
        .map_err(|e| format!("error preparando el índice de símbolos: {e}"))?;
    let rows = stmt
        .query_map(params![project_path], |row| {
            Ok((
                row.get(0)?,
                Symbol {
                    line: row.get(1)?,
                    name: row.get(2)?,
                    kind: row.get(3)?,
                    language: row.get(4)?,
                },
            ))
        })
        .map_err(|e| format!("error leyendo el índice de símbolos: {e}"))?;
    for row in rows {
        let (path, symbol) =
            row.map_err(|e| format!("error leyendo el índice de símbolos: {e}"))?;
        visit(path, symbol);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache_maintenance::{save, status, CacheOperation, SaveRequest};
    use crate::models::CachedDiagram;
    use rusqlite::Connection;
    use std::fs;
    use std::path::PathBuf;

    fn write(path: &PathBuf, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn sample_graph_json() -> String {
        serde_json::json!({
            "explanation": "Arquitectura de prueba suficientemente descriptiva",
            "groups": [{"id": "core", "label": "Core"}],
            "nodes": [
                {"id": "api", "label": "API", "groupId": "core", "shape": "box",
                 "path": "src/api.rs", "summary": "Punto de entrada"}
            ],
            "edges": []
        })
        .to_string()
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        write(&project.join("src/api.rs"), "pub fn api() {}\n");
        // Archivo con símbolos pero sin nodo en el grafo.
        write(
            &project.join("src/util.ts"),
            "export function utilitario() { return 1; }\n",
        );
        write(&project.join("docs/datos.txt"), "texto sin simbolos\n");
        let db = dir.path().join("cache.db");
        let conn = crate::cache::init_db_for_maintenance(&db).unwrap();
        let path = project.to_string_lossy().into_owned();
        (dir, project, conn, path)
    }

    fn request_for(conn: &Connection, path: &str) -> SaveRequest {
        let status = status(conn, path).unwrap();
        SaveRequest {
            graph: Some(serde_json::from_str(&sample_graph_json()).unwrap()),
            review: Some(status.review),
            ..SaveRequest::default()
        }
    }

    fn snapshot_request(conn: &Connection, path: &str) -> SaveRequest {
        let status = status(conn, path).unwrap();
        SaveRequest {
            snapshot_only: true,
            review: Some(status.review),
            ..SaveRequest::default()
        }
    }

    fn load_symbols_with_path(
        conn: &Connection,
        path: &str,
    ) -> Result<Vec<(String, Symbol)>, String> {
        let mut symbols = Vec::new();
        if table_exists(conn, "symbol_index")? {
            visit_symbols(conn, path, |p, s| symbols.push((p, s)))?;
        }
        Ok(symbols)
    }

    fn symbols_of(conn: &Connection, path: &str) -> Vec<(String, usize, String)> {
        load_symbols_with_path(conn, path)
            .unwrap()
            .into_iter()
            .map(|(p, s)| (p, s.line, s.name))
            .collect()
    }

    #[test]
    fn create_indexes_symbols_including_files_outside_graph() {
        let (_dir, _project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            symbols
                .iter()
                .any(|(p, line, name)| p == "src/api.rs" && *line == 1 && name == "api"),
            "{symbols:?}"
        );
        assert!(
            symbols
                .iter()
                .any(|(p, line, name)| p == "src/util.ts" && *line == 1 && name == "utilitario"),
            "los archivos fuera del grafo también se indexan: {symbols:?}"
        );
        assert_eq!(
            stored_schema_version(&conn, &path).unwrap(),
            Some(SCHEMA_VERSION)
        );
        // Otro proyecto no tiene símbolos.
        assert!(symbols_of(&conn, "/otro/proyecto").is_empty());
    }

    #[test]
    fn update_reindexes_changed_files_and_removes_deleted_ones() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();

        // Cambia api.rs: la función se mueve a la línea 3.
        write(
            &project.join("src/api.rs"),
            "// comentario nuevo\n\npub fn api() { utilitario(); }\n",
        );
        fs::remove_file(project.join("src/util.ts")).unwrap();
        write(
            &project.join("src/tools.py"),
            "class Herramientas:\n    def ejecutar(self):\n        pass\n",
        );
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            symbols
                .iter()
                .any(|(p, line, name)| p == "src/api.rs" && *line == 3 && name == "api"),
            "el cambio de línea debe reflejarse: {symbols:?}"
        );
        assert!(
            !symbols.iter().any(|(p, _, _)| p == "src/util.ts"),
            "el archivo eliminado pierde sus símbolos: {symbols:?}"
        );
        assert!(
            symbols
                .iter()
                .any(|(p, line, name)| p == "src/tools.py" && *line == 2 && name == "ejecutar"),
            "{symbols:?}"
        );
        assert!(symbols
            .iter()
            .any(|(p, _, name)| p == "src/tools.py" && name == "Herramientas"));
    }

    #[test]
    fn updating_one_file_leaves_unchanged_symbols_untouched() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_reindex BEFORE INSERT ON symbol_index
             WHEN NEW.path = 'src/util.ts'
             BEGIN SELECT RAISE(ABORT, 'unchanged file was reindexed'); END;",
        )
        .unwrap();
        write(&project.join("src/api.rs"), "pub fn changed() {}");
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(symbols.iter().any(|(_, _, name)| name == "changed"));
        assert!(symbols.iter().any(|(_, _, name)| name == "utilitario"));
    }

    #[test]
    fn rename_moves_symbols_to_the_new_path() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        fs::rename(project.join("src/util.ts"), project.join("src/helpers.ts")).unwrap();
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            !symbols.iter().any(|(p, _, _)| p == "src/util.ts"),
            "la ruta vieja desaparece: {symbols:?}"
        );
        assert!(
            symbols
                .iter()
                .any(|(p, _, name)| p == "src/helpers.ts" && name == "utilitario"),
            "{symbols:?}"
        );
    }

    #[test]
    fn legacy_schema_version_forces_full_reindex() {
        let (_dir, _project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        conn.execute(
            "UPDATE symbol_index_meta SET schema_version = 0 WHERE project_path = ?1",
            params![path],
        )
        .unwrap();
        conn.execute(
            "UPDATE symbol_index_files SET content_hash = 'viejo' WHERE project_path = ?1",
            params![path],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO symbol_index (project_path, path, line, name, kind, language) \
             VALUES (?1, 'src/fantasma.rs', 1, 'fantasma', 'function', 'rust')",
            params![path],
        )
        .unwrap();
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            !symbols.iter().any(|(_, _, name)| name == "fantasma"),
            "el reindexado completo limpia filas legacy: {symbols:?}"
        );
        assert!(
            symbols
                .iter()
                .any(|(p, _, name)| p == "src/api.rs" && name == "api"),
            "{symbols:?}"
        );
        assert_eq!(
            stored_schema_version(&conn, &path).unwrap(),
            Some(SCHEMA_VERSION)
        );
    }

    #[test]
    fn binary_files_are_recorded_without_symbols_and_no_crash() {
        let (_dir, project, conn, path) = fixture();
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        fs::write(
            project.join("src/binario.py"),
            b"def falso():\x00\xFF\xFE\n",
        )
        .unwrap();
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            !symbols.iter().any(|(_, _, name)| name == "falso"),
            "los binarios no producen símbolos: {symbols:?}"
        );
        let hash: String = conn
            .query_row(
                "SELECT content_hash FROM symbol_index_files \
                 WHERE project_path = ?1 AND path = 'src/binario.py'",
                params![path],
                |row| row.get(0),
            )
            .unwrap();
        let scan = crate::cache_maintenance::scan_project(&conn, &path).unwrap();
        let expected = scan
            .files
            .iter()
            .find(|f| f.path == "src/binario.py")
            .unwrap();
        assert_eq!(hash, expected.content_hash);
    }

    #[test]
    fn sensitive_and_ignored_files_never_enter_the_index() {
        let (_dir, project, conn, path) = fixture();
        write(&project.join(".gitignore"), "generado.rs\n");
        write(&project.join("generado.rs"), "pub fn generado() {}\n");
        write(&project.join(".env"), "API_KEY=x\n");
        write(
            &project.join("src/secrets.py"),
            "def filtrado():\n    pass\n",
        );
        save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        let symbols = symbols_of(&conn, &path);
        assert!(
            !symbols
                .iter()
                .any(|(p, _, _)| p == "generado.rs" || p == ".env" || p == "src/secrets.py"),
            "{symbols:?}"
        );
    }

    #[test]
    fn sqlite_error_during_symbol_insert_rolls_back_the_whole_save() {
        let (_dir, project, conn, path) = fixture();
        let created = save(
            &conn,
            &path,
            CacheOperation::Create,
            &request_for(&conn, &path),
        )
        .unwrap();
        // Un trigger que aborta la inserción de símbolos debe revertir el
        // guardado completo: grafo, snapshot e índice quedan como estaban.
        conn.execute_batch(
            "CREATE TRIGGER fail_symbol_insert BEFORE INSERT ON symbol_index \
             BEGIN SELECT RAISE(ABORT, 'rollback test'); END;",
        )
        .unwrap();
        write(&project.join("src/api.rs"), "pub fn api_v2() {}\n");
        assert!(save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .is_err());
        // La caché previa sigue intacta.
        let current = crate::cache::get_diagram(&conn, &path).unwrap().unwrap();
        assert_eq!(current.graph_json, created.graph_json);
        assert_eq!(current.generation, created.generation);
        // El índice conserva los símbolos de la generación anterior.
        let symbols = symbols_of(&conn, &path);
        assert!(
            symbols
                .iter()
                .any(|(p, line, name)| p == "src/api.rs" && *line == 1 && name == "api"),
            "{symbols:?}"
        );
        assert!(
            !symbols.iter().any(|(_, _, name)| name == "api_v2"),
            "{symbols:?}"
        );
        // Sin el trigger, la misma actualización avanza atómicamente.
        conn.execute_batch("DROP TRIGGER fail_symbol_insert;")
            .unwrap();
        save(
            &conn,
            &path,
            CacheOperation::Update,
            &snapshot_request(&conn, &path),
        )
        .unwrap();
        assert!(symbols_of(&conn, &path)
            .iter()
            .any(|(p, _, name)| p == "src/api.rs" && name == "api_v2"));
    }

    #[test]
    fn legacy_database_without_symbol_tables_recreates_and_refills() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        write(&project.join("src/api.rs"), "pub fn api() {}\n");
        let db = dir.path().join("legacy.db");
        let conn = crate::cache::init_db_for_maintenance(&db).unwrap();
        let path = project.to_string_lossy().into_owned();
        // Simula una base anterior a la creación del índice.
        conn.execute_batch(
            "DROP TABLE symbol_index; DROP TABLE symbol_index_files; DROP TABLE symbol_index_meta;",
        )
        .unwrap();
        assert!(!table_exists(&conn, "symbol_index").unwrap());
        let scan = crate::scanner::compute_tree_hash_and_scan(&project).unwrap();
        crate::cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: path.clone(),
                tree_hash: scan.tree_hash,
                model: "legacy".into(),
                explanation: "grafo legacy".into(),
                graph_json: sample_graph_json(),
                mermaid_code: "flowchart TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 1,
                ..Default::default()
            },
        )
        .unwrap();
        // La lectura es tolerante: sin tabla no hay símbolos ni error.
        assert!(load_symbols_with_path(&conn, &path).unwrap().is_empty());
        // La escritura recrea las tablas y rellena el índice.
        let status = status(&conn, &path).unwrap();
        let request = SaveRequest {
            snapshot_only: true,
            baseline_reviewed: true,
            review: Some(status.review),
            ..SaveRequest::default()
        };
        save(&conn, &path, CacheOperation::Update, &request).unwrap();
        assert!(symbols_of(&conn, &path)
            .iter()
            .any(|(p, _, name)| p == "src/api.rs" && name == "api"));
        assert_eq!(
            stored_schema_version(&conn, &path).unwrap(),
            Some(SCHEMA_VERSION)
        );
    }

    #[test]
    fn changed_after_scan_cannot_be_indexed_under_the_old_hash() {
        let (_dir, project, conn, path) = fixture();
        let scan = crate::cache_maintenance::scan_project(&conn, &path).unwrap();
        write(&project.join("src/api.rs"), "pub fn unreviewed() {}");
        let tx = conn.unchecked_transaction().unwrap();
        assert!(update_index(&tx, &path, &scan, &[])
            .unwrap_err()
            .contains("cambió"));
        tx.rollback().unwrap();
        assert!(symbols_of(&conn, &path).is_empty());
        assert!(!project_index_available(&conn, &path, Some(&scan.content_hash)).unwrap());
    }
}
