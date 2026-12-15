use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::scanner::{is_excluded_resolved_path, is_sensitive_path};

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
    // La exclusión se evalúa sobre el destino ya resuelto, no solo sobre
    // la ruta aparente: un alias interno no elude la política del destino.
    if is_excluded_resolved_path(canonical_root, &canonical) {
        return None;
    }
    Some(canonical)
}

// --- Apertura confinada compartida (punto 6) ---
//
// Contrato: el llamador aporta la raíz ya canonizada y la ruta candidata ya
// canonizada. Esta operación vuelve a comprobar la contención, los
// directorios gestionados y la exclusión sobre el destino resuelto
// (sensibilidad, segmento ignorado y `.gitignore`/`.ignore` del proyecto),
// abre el objeto sin soltar la identidad del archivo abierto a un cambio
// posterior del árbol y valida tipo y tamaño sobre el descriptor abierto.

#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
const CONF_O_NOFOLLOW: i32 = {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        0o400000
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        0x0100
    }
};
#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
const CONF_O_NONBLOCK: i32 = {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        0o4000
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        0x0004
    }
};
#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
const CONF_O_DIRECTORY: i32 = {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        0o200000
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        0x100000
    }
};
#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
const CONF_O_CLOEXEC: i32 = {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        0o2000000
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        0x01000000
    }
};

#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
extern "C" {
    fn openat(
        dirfd: std::ffi::c_int,
        pathname: *const std::ffi::c_char,
        flags: std::ffi::c_int,
        ...
    ) -> std::ffi::c_int;
}

/// Recorre los componentes de `canonical` a partir del descriptor de la raíz
/// canonizada, abriendo cada directorio intermedio y el archivo final con
/// `O_NOFOLLOW`. Un alias introducido en cualquier componente durante la
/// operación hace fallar la apertura en lugar de seguirse silenciosamente.
#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
fn open_via_root_fd(canonical_root: &Path, canonical: &Path) -> Option<File> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    const AT_FDCWD: std::ffi::c_int = -100;

    let rel = canonical.strip_prefix(canonical_root).ok()?;
    let mut names: Vec<std::ffi::OsString> = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(name) => names.push(name.to_os_string()),
            _ => return None,
        }
    }
    if names.is_empty() {
        return None;
    }

    let root_c = std::ffi::CString::new(canonical_root.as_os_str().as_bytes()).ok()?;
    let root_fd = unsafe {
        openat(
            AT_FDCWD,
            root_c.as_ptr(),
            CONF_O_DIRECTORY | CONF_O_NOFOLLOW | CONF_O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return None;
    }
    let mut dir_file = unsafe { File::from_raw_fd(root_fd) };

    let last = names.len() - 1;
    for (idx, name) in names.iter().enumerate() {
        let c_name = std::ffi::CString::new(name.as_bytes()).ok()?;
        let flags = if idx == last {
            // O_NONBLOCK evita bloquearse si el destino final es un FIFO;
            // el tipo se rechaza después sobre el descriptor abierto.
            CONF_O_NOFOLLOW | CONF_O_NONBLOCK | CONF_O_CLOEXEC
        } else {
            CONF_O_DIRECTORY | CONF_O_NOFOLLOW | CONF_O_CLOEXEC
        };
        let fd = unsafe { openat(dir_file.as_raw_fd(), c_name.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        let opened = unsafe { File::from_raw_fd(fd) };
        if idx == last {
            return Some(opened);
        }
        dir_file = opened;
    }
    None
}

/// Unix sin recorrido por descriptor de raíz (otros sistemas): abre por ruta
/// y exige que el descriptor abierto tenga el mismo `dev`/`ino` que la
/// candidata validada, de modo que una sustitución entre ambas comprobaciones
/// se detecta.
#[cfg(all(
    unix,
    not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))
))]
fn open_by_path_checked(canonical: &Path) -> Option<File> {
    use std::os::unix::fs::MetadataExt;

    let expected = std::fs::metadata(canonical).ok()?;
    if !expected.is_file() {
        return None;
    }
    let file = File::open(canonical).ok()?;
    let actual = file.metadata().ok()?;
    if actual.dev() != expected.dev() || actual.ino() != expected.ino() {
        return None;
    }
    Some(file)
}

