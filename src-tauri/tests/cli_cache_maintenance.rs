use diagram_projects_lib::cache;
use diagram_projects_lib::cache_maintenance;
use diagram_projects_lib::models::{CachedDiagram, SequenceFlowRecord, SubsystemWiki};
use diagram_projects_lib::scanner;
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

fn run_cli_json(db_path: &Path, args: &[&str], stdin_data: Option<&str>) -> Value {
    let output = run_cli(db_path, args, stdin_data);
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

fn sample_graph() -> Value {
    json!({
        "explanation": "Arquitectura de integración para pruebas CLI de ArchView",
        "groups": [
            {"id": "core", "label": "Core"},
            {"id": "other", "label": "Other"}
        ],
        "nodes": [
            {
                "id": "api",
                "label": "API",
                "groupId": "core",
                "shape": "box",
                "path": "src/api.rs",
                "summary": "Punto de entrada HTTP"
            },
            {
                "id": "db",
                "label": "DB",
                "groupId": "core",
                "shape": "database",
                "path": "src/db.rs",
                "summary": "Capa de persistencia"
            },
            {
                "id": "worker",
                "label": "Worker",
                "groupId": "other",
                "shape": "box",
                "path": "src/worker.rs",
                "summary": "Procesos en segundo plano"
            }
        ],
        "edges": [
            {
                "from": "api",
                "to": "db",
                "label": "reads",
                "style": "solid",
                "evidencePath": "src/api.rs"
            }
        ]
    })
}

fn setup_project() -> (TempDir, PathBuf, PathBuf, String) {
    let dir = TempDir::new().unwrap();
    let project = dir.path().join("demo");
    write_file(&project.join("src/api.rs"), "pub fn api() { db(); }\n");
    write_file(&project.join("src/db.rs"), "pub fn db() {}\n");
    write_file(&project.join("src/worker.rs"), "pub fn work() {}\n");
    let db = dir.path().join("archview.db");
    let project_str = project.to_string_lossy().into_owned();
    (dir, project, db, project_str)
}

fn create_initial_cache(db: &Path, project_str: &str) -> Value {
    let status = run_cli_json(db, &["cache", "status", project_str], None);
    assert_eq!(status["status"], "none");
    let req = json!({
        "graph": sample_graph(),
        "review": status["review"],
        "model": "test-agent"
    })
    .to_string();
    run_cli_json(
        db,
        &["cache", "create", project_str, "--input", "-"],
        Some(&req),
    )
}

#[test]
fn cli_create_validate_and_reject_duplicate_create() {
    let (_dir, _project, db, project_str) = setup_project();

    // Update against non-existent DB must fail cleanly without creating a DB file.
    let bad_update = json!({
        "snapshotOnly": true,
        "review": {}
    })
    .to_string();
    let out = run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&bad_update),
    );
    assert!(!out.status.success());
    assert!(!db.exists(), "preflight failure must not create DB file");

    // Validate bare graph works read-only.
    let bare = sample_graph().to_string();
    let report = run_cli_json(
        &db,
        &["cache", "validate", &project_str, "--input", "-", "--mermaid"],
        Some(&bare),
    );
    assert_eq!(report["valid"], true);
    assert!(report["mermaidCode"].as_str().unwrap().contains("flowchart TD"));
    assert!(!db.exists(), "cache validate must remain read-only");

    // Create cache.
    let created = create_initial_cache(&db, &project_str);
    assert_eq!(created["generation"], 1);
    assert_eq!(created["model"], "test-agent");

    // Duplicate create must fail without mutating generation.
    let status = run_cli_json(&db, &["cache", "status", &project_str], None);
    assert_eq!(status["status"], "fresh");
    let dup_req = json!({
        "graph": sample_graph(),
        "review": status["review"]
    })
    .to_string();
    let dup = run_cli(
        &db,
        &["cache", "create", &project_str, "--input", "-"],
        Some(&dup_req),
    );
    assert!(!dup.status.success());

    // Standard read queries work on agent-created cache.
    let map = run_cli(&db, &["map", &project_str, "--format", "json"], None);
    assert!(map.status.success());
    let map_json: Value = serde_json::from_slice(&map.stdout).unwrap();
    assert_eq!(map_json["nodes"].as_array().unwrap().len(), 3);

    let health = run_cli(&db, &["health", &project_str, "--format", "json"], None);
    assert!(health.status.success());
}

