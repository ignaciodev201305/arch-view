use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::scanner::is_sensitive_path;

const MAX_FILE_BYTES: usize = 512 * 1024;

fn resolve_inside(
    canonical_root: &Path,
    project_path: &Path,
    relative_path: &str,
    managed_dirs: &[PathBuf],
) -> Option<PathBuf> {
    let rel = Path::new(relative_path);
    if rel.is_absolute() || relative_path.trim().is_empty() {
        return None;
    }
    let joined = project_path.join(rel);
    let canonical = joined.canonicalize().ok()?;
    if canonical == canonical_root || !canonical.starts_with(canonical_root) {
        return None;
    }
    if crate::cache::path_is_in_managed_dirs(&canonical, managed_dirs) {
        return None;
    }
    if let Ok(canon_rel) = canonical.strip_prefix(canonical_root) {
        let canon_posix = canon_rel.to_string_lossy().replace('\\', "/");
        if is_sensitive_path(&canon_posix) {
            return None;
        }
    }
    Some(canonical)
}

pub fn read_project_files_impl(
    project_path: &Path,
    relative_paths: &[String],
) -> Result<HashMap<String, String>, String> {
    read_project_files_impl_with_exclusions(
        project_path,
        relative_paths,
        &crate::cache::effective_managed_data_dirs(),
    )
}

pub fn read_project_files_impl_with_exclusions(
    project_path: &Path,
    relative_paths: &[String],
    managed_dirs: &[PathBuf],
) -> Result<HashMap<String, String>, String> {
    let canonical_root = project_path
        .canonicalize()
        .map_err(|e| format!("no se pudo resolver {}: {e}", project_path.display()))?;

    let mut result: HashMap<String, String> = HashMap::new();
    for rel in relative_paths {
        if is_sensitive_path(rel) {
            continue;
        }
        let Some(canonical) = resolve_inside(&canonical_root, project_path, rel, managed_dirs)
        else {
            continue;
        };
        let metadata = match std::fs::metadata(&canonical) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES as u64 {
            continue;
        }
        let bytes = match std::fs::read(&canonical) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.len() > MAX_FILE_BYTES || bytes.contains(&0) {
            continue;
        }
        match String::from_utf8(bytes) {
            Ok(text) => {
                result.insert(rel.clone(), text);
            }
            Err(_) => continue,
        }
    }
    Ok(result)
}

fn editor_base_name(editor_cmd: &str) -> String {
    let trimmed = editor_cmd.trim();
    Path::new(trimmed)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| trimmed.to_string())
}

fn spawn_editor(program: &str, args: &[&str]) -> Result<(), String> {
    Command::new(program)
        .args(args)
        .spawn()
        .map_err(|e| format!("no se pudo lanzar '{program}': {e}"))?;
    Ok(())
}

fn spawn_fallback(canonical: &Path) -> Result<(), String> {
    let path_str = canonical.to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    {
        spawn_editor("open", &[&path_str])
    }
    #[cfg(target_os = "windows")]
    {
        spawn_editor("cmd", &["/C", "start", "", &path_str])
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        spawn_editor("xdg-open", &[&path_str])
    }
}

pub fn open_in_editor_impl(
    project_path: &Path,
    relative_path: &str,
    line: Option<u32>,
    editor_cmd: &str,
) -> Result<(), String> {
    open_in_editor_impl_with_exclusions(
        project_path,
        relative_path,
        line,
        editor_cmd,
        &crate::cache::effective_managed_data_dirs(),
    )
}