/// Abre `canonical` confinado a `canonical_root`, valida que sea un archivo
/// regular de tamaño <= `max_bytes` sobre el descriptor abierto y lo devuelve
/// listo para leer sin reabrir por nombre.
pub(crate) fn open_confined_file(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<File> {
    open_confined_file_inner(canonical_root, canonical, managed_dirs, max_bytes, true)
}

fn open_confined_file_inner(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
    check_exclusions: bool,
) -> Option<File> {
    if canonical == canonical_root || !canonical.starts_with(canonical_root) {
        return None;
    }
    if crate::cache::path_is_in_managed_dirs(canonical, managed_dirs) {
        return None;
    }
    if check_exclusions && is_excluded_resolved_path(canonical_root, canonical) {
        return None;
    }

    #[cfg(all(
        unix,
        any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )
    ))]
    let file = open_via_root_fd(canonical_root, canonical)?;
    #[cfg(all(
        unix,
        not(any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))
    ))]
    let file = open_by_path_checked(canonical)?;
    #[cfg(not(unix))]
    let file = File::open(canonical).ok()?;

    let metadata = file.metadata().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        let file_type = metadata.file_type();
        if file_type.is_fifo()
            || file_type.is_block_device()
            || file_type.is_char_device()
            || file_type.is_socket()
        {
            return None;
        }
    }
    if !metadata.is_file() || metadata.len() > max_bytes {
        return None;
    }
    Some(file)
}

/// Lee como máximo `max_bytes` bytes del archivo ya abierto; si constan más
/// bytes (p. ej. porque creció tras abrirse) devuelve `None` sin consumirlos
/// todos en memoria.
pub(crate) fn read_confined_from_open_file(mut file: File, max_bytes: u64) -> Option<Vec<u8>> {
    let limit = max_bytes.checked_add(1)?;
    let mut bytes = Vec::new();
    file.by_ref().take(limit).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > max_bytes {
        return None;
    }
    Some(bytes)
}