#[test]
fn cli_rejects_unknown_patch_fields_empty_patches_and_implicit_snapshot() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    // Modify file so cache is stale.
    write_file(&project.join("src/api.rs"), "pub fn api() { /* v2 */ }\n");
    let diff = run_cli_json(&db, &["cache", "diff", &project_str], None);
    let review = diff["review"].clone();

    // 1. Typo `upsret` instead of `upsert` must be rejected by both validate and update.
    let typo_req = json!({
        "review": review,
        "patch": {
            "nodes": {
                "upsret": [{
                    "id": "api",
                    "label": "API v2",
                    "groupId": "core",
                    "shape": "box",
                    "path": "src/api.rs",
                    "summary": "Updated"
                }]
            }
        }
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "validate", &project_str, "--input", "-"],
        Some(&typo_req)
    )
    .status
    .success());
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&typo_req)
    )
    .status
    .success());
    assert_eq!(
        run_cli_json(&db, &["cache", "status", &project_str], None)["status"],
        "stale"
    );

    // 2. Request with only review (no graph, patch, or explicit snapshot) must be rejected.
    let implicit_req = json!({ "review": review }).to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&implicit_req)
    )
    .status
    .success());

    // 3. No-op patch (identical node) must be rejected instead of silently advancing snapshot.
    let noop_patch = json!({
        "review": review,
        "patch": {
            "nodes": {
                "upsert": [{
                    "id": "api",
                    "label": "API",
                    "groupId": "core",
                    "shape": "box",
                    "path": "src/api.rs",
                    "summary": "Punto de entrada HTTP"
                }]
            }
        }
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&noop_patch)
    )
    .status
    .success());

    // 4. Explicit snapshotOnly succeeds and preserves exact graph.
    let snap_req = json!({
        "review": review,
        "snapshotOnly": true
    })
    .to_string();
    let updated = run_cli_json(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&snap_req),
    );
    assert_eq!(updated["generation"], 2);
    assert_eq!(
        run_cli_json(&db, &["cache", "status", &project_str], None)["status"],
        "fresh"
    );
}

#[test]
fn cli_protects_existing_ids_and_validates_source_paths() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);
    write_file(&project.join("src/api.rs"), "pub fn api() { /* v2 */ }\n");

    let review = run_cli_json(&db, &["cache", "diff", &project_str], None)["review"].clone();

    // Full update dropping `worker` without removeIds must be rejected.
    let mut reduced = sample_graph();
    reduced["nodes"].as_array_mut().unwrap().retain(|n| n["id"] != "worker");
    let unreviewed_full = json!({
        "review": review,
        "graph": reduced
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&unreviewed_full)
    )
    .status
    .success());

    // Patch removing `worker` without removeIds must also be rejected.
    let unreviewed_patch = json!({
        "review": review,
        "patch": {
            "nodes": { "remove": ["worker"] }
        }
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&unreviewed_patch)
    )
    .status
    .success());

    // Invalid sourcePaths referencing a non-existent file must be rejected.
    let bad_sources = json!({
        "review": review,
        "snapshotOnly": true,
        "sourcePaths": ["src/does_not_exist.rs"]
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&bad_sources)
    )
    .status
    .success());

    // Explicit removeIds in patch succeeds and removes `worker`.
    let reviewed_patch = json!({
        "review": review,
        "patch": {
            "nodes": { "remove": ["worker"] }
        },
        "removeIds": { "nodes": ["worker"] }
    })
    .to_string();
    let updated = run_cli_json(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&reviewed_patch),
    );
    assert_eq!(updated["generation"], 2);
    let map = run_cli_json(&db, &["map", &project_str, "--format", "json"], None);
    let ids: Vec<&str> = map["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["api", "db"]);
}