pub fn open_in_editor_impl_with_exclusions(
    project_path: &Path,
    relative_path: &str,
    line: Option<u32>,
    editor_cmd: &str,
    managed_dirs: &[PathBuf],
) -> Result<(), String> {
    let canonical_root = project_path
        .canonicalize()
        .map_err(|e| format!("no se pudo resolver {}: {e}", project_path.display()))?;
    if is_sensitive_path(relative_path) {
        return Err(format!("ruta sensible rechazada: {relative_path}"));
    }
    let canonical = resolve_inside(
        &canonical_root,
        project_path,
        relative_path,
        managed_dirs,
    )
    .ok_or_else(|| format!("ruta fuera del proyecto o inexistente: {relative_path}"))?;

    let cmd = editor_cmd.trim();
    let cmd = if cmd.is_empty() { "code" } else { cmd };
    let base = editor_base_name(cmd);
    let path_str = canonical.to_string_lossy().into_owned();

    let primary: Result<(), String> = if base == "code" || base == "cursor" {
        match line {
            Some(line_no) => {
                let goto = format!("{path_str}:{line_no}");
                spawn_editor(cmd, &["--goto", &goto])
            }
            None => spawn_editor(cmd, &[&path_str]),
        }
    } else {
        spawn_editor(cmd, &[&path_str])
    };

    match primary {
        Ok(()) => Ok(()),
        Err(_) => spawn_fallback(&canonical),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, content: impl AsRef<[u8]>) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn read_blocks_traversal_sensitive_binary_and_oversize() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&proj.join(".env"), "API_KEY=secreto\n");
        write(&proj.join("bin.dat"), [0u8, 1, 2, 3]);
        write(&proj.join("big.txt"), vec![b'a'; MAX_FILE_BYTES + 1]);
        write(&dir.path().join("secret.txt"), "fuera del proyecto\n");

        let requested: Vec<String> = [
            "../secret.txt",
            ".env",
            "bin.dat",
            "big.txt",
            "src/main.rs",
            "src/no-existe.rs",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();

        let files = read_project_files_impl(&proj, &requested).unwrap();
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(
            files.get("src/main.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
        assert!(!files.contains_key("../secret.txt"));
        assert!(!files.contains_key(".env"));
        assert!(!files.contains_key("bin.dat"));
        assert!(!files.contains_key("big.txt"));
    }

    #[test]
    fn read_only_valid_utf8_inside_project() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("README.md"), "# Hola ñandú\n");

        let files = read_project_files_impl(&proj, &["README.md".to_string()]).unwrap();
        assert_eq!(
            files.get("README.md").map(String::as_str),
            Some("# Hola ñandú\n")
        );
    }

    #[test]
    fn open_in_editor_rejects_traversal_without_launching() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&dir.path().join("secret.txt"), "fuera\n");

        let result = open_in_editor_impl(&proj, "../secret.txt", Some(1), "code");
        assert!(result.is_err(), "{result:?}");

        let result = open_in_editor_impl(&proj, ".env", None, "code");
        // `.env` no existe en este fixture: también debe rechazarse.
        assert!(result.is_err(), "{result:?}");
    }

    fn synthetic_store(proj: &Path) -> PathBuf {
        proj.join("app-data/diagram-projects")
    }

    #[test]
    fn read_excludes_managed_dir_inside_project() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join(".mistral_key"), "SYNTHETIC-STORE-MARKER\n");
        write(&store.join("cache.db"), "SYNTHETIC-STORE-MARKER\n");

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let requested: Vec<String> = [
            "app-data/diagram-projects/.mistral_key",
            "app-data/diagram-projects/cache.db",
            "src/../app-data/diagram-projects/.mistral_key",
            "src/main.rs",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();

        let files = read_project_files_impl_with_exclusions(&proj, &requested, &managed).unwrap();
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(
            files.get("src/main.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
        assert!(
            !files.values().any(|v| v.contains("SYNTHETIC-STORE-MARKER")),
            "{files:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn read_excludes_symlink_resolving_into_managed_dir() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join(".openrouter_key"), "SYNTHETIC-STORE-MARKER\n");
        std::os::unix::fs::symlink(&store, proj.join("store-link")).unwrap();

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let requested: Vec<String> = ["store-link/.openrouter_key", "src/main.rs"]
            .iter()
            .map(|s| s.to_string())
            .collect();

        let files = read_project_files_impl_with_exclusions(&proj, &requested, &managed).unwrap();
        assert_eq!(files.len(), 1, "{files:?}");
        assert!(files.contains_key("src/main.rs"), "{files:?}");
        assert!(
            !files.values().any(|v| v.contains("SYNTHETIC-STORE-MARKER")),
            "{files:?}"
        );
    }

    #[test]
    fn read_with_unrelated_managed_dir_preserves_project_files() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");

        let elsewhere = dir.path().join("otro/diagram-projects/.mistral_key");
        let managed = crate::cache::effective_managed_data_dirs_for_secret(&elsewhere);
        let files = read_project_files_impl_with_exclusions(
            &proj,
            &["src/main.rs".to_string()],
            &managed,
        )
        .unwrap();
        assert_eq!(
            files.get("src/main.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
    }

    #[test]
    fn open_in_editor_rejects_managed_path_without_launching() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let store = synthetic_store(&proj);
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        write(&store.join(".mistral_key"), "SYNTHETIC-STORE-MARKER\n");

        let managed =
            crate::cache::effective_managed_data_dirs_for_secret(&store.join(".mistral_key"));
        let result = open_in_editor_impl_with_exclusions(
            &proj,
            "app-data/diagram-projects/.mistral_key",
            None,
            "code",
            &managed,
        );
        assert!(result.is_err(), "{result:?}");
    }
}
