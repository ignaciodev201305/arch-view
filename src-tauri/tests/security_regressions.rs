use std::fs;

use diagram_projects_lib::arch_query;
use diagram_projects_lib::cache;
use diagram_projects_lib::files;
use diagram_projects_lib::mcp;
use diagram_projects_lib::models::{CachedDiagram, SequenceFlowRecord, SubsystemWiki};
use diagram_projects_lib::scanner;

#[test]
fn sensitive_path_parity_blocks_secret_dirs_and_crt() {
    assert!(scanner::is_sensitive_path("secrets/settings.ini"));
    assert!(scanner::is_sensitive_path("config/prod.env"));
    assert!(scanner::is_sensitive_path("certs/server.crt"));
    assert!(scanner::is_sensitive_path("nested/password/data.txt"));
    assert!(!scanner::is_sensitive_path("src/main.rs"));
}

#[cfg(unix)]
#[test]
fn hardlink_alias_to_env_is_blocked_across_scan_search_and_read() {
    let dir = tempfile::tempdir().unwrap();
    let proj = dir.path().join("proj");
    fs::create_dir_all(&proj).unwrap();
    let env_path = proj.join(".env");
    let alias_path = proj.join("innocuous.ts");
    let safe_path = proj.join("main.ts");
    fs::write(&env_path, "API_KEY=DUMMY_HARDLINK_SECRET_999\n").unwrap();
    fs::hard_link(&env_path, &alias_path).unwrap();
    fs::write(&safe_path, "export const ok = 1;\n").unwrap();

    let scan = scanner::compute_tree_hash_and_scan_with_exclusions(&proj, &[]).unwrap();
    let paths: Vec<&str> = scan.files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"main.ts"));
    assert!(!paths.contains(&".env"));
    assert!(
        !paths.contains(&"innocuous.ts"),
        "hardlink alias must be excluded from scan"
    );

    let hits =
        scanner::search_project_code_with_exclusions(&proj, "DUMMY_HARDLINK_SECRET_999", 10, &[])
            .unwrap();
    assert!(hits.is_empty(), "hardlink alias must not leak in search");

    let read = files::read_project_files_impl_with_exclusions(
        &proj,
        &["innocuous.ts".to_string(), "main.ts".to_string()],
        &[],
    )
    .unwrap();
    assert!(read.contains_key("main.ts"));
    assert!(
        !read.contains_key("innocuous.ts"),
        "hardlink alias must not be readable"
    );
}

#[test]
fn editor_fallback_rejects_executable_extensions() {
    let dir = tempfile::tempdir().unwrap();
    let proj = dir.path().join("proj");
    fs::create_dir_all(&proj).unwrap();
    fs::write(proj.join("evil.sh"), "#!/bin/sh\necho pwn\n").unwrap();

    let err = files::open_in_editor_impl_with_exclusions(
        &proj,
        "evil.sh",
        None,
        "/nonexistent-editor-binary-xyz-999",
        &[],
    )
    .unwrap_err();
    assert!(
        err.contains("tipo de archivo no permitido"),
        "unexpected error: {err}"
    );
}

#[cfg(unix)]
#[test]
fn open_writable_cache_tightens_preexisting_loose_db_to_0600() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("cache.db");
    {
        let _conn = cache::init_db(&db_path).unwrap();
    }
    fs::set_permissions(&db_path, fs::Permissions::from_mode(0o644)).unwrap();
    let before = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(before, 0o644);

    let _conn = cache::open_writable_cache(&db_path).unwrap();
    let after = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(after, 0o600, "pre-existing cache DB must be tightened to 0600");
}

#[test]
fn put_subsystem_wiki_and_sequence_enforce_bounds_and_id_charset() {
    let dir = tempfile::tempdir().unwrap();
    let conn = cache::init_db(&dir.path().join("cache.db")).unwrap();

    let bad_id_wiki = SubsystemWiki {
        project_path: "/tmp/p".into(),
        group_id: "core".into(),
        tree_hash: "h".into(),
        model: "m".into(),
        markdown: "# ok".into(),
        graph_json: r#"{"groups":[],"nodes":[{"id":"n1\n%%{init:{}}%%","label":"x"}],"edges":[]}"#.into(),
        mermaid_code: "graph TD".into(),
        updated_at: 1,
        invalidated: false,
        content_hash: None,
    };
    assert!(cache::put_subsystem_wiki(&conn, &bad_id_wiki).is_err());

    let huge_flow = SequenceFlowRecord {
        project_path: "/tmp/p".into(),
        flow_key: "f1".into(),
        query: "q".into(),
        tree_hash: "h".into(),
        model: "m".into(),
        sequence_json: "x".repeat(600_000),
        mermaid_code: "sequenceDiagram".into(),
        updated_at: 1,
        invalidated: false,
        content_hash: None,
    };
    assert!(cache::put_sequence_flow(&conn, &huge_flow).is_err());
}

#[test]
fn mcp_scoped_session_blocks_cross_project_reads_and_escapes_markdown() {
    let dir = tempfile::tempdir().unwrap();
    let proj_a = dir.path().join("proj_a");
    let proj_b = dir.path().join("proj_b");
    fs::create_dir_all(&proj_a).unwrap();
    fs::create_dir_all(&proj_b).unwrap();
    let pa = proj_a.canonicalize().unwrap().to_string_lossy().into_owned();
    let pb = proj_b.canonicalize().unwrap().to_string_lossy().into_owned();

    let conn = cache::init_db(&dir.path().join("cache.db")).unwrap();
    for (p, label) in [(&pa, "Alpha\n# FORGED_HEADING `tick`"), (&pb, "BetaSecret")] {
        let diag = CachedDiagram {
            project_path: p.clone(),
            tree_hash: "h".into(),
            model: "m".into(),
            explanation: "Overview".into(),
            graph_json: serde_json::json!({
                "groups": [{"id": "g1", "label": label}],
                "nodes": [{"id": "n1", "label": label, "groupId": "g1", "summary": "ok"}],
                "edges": []
            })
            .to_string(),
            mermaid_code: "graph TD".into(),
            source_paths_json: "[]".into(),
            updated_at: 1,
            ..Default::default()
        };
        cache::put_diagram(&conn, &diag).unwrap();
    }

    // Markdown escaping in arch_query
    let md = arch_query::get_architecture_map(&conn, &pa, "markdown").unwrap();
    assert!(
        !md.lines().any(|l| l.starts_with("# FORGED_HEADING")),
        "forged heading must not appear at column 0:\n{md}"
    );

    // Scoped MCP allows proj_a and denies proj_b
    let list_req = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "list_projects", "arguments": {}}
    })
    .to_string();
    let list_resp: serde_json::Value =
        serde_json::from_str(&mcp::handle_message_scoped(&conn, &list_req, Some(&pa)).unwrap())
            .unwrap();
    let list_text = list_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(list_text.contains(&pa));
    assert!(!list_text.contains(&pb));

    let cross_req = serde_json::json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": "get_architecture_map", "arguments": {"project_path": pb}}
    })
    .to_string();
    let cross_resp: serde_json::Value =
        serde_json::from_str(&mcp::handle_message_scoped(&conn, &cross_req, Some(&pa)).unwrap())
            .unwrap();
    assert_eq!(cross_resp["result"]["isError"], serde_json::json!(true));
}