#[test]
fn cli_detects_same_size_and_mtime_content_change() {
    let (_dir, project, db, project_str) = setup_project();
    let api_path = project.join("src/api.rs");
    write_file(&api_path, "pub fn api() { /* AAAA */ }\n");
    let orig_mtime = fs::metadata(&api_path).unwrap().modified().unwrap();

    create_initial_cache(&db, &project_str);
    assert_eq!(
        run_cli_json(&db, &["cache", "status", &project_str], None)["status"],
        "fresh"
    );

    // Overwrite with exact same byte length and restore original mtime.
    write_file(&api_path, "pub fn api() { /* BBBB */ }\n");
    fs::File::options()
        .write(true)
        .open(&api_path)
        .unwrap()
        .set_modified(orig_mtime)
        .unwrap();

    let status = run_cli_json(&db, &["cache", "status", &project_str], None);
    assert_eq!(status["status"], "stale");
    let diff = run_cli_json(&db, &["cache", "diff", &project_str], None);
    let modified = diff["changes"]["modified"].as_array().unwrap();
    assert!(modified.iter().any(|f| f["path"] == "src/api.rs"));
}

#[test]
fn cli_legacy_baseline_and_selective_artifact_warnings_in_cli_and_mcp() {
    let (_dir, project, db, project_str) = setup_project();

    // Seed a legacy database without snapshots/generations, plus an old wiki, flow, and instructions.
    {
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        let canonical = fs::canonicalize(&project).unwrap();
        let canonical_str = canonical.to_string_lossy().into_owned();
        cache::put_diagram(
            &conn,
            &CachedDiagram {
                project_path: canonical_str.clone(),
                tree_hash: "legacy-tree".into(),
                model: "legacy-model".into(),
                explanation: sample_graph()["explanation"].as_str().unwrap().into(),
                graph_json: sample_graph().to_string(),
                mermaid_code: "flowchart TD".into(),
                source_paths_json: "[]".into(),
                updated_at: 10,
                ..Default::default()
            },
        )
        .unwrap();
        cache::set_instructions(&conn, &canonical_str, "keep custom instructions").unwrap();
        cache::put_subsystem_wiki(
            &conn,
            &SubsystemWiki {
                project_path: canonical_str.clone(),
                group_id: "core".into(),
                tree_hash: "oldest-tree".into(),
                model: "legacy-model".into(),
                markdown: "old core wiki".into(),
                graph_json: sample_graph().to_string(),
                mermaid_code: "flowchart TD".into(),
                updated_at: 9,
                ..Default::default()
            },
        )
        .unwrap();
        cache::put_sequence_flow(
            &conn,
            &SequenceFlowRecord {
                project_path: canonical_str,
                flow_key: "login".into(),
                query: "login flow".into(),
                tree_hash: "oldest-tree".into(),
                model: "legacy-model".into(),
                sequence_json: json!({
                    "title": "Login",
                    "summary": "auth",
                    "participants": [
                        {"id": "api", "label": "API", "path": "src/api.rs"},
                        {"id": "db", "label": "DB", "path": "src/db.rs"}
                    ],
                    "steps": [
                        {"from": "api", "to": "db", "message": "read", "evidencePath": "src/api.rs"}
                    ]
                })
                .to_string(),
                mermaid_code: "sequenceDiagram\n  api->>db: read".into(),
                updated_at: 9,
                ..Default::default()
            },
        )
        .unwrap();
    }

    let status = run_cli_json(&db, &["cache", "status", &project_str], None);
    assert_eq!(status["baselineRequired"], true);

    // Attempting to preserve an obsolete legacy wiki must be rejected.
    let bad_preserve = json!({
        "review": status["review"],
        "snapshotOnly": true,
        "baselineReviewed": true,
        "artifacts": { "preserve": ["wiki:core"] }
    })
    .to_string();
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&bad_preserve)
    )
    .status
    .success());

    // Establishing baseline succeeds, preserves instructions, and keeps legacy artifacts invalidated.
    let baseline_req = json!({
        "review": status["review"],
        "snapshotOnly": true,
        "baselineReviewed": true
    })
    .to_string();
    run_cli_json(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&baseline_req),
    );
    let after = run_cli_json(&db, &["cache", "status", &project_str], None);
    assert_eq!(after["status"], "fresh");
    assert_eq!(after["artifacts"]["invalidatedWikis"], 1);
    assert_eq!(after["artifacts"]["invalidatedFlows"], 1);

    // CLI wiki and flows commands must warn about obsolete artifacts without breaking formats.
    let wiki_list = String::from_utf8(run_cli(&db, &["wiki", &project_str], None).stdout).unwrap();
    assert!(wiki_list.contains("`core`") && wiki_list.contains("⚠️"), "{wiki_list}");

    let wiki_detail =
        String::from_utf8(run_cli(&db, &["wiki", "core", &project_str], None).stdout).unwrap();
    assert!(wiki_detail.contains("⚠️ Artefacto desactualizado"), "{wiki_detail}");

    let flow_md = String::from_utf8(
        run_cli(
            &db,
            &["flows", "login", &project_str, "--format", "markdown"],
            None,
        )
        .stdout,
    )
    .unwrap();
    assert!(flow_md.contains("⚠️ Artefacto desactualizado"), "{flow_md}");

    let flow_mmd = String::from_utf8(
        run_cli(
            &db,
            &["flows", "login", &project_str, "--format", "mermaid"],
            None,
        )
        .stdout,
    )
    .unwrap();
    assert!(flow_mmd.contains("sequenceDiagram"), "{flow_mmd}");
    assert!(flow_mmd.contains("%% ⚠️ Artefacto desactualizado"), "{flow_mmd}");

    // Add a fresh wiki for `other` and verify selective invalidation when only `src/api.rs` changes.
    {
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        let canonical = fs::canonicalize(&project).unwrap();
        let canonical_str = canonical.to_string_lossy().into_owned();
        let scan = scanner::compute_tree_hash_and_scan(&canonical).unwrap();
        cache::put_subsystem_wiki(
            &conn,
            &SubsystemWiki {
                project_path: canonical_str.clone(),
                group_id: "other".into(),
                tree_hash: scan.tree_hash,
                content_hash: Some(scan.content_hash),
                model: "test".into(),
                markdown: "fresh other wiki".into(),
                graph_json: json!({
                    "explanation": "Subsistema other",
                    "groups": [{"id": "other", "label": "Other"}],
                    "nodes": [{"id": "worker", "label": "Worker", "groupId": "other", "shape": "box", "path": "src/worker.rs", "summary": "Worker"}],
                    "edges": []
                })
                .to_string(),
                mermaid_code: "flowchart TD".into(),
                updated_at: 20,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            cache::get_instructions(&conn, &canonical_str).unwrap(),
            "keep custom instructions"
        );
    }

    write_file(&project.join("src/api.rs"), "pub fn api() { /* changed */ }\n");
    let diff = run_cli_json(&db, &["cache", "diff", &project_str], None);
    let snap = json!({
        "review": diff["review"],
        "snapshotOnly": true
    })
    .to_string();
    run_cli_json(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&snap),
    );
    let other_wiki =
        String::from_utf8(run_cli(&db, &["wiki", "other", &project_str], None).stdout).unwrap();
    assert!(
        !other_wiki.contains("⚠️ Artefacto desactualizado"),
        "unaffected wiki must stay fresh: {other_wiki}"
    );

    // MCP stays read-only (7 tools) and surfaces obsolete artifact warnings.
    let mcp_input = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}).to_string(),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}).to_string(),
        json!({
            "jsonrpc":"2.0",
            "id":3,
            "method":"tools/call",
            "params":{"name":"get_subsystem_wiki","arguments":{"project_path": project_str, "group_id": "core"}}
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";
    let mcp_out = run_cli(&db, &["mcp"], Some(&mcp_input));
    assert!(mcp_out.status.success());
    let lines: Vec<Value> = String::from_utf8(mcp_out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 3);
    let tools = lines[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 7);
    assert!(
        !tools.iter().any(|t| t["name"].as_str().unwrap().contains("cache")),
        "MCP must remain read-only"
    );
    let wiki_text = lines[2]["result"]["content"][0]["text"].as_str().unwrap();
    assert!(wiki_text.contains("⚠️ Artefacto desactualizado"), "{wiki_text}");
}

#[test]
fn cli_concurrency_desktop_compatibility_and_sqlite_rollback() {
    let (_dir, project, db, project_str) = setup_project();
    create_initial_cache(&db, &project_str);

    // 1. Desktop captures review before agent updates; agent wins; late desktop save is rejected.
    write_file(&project.join("src/api.rs"), "pub fn api() { /* race */ }\n");
    let desktop_status = run_cli_json(&db, &["cache", "status", &project_str], None);
    let agent_diff = run_cli_json(&db, &["cache", "diff", &project_str], None);
    let agent_req = json!({
        "review": agent_diff["review"],
        "patch": {
            "explanation": "Actualización ganadora del agente de coding"
        }
    })
    .to_string();
    run_cli_json(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&agent_req),
    );

    // Stale agent with same review token is rejected.
    assert!(!run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&agent_req)
    )
    .status
    .success());

    // Stale desktop save using earlier captured review is rejected; agent work preserved.
    {
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        let canonical = fs::canonicalize(&project).unwrap();
        let canonical_str = canonical.to_string_lossy().into_owned();
        let review = &desktop_status["review"];
        let stale_desktop = CachedDiagram {
            project_path: canonical_str.clone(),
            tree_hash: review["expectedTreeHash"].as_str().unwrap().into(),
            content_hash: review["expectedContentHash"].as_str().map(Into::into),
            scan_hash: review["expectedScanHash"].as_str().map(Into::into),
            model: "desktop-llm".into(),
            explanation: "Stale desktop explanation".into(),
            graph_json: sample_graph().to_string(),
            mermaid_code: "flowchart TD".into(),
            source_paths_json: "[\"src/api.rs\"]".into(),
            updated_at: 999,
            base_generation: review["baseGeneration"].as_i64(),
            base_updated_at: review["baseUpdatedAt"].as_i64(),
            base_tree_hash: review["baseTreeHash"].as_str().map(Into::into),
            base_graph_hash: review["baseGraphHash"].as_str().map(Into::into),
            expected_artifacts_hash: review["expectedArtifactsHash"].as_str().map(Into::into),
            ..Default::default()
        };
        assert!(cache_maintenance::save_desktop_diagram(&conn, &stale_desktop).is_err());
        let current = cache::get_diagram(&conn, &canonical_str).unwrap().unwrap();
        assert_eq!(current.explanation, "Actualización ganadora del agente de coding");

        // Fresh desktop full regeneration that replaces node/group IDs must succeed!
        let fresh_status = cache_maintenance::status(&conn, &canonical_str).unwrap();
        let replaced_graph = json!({
            "explanation": "Regeneración completa desde la app de escritorio",
            "groups": [{"id": "backend", "label": "Backend"}],
            "nodes": [{
                "id": "service",
                "label": "Service",
                "groupId": "backend",
                "shape": "box",
                "path": "src/api.rs",
                "summary": "Servicio unificado"
            }],
            "edges": []
        });
        let fresh_desktop = CachedDiagram {
            project_path: canonical_str.clone(),
            tree_hash: fresh_status.review.expected_tree_hash.clone().unwrap(),
            content_hash: fresh_status.review.expected_content_hash.clone(),
            scan_hash: fresh_status.review.expected_scan_hash.clone(),
            model: "desktop-llm".into(),
            explanation: "Regeneración completa desde la app de escritorio".into(),
            graph_json: replaced_graph.to_string(),
            mermaid_code: "flowchart TD".into(),
            source_paths_json: "[\"src/api.rs\"]".into(),
            updated_at: 1000,
            base_generation: fresh_status.review.base_generation,
            base_updated_at: fresh_status.review.base_updated_at,
            base_tree_hash: fresh_status.review.base_tree_hash.clone(),
            base_graph_hash: fresh_status.review.base_graph_hash.clone(),
            expected_artifacts_hash: fresh_status.review.expected_artifacts_hash.clone(),
            ..Default::default()
        };
        let saved = cache_maintenance::save_desktop_diagram(&conn, &fresh_desktop).unwrap();
        assert_eq!(saved.generation, Some(3));
        assert_eq!(saved.model, "desktop-llm");
    }

    // 2. Rollback on SQLite error during snapshot persistence leaves previous graph intact.
    write_file(&project.join("src/api.rs"), "pub fn api() { /* rollback */ }\n");
    let diff = run_cli_json(&db, &["cache", "diff", &project_str], None);
    {
        let conn = cache::init_db_for_maintenance(&db).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_snapshot BEFORE INSERT ON cache_snapshots \
             BEGIN SELECT RAISE(ABORT, 'rollback test'); END;",
        )
        .unwrap();
    }
    let rollback_req = json!({
        "review": diff["review"],
        "patch": { "explanation": "Este cambio debe revertirse por rollback" }
    })
    .to_string();
    let failed = run_cli(
        &db,
        &["cache", "update", &project_str, "--input", "-"],
        Some(&rollback_req),
    );
    assert!(!failed.status.success());
    let after_map = run_cli_json(&db, &["map", &project_str, "--format", "json"], None);
    assert_eq!(
        after_map["explanation"],
        "Regeneración completa desde la app de escritorio"
    );
}