/// Apertura confinada más lectura acotada en una sola operación.
pub(crate) fn read_confined_file(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<Vec<u8>> {
    let file = open_confined_file(canonical_root, canonical, managed_dirs, max_bytes)?;
    read_confined_from_open_file(file, max_bytes)
}

/// Variante para llamadores del walker (`search_project_code_with_exclusions`)
/// que ya validaron las exclusiones sobre `rel` y sobre el destino resuelto,
/// evitando reconstruir el matcher de `.gitignore` una segunda vez por archivo.
pub(crate) fn read_confined_file_prechecked(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<Vec<u8>> {
    let file =
        open_confined_file_inner(canonical_root, canonical, managed_dirs, max_bytes, false)?;
    read_confined_from_open_file(file, max_bytes)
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
        let Some(bytes) = read_confined_file(
            &canonical_root,
            &canonical,
            managed_dirs,
            MAX_FILE_BYTES as u64,
        ) else {
            continue;
        };
        if bytes.contains(&0) {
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

    #[test]
    fn confined_open_binds_to_opened_object_when_path_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let target = proj.join("src/main.rs");
        write(&target, "ORIGINAL\n");
        let canonical_root = proj.canonicalize().unwrap();
        let canonical = target.canonicalize().unwrap();

        // Abrir confinado y, después, reemplazar el árbol por nombre.
        let opened = open_confined_file(&canonical_root, &canonical, &[], 1024)
            .expect("la apertura confinada inicial debe funcionar");
        let staging = proj.join("src/.staging");
        write(&staging, "REPLACED-AFTER-OPEN\n");
        fs::rename(&staging, &target).unwrap();
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "REPLACED-AFTER-OPEN\n"
        );

        // La lectura consume el objeto abierto, no el sustituto por nombre.
        let bytes = read_confined_from_open_file(opened, 1024).unwrap();
        assert_eq!(bytes, b"ORIGINAL\n");
    }

    #[test]
    fn confined_read_rejects_growth_after_open_and_oversize_on_open() {
        use std::io::Write as _;

        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let target = proj.join("src/main.rs");
        write(&target, "abc\n");
        let canonical_root = proj.canonicalize().unwrap();
        let canonical = target.canonicalize().unwrap();

        // Límite exacto sobre el descriptor abierto: pasa; uno menor: no.
        assert_eq!(
            read_confined_file(&canonical_root, &canonical, &[], 4).unwrap(),
            b"abc\n"
        );
        assert!(read_confined_file(&canonical_root, &canonical, &[], 3).is_none());

        // El archivo crece tras abrirse: la lectura acotada lo detecta.
        let opened = open_confined_file(&canonical_root, &canonical, &[], 64 * 1024)
            .expect("la apertura confinada inicial debe funcionar");
        let mut grown = fs::OpenOptions::new().append(true).open(&target).unwrap();
        grown.write_all(&[b'x'; 4096]).unwrap();
        drop(grown);
        assert!(read_confined_from_open_file(opened, 8).is_none());
    }

    #[test]
    fn confined_open_rejects_directory() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        let canonical_root = proj.canonicalize().unwrap();
        let dir_canonical = proj.join("src").canonicalize().unwrap();

        assert!(open_confined_file(&canonical_root, &dir_canonical, &[], 1024).is_none());
        assert!(read_confined_file(&canonical_root, &dir_canonical, &[], 1024).is_none());
        // La raíz misma tampoco es un archivo legible confinado.
        assert!(open_confined_file(&canonical_root, &canonical_root, &[], 1024).is_none());
    }

    #[cfg(all(
        unix,
        any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )
    ))]
    #[test]
    fn confined_open_rejects_final_symlink_but_canonical_internal_link_reads() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let real = proj.join("src/real.rs");
        write(&real, "contenido real\n");
        std::os::unix::fs::symlink(&real, proj.join("src/link.rs")).unwrap();
        let canonical_root = proj.canonicalize().unwrap();

        // Un alias como componente final no se sigue al abrir confinado.
        assert!(
            open_confined_file(&canonical_root, &proj.join("src/link.rs"), &[], 1024).is_none()
        );

        // La ruta explícita canoniza antes: un alias interno válido sigue
        // leyéndose como hasta ahora.
        let files = read_project_files_impl(&proj, &["src/link.rs".to_string()]).unwrap();
        assert_eq!(
            files.get("src/link.rs").map(String::as_str),
            Some("contenido real\n")
        );
    }

    #[cfg(unix)]
    #[test]
    fn confined_read_rejects_fifo_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        let fifo = proj.join("fifo.txt");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success());
        let canonical_root = proj.canonicalize().unwrap();
        let fifo_canonical = fifo.canonicalize().unwrap();

        assert!(read_confined_file(&canonical_root, &fifo_canonical, &[], 1024).is_none());

        let files = read_project_files_impl(&proj, &["fifo.txt".to_string()]).unwrap();
        assert!(files.is_empty(), "{files:?}");
    }

    #[cfg(unix)]
    #[test]
    fn read_excludes_excluded_targets_direct_and_via_alias() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join(".gitignore"), "ignored.txt\n");
        write(&proj.join(".env"), "EnvMarkerSynthetic\n");
        write(
            &proj.join("node_modules/pkg/data.txt"),
            "NodeMarkerSynthetic\n",
        );
        write(&proj.join("ignored.txt"), "IgnoredMarkerSynthetic\n");
        write(&proj.join("src/real.rs"), "fn main() {}\n");
        std::os::unix::fs::symlink(proj.join(".env"), proj.join("src/alias-env.txt")).unwrap();
        std::os::unix::fs::symlink(
            proj.join("node_modules/pkg/data.txt"),
            proj.join("src/alias-node.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            proj.join("ignored.txt"),
            proj.join("src/alias-ignored.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            proj.join("src/real.rs"),
            proj.join("src/alias-real.rs"),
        )
        .unwrap();

        // La operación confinada compartida rechaza el destino excluido.
        let canonical_root = proj.canonicalize().unwrap();
        for target in [".env", "ignored.txt", "node_modules/pkg/data.txt"] {
            let canonical = proj.join(target).canonicalize().unwrap();
            assert!(
                read_confined_file(&canonical_root, &canonical, &[], 1024).is_none(),
                "{target} debe rechazarse en la operación confinada"
            );
        }

        let requested: Vec<String> = [
            ".env",
            "src/alias-env.txt",
            "ignored.txt",
            "src/alias-ignored.txt",
            "node_modules/pkg/data.txt",
            "src/alias-node.txt",
            "src/real.rs",
            "src/alias-real.rs",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let files = read_project_files_impl(&proj, &requested).unwrap();
        assert_eq!(files.len(), 2, "{files:?}");
        assert_eq!(
            files.get("src/real.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
        assert_eq!(
            files.get("src/alias-real.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
        assert!(
            !files
                .values()
                .any(|v| v.contains("EnvMarkerSynthetic")
                    || v.contains("NodeMarkerSynthetic")
                    || v.contains("IgnoredMarkerSynthetic")),
            "{files:?}"
        );
    }
}