#[test]
fn locate_cli_and_mcp_agree_on_symbols_outside_the_graph() {
    let (_dir, project, db, root) = setup_project();
    let module = project.join("src/unmapped.ts");
    write_file(&module, "export function exportPng() {}\n");
    create_initial_cache(&db, &root);
    let before = fs::read(&db).unwrap();
    let subdir = project.join("src");
    let located = run_cli_json(
        &db,
        &[
            "locate",
            "exportPng",
            subdir.to_str().unwrap(),
            "--format",
            "json",
            "--limit",
            "1",
        ],
        None,
    );
    assert_eq!(located["results"][0]["path"], "src/unmapped.ts");
    assert_eq!(located["results"][0]["line"], 1);

    let call = |args: Value| {
        let input = json!({
            "jsonrpc":"2.0", "id":1, "method":"tools/call",
            "params":{"name":"arch_locate", "arguments":args}
        });
        let response = run_cli_json(&db, &["mcp"], Some(&format!("{input}\n")));
        response["result"].clone()
    };
    let result = call(json!({
        "project_path":root, "query":"exportPng", "format":"json", "limit":1
    }));
    assert_eq!(result["isError"], false, "{result}");
    let text = result["content"][0]["text"].as_str().unwrap();
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), located);
    for args in [
        json!({"project_path":root}),
        json!({"project_path":root, "query":"exportPng", "limit":0}),
        json!({"project_path":root, "query":"exportPng", "format":"mermaid"}),
        json!({"project_path":root, "query":"exportPng", "live_fallback":"si"}),
    ] {
        assert_eq!(call(args)["isError"], true);
    }
    // live_fallback (MCP) coincide con --live (CLI) para un símbolo nuevo
    // que solo existe en el código vivo; el default sigue en false.
    write_file(
        &project.join("src/vivo.ts"),
        "export function recienSalido() {}\n",
    );
    let cli_live = run_cli_json(
        &db,
        &[
            "locate",
            "recienSalido",
            &root,
            "--format",
            "json",
            "--live",
        ],
        None,
    );
    assert_eq!(cli_live["totalMatches"], 1, "{cli_live}");
    let result = call(json!({
        "project_path":root, "query":"recienSalido", "format":"json",
        "live_fallback":true
    }));
    assert_eq!(result["isError"], false, "{result}");
    let text = result["content"][0]["text"].as_str().unwrap();
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), cli_live);
    let cached_only = call(json!({
        "project_path":root, "query":"recienSalido", "format":"json"
    }));
    let text = cached_only["content"][0]["text"].as_str().unwrap();
    let cached_only: Value = serde_json::from_str(text).unwrap();
    assert_eq!(cached_only["totalMatches"], 0, "{cached_only}");
    assert_eq!(cached_only["liveFallback"], false);
    assert!(
        fs::read(&db).unwrap() == before,
        "locate modified the database"
    );
}
