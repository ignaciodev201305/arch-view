use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::scanner::{is_excluded_resolved_path, is_sensitive_path};

const MAX_FILE_BYTES: usize = 512 * 1024;

// --- Raíz confinada reutilizable (optimización del escáner) ---
//
// `ConfinedRoot` abre `canonical_root` una sola vez y reutiliza el descriptor
// para abrir cada archivo relativo a él con `openat`, evitando un `open` de la
// raíz por archivo. En Linux/macOS el descriptor es de solo lectura y
// `openat` sobre él es thread-safe, por lo que `&ConfinedRoot` es `Sync` y se
// puede compartir entre los workers del recorrido paralelo. En el resto de
// plataformas conserva la ruta canónica y delega en la apertura por ruta
// con validación dev/ino.

#[cfg(all(
    unix,
    any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
const AT_FDCWD: std::ffi::c_int = -100;

pub(crate) struct ConfinedRoot {
    canonical_root: PathBuf,
    #[cfg(all(
        unix,
        any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )
    ))]
    root_fd: std::os::unix::io::OwnedFd,
}

impl ConfinedRoot {
    pub(crate) fn new(canonical_root: &Path) -> Option<Self> {
        #[cfg(all(
            unix,
            any(
                target_os = "linux",
                target_os = "android",
                target_os = "macos",
                target_os = "ios"
            )
        ))]
        {
            use std::os::unix::ffi::OsStrExt;
            use std::os::unix::io::FromRawFd;

            let root_c = std::ffi::CString::new(canonical_root.as_os_str().as_bytes()).ok()?;
            let fd = unsafe {
                openat(
                    AT_FDCWD,
                    root_c.as_ptr(),
                    CONF_O_DIRECTORY | CONF_O_NOFOLLOW | CONF_O_CLOEXEC,
                )
            };
            if fd < 0 {
                return None;
            }
            let root_fd = unsafe { std::os::unix::io::OwnedFd::from_raw_fd(fd) };
            Some(Self {
                canonical_root: canonical_root.to_path_buf(),
                root_fd,
            })
        }
        #[cfg(not(all(
            unix,
            any(
                target_os = "linux",
                target_os = "android",
                target_os = "macos",
                target_os = "ios"
            )
        )))]
        {
            Some(Self {
                canonical_root: canonical_root.to_path_buf(),
            })
        }
    }

    /// Abre `canonical` relativo al descriptor de la raíz (Unix) o por ruta
    /// validada (resto), devolviendo también el `Metadata` ya consultado sobre
    /// el descriptor abierto para evitar un segundo `fstat`.
    pub(crate) fn open_file_with_metadata(
        &self,
        canonical: &Path,
        managed_dirs: &[PathBuf],
        max_bytes: u64,
        check_exclusions: bool,
    ) -> Option<(File, std::fs::Metadata)> {
        let canonical_root = &self.canonical_root;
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
        let file = self.open_via_root_fd(canonical)?;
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
        let file = {
            let f = File::open(canonical).ok()?;
            #[cfg(target_os = "windows")]
            if !verify_windows_handle_confined(&f, canonical_root, managed_dirs, check_exclusions) {
                return None;
            }
            f
        };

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
        Some((file, metadata))
    }

    /// Abre `canonical` relativo al descriptor de la raíz (Unix) o por ruta
    /// validada (resto). Aplica confinamiento, directorios gestionados y,
    /// opcionalmente, la política de exclusión sobre el destino resuelto.
    pub(crate) fn open_file(
        &self,
        canonical: &Path,
        managed_dirs: &[PathBuf],
        max_bytes: u64,
        check_exclusions: bool,
    ) -> Option<File> {
        self.open_file_with_metadata(canonical, managed_dirs, max_bytes, check_exclusions)
            .map(|(file, _)| file)
    }

    /// Recorre los componentes de `canonical` a partir del descriptor de la
    /// raíz ya abierto, abriendo cada directorio intermedio y el archivo final
    /// con `O_NOFOLLOW`. Un alias introducido en cualquier componente durante
    /// la operación hace fallar la apertura en lugar de seguirse silenciosamente.
    #[cfg(all(
        unix,
        any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )
    ))]
    fn open_via_root_fd(&self, canonical: &Path) -> Option<File> {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::{AsRawFd, FromRawFd};

        let rel = canonical.strip_prefix(&self.canonical_root).ok()?;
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

        let last = names.len() - 1;
        // El primer openat parte de root_fd (que no poseemos; no se envuelve
        // en File). Los directorios intermedios se envuelven en File para que
        // su descriptor se cierre al avanzar al siguiente componente.
        let mut current_fd = self.root_fd.as_raw_fd();
        let mut _dir_file: Option<File> = None;

        for (idx, name) in names.iter().enumerate() {
            let c_name = std::ffi::CString::new(name.as_bytes()).ok()?;
            let flags = if idx == last {
                // O_NONBLOCK evita bloquearse si el destino final es un FIFO;
                // el tipo se rechaza después sobre el descriptor abierto.
                CONF_O_NOFOLLOW | CONF_O_NONBLOCK | CONF_O_CLOEXEC
            } else {
                CONF_O_DIRECTORY | CONF_O_NOFOLLOW | CONF_O_CLOEXEC
            };
            let fd = unsafe { openat(current_fd, c_name.as_ptr(), flags) };
            if fd < 0 {
                return None;
            }
            let opened = unsafe { File::from_raw_fd(fd) };
            if idx == last {
                return Some(opened);
            }
            current_fd = opened.as_raw_fd();
            // Al reasignar, el File del directorio anterior se drops y cierra
            // su descriptor (excepto root_fd, que nunca se envuelve).
            _dir_file = Some(opened);
        }
        None
    }
}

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

#[cfg(target_os = "windows")]
fn verify_windows_handle_confined(
    file: &File,
    canonical_root: &Path,
    managed_dirs: &[PathBuf],
    check_exclusions: bool,
) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            h_file: *mut c_void,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
    }

    const VOLUME_NAME_DOS: u32 = 0x0;
    let handle = file.as_raw_handle();
    let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, VOLUME_NAME_DOS) };
    if needed == 0 || needed > 32_768 {
        return false;
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe {
        GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, VOLUME_NAME_DOS)
    };
    if written == 0 || written as usize >= buf.len() {
        return false;
    }
    buf.truncate(written as usize);
    let final_os = std::ffi::OsString::from_wide(&buf);
    let final_path = PathBuf::from(final_os);
    if final_path == canonical_root || !final_path.starts_with(canonical_root) {
        return false;
    }
    if crate::cache::path_is_in_managed_dirs(&final_path, managed_dirs) {
        return false;
    }
    if check_exclusions && is_excluded_resolved_path(canonical_root, &final_path) {
        return false;
    }
    true
}

/// Abre `canonical` confinado a `canonical_root`, valida que sea un archivo
/// regular de tamaño <= `max_bytes` sobre el descriptor abierto y lo devuelve
/// listo para leer sin reabrir por nombre. Mantiene la comprobación completa
/// de exclusiones sobre el destino resuelto para los llamadores que no la han
/// aplicado previamente.
pub(crate) fn open_confined_file(
    canonical_root: &Path,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<File> {
    let root = ConfinedRoot::new(canonical_root)?;
    root.open_file(canonical, managed_dirs, max_bytes, true)
}

/// Variante para llamadores que ya aplicaron las reglas de exclusión y
/// `.gitignore`/`.ignore` sobre el destino resuelto (p. ej. el escáner tras
/// el filtrado del walker). Omite `is_excluded_resolved_path` pero mantiene
/// confinamiento a `canonical_root`, exclusión de `managed_dirs`,
/// `O_NOFOLLOW`/`openat` relativo al descriptor de la raíz y validación
/// `is_file()`/`!is_fifo()` sobre el descriptor abierto.
pub(crate) fn open_confined_file_prechecked(
    root: &ConfinedRoot,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<File> {
    root.open_file(canonical, managed_dirs, max_bytes, false)
}

/// Igual que `open_confined_file_prechecked`, devolviendo también el `Metadata`
/// del descriptor abierto para unificar `fstat` y lectura/hashing.
pub(crate) fn open_confined_file_prechecked_with_metadata(
    root: &ConfinedRoot,
    canonical: &Path,
    managed_dirs: &[PathBuf],
    max_bytes: u64,
) -> Option<(File, std::fs::Metadata)> {
    root.open_file_with_metadata(canonical, managed_dirs, max_bytes, false)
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
    let confined_root = ConfinedRoot::new(&canonical_root).ok_or_else(|| {
        format!(
            "no se pudo abrir la raíz confinada: {}",
            canonical_root.display()
        )
    })?;

    let mut result: HashMap<String, String> = HashMap::new();
    #[cfg(unix)]
    let mut excluded_hardlinks: Option<std::collections::HashSet<(u64, u64)>> = None;
    for rel in relative_paths {
        if is_sensitive_path(rel) {
            continue;
        }
        let Some(canonical) = resolve_inside(&canonical_root, project_path, rel, managed_dirs)
        else {
            continue;
        };
        let Some((file, metadata)) = confined_root.open_file_with_metadata(
            &canonical,
            managed_dirs,
            MAX_FILE_BYTES as u64,
            true,
        ) else {
            continue;
        };
        #[cfg(unix)]
        if crate::scanner::is_hardlink_to_excluded(
            &metadata,
            &canonical_root,
            managed_dirs,
            &mut excluded_hardlinks,
        ) {
            continue;
        }
        #[cfg(not(unix))]
        let _ = metadata;
        let Some(bytes) = read_confined_from_open_file(file, MAX_FILE_BYTES as u64) else {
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

// Adaptación de rutas canónicas de Windows para ShellExecuteW.
//
// `Path::canonicalize` devuelve en Windows rutas verbatim (`\\?\C:\...`
// o `\\?\UNC\servidor\recurso\...`), que desactivan el análisis de rutas
// Win32. ShellExecuteW no garantiza soporte para esa forma, así que antes
// de llamarlo se convierte a la forma DOS (`C:\...`) o UNC
// (`\\servidor\recurso\...`) equivalente. Solo se aceptan conversiones sin
// cambio de objeto; las formas ambiguas o no soportadas se rechazan con
// error: espacio de nombres de dispositivo `\\.\`, namespace NT `\??\`,
// rutas relativas o sin unidad absoluta, componentes `.`/`..`, puntos o
// espacios finales (la forma DOS los descartaría), nombres de dispositivo
// DOS reservados, `:` de unidad o de flujo alternativo dentro de un
// componente, separadores `/` y rutas cuya forma DOS/UNC supera MAX_PATH.
// La función opera sobre unidades UTF-16 para probarla con datos
// sintéticos en cualquier plataforma.
#[cfg(any(target_os = "windows", test))]
const SHELL_MAX_PATH_UNITS: usize = 260;
#[cfg(any(target_os = "windows", test))]
const SHELL_BACKSLASH: u16 = 0x5C;
#[cfg(any(target_os = "windows", test))]
const SHELL_SLASH: u16 = 0x2F;
#[cfg(any(target_os = "windows", test))]
const SHELL_QUESTION: u16 = 0x3F;
#[cfg(any(target_os = "windows", test))]
const SHELL_DOT: u16 = 0x2E;
#[cfg(any(target_os = "windows", test))]
const SHELL_COLON: u16 = 0x3A;
#[cfg(any(target_os = "windows", test))]
const SHELL_SPACE: u16 = 0x20;

#[cfg(any(target_os = "windows", test))]
fn is_ascii_letter_unit(unit: u16) -> bool {
    (0x41..=0x5A).contains(&unit) || (0x61..=0x7A).contains(&unit)
}

#[cfg(any(target_os = "windows", test))]
fn shell_component_error(component: &[u16]) -> Option<&'static str> {
    if component.is_empty() {
        return Some("componente vacío");
    }
    if (component.len() == 1 && component[0] == SHELL_DOT)
        || (component.len() == 2 && component[0] == SHELL_DOT && component[1] == SHELL_DOT)
    {
        return Some("componente '.' o '..' (la forma DOS lo normalizaría)");
    }
    match component[component.len() - 1] {
        SHELL_DOT | SHELL_SPACE => {
            return Some("punto o espacio final (la forma DOS lo descartaría)");
        }
        _ => {}
    }
    if component.contains(&SHELL_COLON) {
        return Some("':' de unidad o de flujo alternativo dentro de un componente");
    }
    let base_end = component
        .iter()
        .position(|&u| u == SHELL_DOT)
        .unwrap_or(component.len());
    let base = String::from_utf16_lossy(&component[..base_end]).to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        return Some("nombre de dispositivo DOS reservado");
    }
    None
}

#[cfg(any(target_os = "windows", test))]
fn validate_shell_components(body: &[u16]) -> Result<(), String> {
    if body.is_empty() {
        return Err("ruta sin componentes tras la raíz".to_string());
    }
    for component in body.split(|&u| u == SHELL_BACKSLASH) {
        if let Some(reason) = shell_component_error(component) {
            return Err(format!(
                "componente {}: {reason}",
                String::from_utf16_lossy(component)
            ));
        }
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn validate_shell_unc_body(body: &[u16]) -> Result<(), String> {
    let components: Vec<&[u16]> = body.split(|&u| u == SHELL_BACKSLASH).collect();
    if components.len() < 2 {
        return Err("UNC incompleta: falta el servidor o el recurso".to_string());
    }
    for component in components {
        if let Some(reason) = shell_component_error(component) {
            return Err(format!(
                "componente {}: {reason}",
                String::from_utf16_lossy(component)
            ));
        }
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn adapt_path_for_shell(input: &[u16]) -> Result<Vec<u16>, String> {
    if input.is_empty() {
        return Err("ruta vacía".to_string());
    }
    if input.contains(&0) {
        return Err("la ruta contiene un carácter nulo".to_string());
    }
    if input.contains(&SHELL_SLASH) {
        return Err("separadores '/' no soportados; la ruta canónica usa '\\'".to_string());
    }

    let bs = SHELL_BACKSLASH;
    let is_drive_absolute = |units: &[u16]| {
        units.len() >= 3
            && is_ascii_letter_unit(units[0])
            && units[1] == SHELL_COLON
            && units[2] == bs
    };

    let adapted: Vec<u16> = if input.starts_with(&[bs, bs, SHELL_QUESTION, bs]) {
        let rest = &input[4..];
        if rest.starts_with(&[0x55, 0x4E, 0x43, bs]) {
            // \\?\UNC\<servidor>\<recurso>\... -> \\<servidor>\<recurso>\...
            let unc_body = &rest[4..];
            validate_shell_unc_body(unc_body)?;
            let mut converted = vec![bs, bs];
            converted.extend_from_slice(unc_body);
            converted
        } else if is_drive_absolute(rest) {
            // \\?\C:\... -> C:\...
            validate_shell_components(&rest[3..])?;
            rest.to_vec()
        } else {
            return Err(
                "prefijo verbatim no soportado; se esperaba \\\\?\\<unidad>:\\ o \\\\?\\UNC\\"
                    .to_string(),
            );
        }
    } else if input.starts_with(&[bs, bs, SHELL_DOT, bs]) {
        return Err(
            "espacio de nombres de dispositivo \\\\.\\ no soportado por ShellExecuteW".to_string(),
        );
    } else if input.starts_with(&[bs, bs]) {
        // UNC estándar: se conserva tal cual tras validarla.
        validate_shell_unc_body(&input[2..])?;
        input.to_vec()
    } else if is_drive_absolute(input) {
        // DOS absoluta: se conserva tal cual tras validarla.
        validate_shell_components(&input[3..])?;
        input.to_vec()
    } else {
        return Err(
            "forma no soportada; se esperaba unidad DOS absoluta (C:\\...) o UNC \
             (\\\\servidor\\recurso\\...)"
                .to_string(),
        );
    };

    if adapted.len() + 1 > SHELL_MAX_PATH_UNITS {
        return Err(format!(
            "la forma DOS/UNC ocuparía {} unidades UTF-16 y supera MAX_PATH \
             ({SHELL_MAX_PATH_UNITS} incluido el terminador)",
            adapted.len() + 1
        ));
    }
    Ok(adapted)
}

// Resultado de CoInitializeEx para ShellExecuteW. Según la documentación
// de Microsoft, S_OK y S_FALSE son éxito (S_FALSE: COM ya estaba
// inicializado en este hilo) y todo éxito debe balancearse con una llamada
// a CoUninitialize. RPC_E_CHANGED_MODE significa que el hilo ya tenía COM
// inicializado con un modelo de apartamento incompatible: esa llamada
// falló, no adquirió obligación de balanceo y no se debe desinicializar
// el COM ajeno.
#[cfg(any(target_os = "windows", test))]
const S_OK: i32 = 0;
#[cfg(any(target_os = "windows", test))]
const S_FALSE: i32 = 1;
#[cfg(any(target_os = "windows", test))]
const RPC_E_CHANGED_MODE: i32 = 0x8001_0106_u32 as i32;

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq)]
enum ComInitOutcome {
    Owned,
    ForeignIncompatible,
    Failed(i32),
}

#[cfg(any(target_os = "windows", test))]
fn classify_co_initialize(hr: i32) -> ComInitOutcome {
    match hr {
        S_OK | S_FALSE => ComInitOutcome::Owned,
        RPC_E_CHANGED_MODE => ComInitOutcome::ForeignIncompatible,
        other => ComInitOutcome::Failed(other),
    }
}

#[cfg(any(target_os = "windows", test))]
fn shell_execute_error(code: isize) -> &'static str {
    // Códigos SE_ERR_* documentados para el valor de retorno de ShellExecuteW.
    match code {
        0 => "memoria/recursos del sistema operativo insuficientes",
        2 => "archivo no encontrado",
        3 => "ruta no encontrada",
        5 => "acceso denegado",
        8 => "memoria insuficiente",
        11 => "formato no válido",
        26 => "violación al compartir el archivo",
        27 => "asociación de archivo incompleta o no válida",
        28 => "tiempo de espera agotado en el intercambio dinámico de datos",
        29 => "fallo en el intercambio dinámico de datos",
        30 => "intercambio dinámico de datos ocupado",
        31 => "sin asociación para el tipo de archivo",
        32 => "biblioteca de intercambio dinámico de datos no encontrada",
        _ => "código de error desconocido",
    }
}

#[cfg(any(target_os = "windows", test))]
fn check_shell_execute_result(code: isize, canonical: &Path) -> Result<(), String> {
    // Contrato de ShellExecuteW: > 32 es éxito; <= 32 es un código de error.
    if code > 32 {
        Ok(())
    } else {
        Err(format!(
            "ShellExecuteW no pudo abrir {}: {} ({code})",
            canonical.display(),
            shell_execute_error(code)
        ))
    }
}

#[cfg(target_os = "windows")]
fn verify_shell_path_equivalence(canonical: &Path, adapted: &[u16]) -> Result<(), String> {
    use std::os::windows::ffi::OsStringExt;

    let adapted_os = std::ffi::OsString::from_wide(adapted);
    let round_trip = Path::new(&adapted_os).canonicalize().map_err(|e| {
        format!(
            "la ruta adaptada para ShellExecuteW no se pudo verificar contra {}: {e}",
            canonical.display()
        )
    })?;
    if round_trip != canonical {
        return Err(format!(
            "la ruta adaptada para ShellExecuteW no equivale a {} (resolvió a {})",
            canonical.display(),
            round_trip.display()
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn open_document_windows(canonical: &Path) -> Result<(), String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_cmd: i32,
        ) -> *mut c_void;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, co_init: u32) -> i32;
        fn CoUninitialize();
    }

    const SW_SHOWNORMAL: i32 = 1;
    // ShellExecuteW puede delegar en extensiones del shell activadas por
    // COM; algunas exigen STA. La documentación recomienda inicializar
    // siempre COM con esta combinación antes de llamar.
    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;

    // La ruta canónica llega en forma verbatim, no garantizada por
    // ShellExecuteW: se adapta a DOS/UNC equivalente y se verifica por
    // round-trip antes de abrir. La ruta validada llega como dato
    // (lpFile), sin intérprete ni línea de comandos; para documentos,
    // lpParameters/lpDirectory deben ser NULL.
    let wide: Vec<u16> = canonical.as_os_str().encode_wide().collect();
    let mut file_wide = adapt_path_for_shell(&wide).map_err(|e| {
        format!(
            "no se puede adaptar {} a la forma DOS/UNC de ShellExecuteW: {e}",
            canonical.display()
        )
    })?;
    verify_shell_path_equivalence(canonical, &file_wide)?;
    file_wide.push(0);
    let operation_wide: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();

    let hr = unsafe {
        CoInitializeEx(
            ptr::null_mut(),
            COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
        )
    };
    let owned = match classify_co_initialize(hr) {
        ComInitOutcome::Owned => true,
        // COM ya inicializado por otro dueño con un modelo incompatible:
        // esta llamada falló y no balancea nada. ShellExecuteW corre bajo
        // el apartamento ajeno y nunca se desinicializa COM ajeno. Una
        // extensión que exija STA en un hilo MTA aun así puede fallar y
        // ese error se reporta vía el resultado de ShellExecuteW.
        ComInitOutcome::ForeignIncompatible => false,
        ComInitOutcome::Failed(code) => {
            return Err(format!(
                "CoInitializeEx falló antes de ShellExecuteW para {} (HRESULT 0x{:08X})",
                canonical.display(),
                code as u32
            ));
        }
    };

    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            operation_wide.as_ptr(),
            file_wide.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    let checked = check_shell_execute_result(result as isize, canonical);

    if owned {
        // Balancea exactamente este CoInitializeEx (S_OK o S_FALSE).
        unsafe { CoUninitialize() };
    }
    checked
}

/// Allowlist estricta de extensiones de código/texto plano para el fallback al
/// manejador del sistema operativo (`xdg-open`/`open`/`ShellExecuteW`). Nunca
/// delega ejecutables, scripts ni accesos directos (`.exe`, `.bat`, `.sh`,
/// `.lnk`, `.desktop`, `.app`, `.ps1`, etc.) al manejador por defecto del SO.
pub(crate) fn is_safe_fallback_document(canonical: &Path) -> bool {
    const ALLOWED_EXTS: &[&str] = &[
        "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "cs", "c", "h", "cpp",
        "cc", "cxx", "hpp", "hh", "rb", "php", "swift", "kt", "kts", "scala", "lua", "sql", "json",
        "jsonc", "toml", "yaml", "yml", "xml", "html", "htm", "css", "scss", "sass", "less", "md",
        "markdown", "txt", "rst", "adoc", "ini", "cfg", "conf", "graphql", "gql", "proto", "vue",
        "svelte", "astro", "prisma", "tf", "tfvars", "hcl", "dockerfile", "lock", "csv", "tsv",
        "svg", "gitignore", "editorconfig", "dockerignore",
    ];
    let Some(ext) = canonical.extension().and_then(|e| e.to_str()) else {
        let name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        return matches!(
            name.as_str(),
            "readme" | "license" | "makefile" | "dockerfile" | "cargo.lock" | "cmakelists.txt"
        );
    };
    let lower = ext.to_ascii_lowercase();
    ALLOWED_EXTS.contains(&lower.as_str())
}

fn spawn_fallback(canonical: &Path) -> Result<(), String> {
    if !is_safe_fallback_document(canonical) {
        return Err(format!(
            "tipo de archivo no permitido para el fallback del sistema ({}); configurá un editor de texto en Ajustes",
            canonical.display()
        ));
    }
    #[cfg(target_os = "windows")]
    {
        open_document_windows(canonical)
    }
    #[cfg(target_os = "macos")]
    {
        let path_str = canonical.to_string_lossy().into_owned();
        spawn_editor("open", &[&path_str])
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let path_str = canonical.to_string_lossy().into_owned();
        spawn_editor("xdg-open", &[&path_str])
    }
}

fn open_canonical_with<F, G>(
    canonical: &Path,
    line: Option<u32>,
    editor_cmd: &str,
    launch_editor: F,
    launch_fallback: G,
) -> Result<(), String>
where
    F: FnOnce(&str, &[&str]) -> Result<(), String>,
    G: FnOnce(&Path) -> Result<(), String>,
{
    let cmd = editor_cmd.trim();
    let cmd = if cmd.is_empty() { "code" } else { cmd };
    let base = editor_base_name(cmd);
    let path_str = canonical.to_string_lossy().into_owned();

    let primary: Result<(), String> = if base == "code" || base == "cursor" {
        match line {
            Some(line_no) => {
                let goto = format!("{path_str}:{line_no}");
                launch_editor(cmd, &["--goto", &goto])
            }
            None => launch_editor(cmd, &[&path_str]),
        }
    } else {
        launch_editor(cmd, &[&path_str])
    };

    match primary {
        Ok(()) => Ok(()),
        Err(editor_err) => launch_fallback(canonical).map_err(|fallback_err| {
            format!("{editor_err}; tampoco abrió el sistema: {fallback_err}")
        }),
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
    let canonical = resolve_inside(&canonical_root, project_path, relative_path, managed_dirs)
        .ok_or_else(|| format!("ruta fuera del proyecto o inexistente: {relative_path}"))?;

    open_canonical_with(&canonical, line, editor_cmd, spawn_editor, spawn_fallback)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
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
        let files =
            read_project_files_impl_with_exclusions(&proj, &["src/main.rs".to_string()], &managed)
                .unwrap();
        assert_eq!(
            files.get("src/main.rs").map(String::as_str),
            Some("fn main() {}\n")
        );
    }

    #[test]
    fn editor_success_uses_normal_launch_and_skips_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        let canonical = proj.join("src/main.rs").canonicalize().unwrap();

        let events = RefCell::new(Vec::new());
        let result = open_canonical_with(
            &canonical,
            Some(7),
            "  ",
            |program, args| {
                events
                    .borrow_mut()
                    .push(format!("editor:{program}|{}", args.join("|")));
                Ok(())
            },
            |path| {
                events
                    .borrow_mut()
                    .push(format!("fallback:{}", path.display()));
                Ok(())
            },
        );

        result.unwrap();
        assert_eq!(
            events.into_inner(),
            [format!("editor:code|--goto|{}:7", canonical.display())]
        );
    }

    #[test]
    fn editor_failure_delegates_only_validated_path_to_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        let canonical = proj.join("src/main.rs").canonicalize().unwrap();

        let events = RefCell::new(Vec::new());
        let result = open_canonical_with(
            &canonical,
            None,
            "code",
            |program, args| {
                events
                    .borrow_mut()
                    .push(format!("editor:{program}|{}", args.join("|")));
                Err("no se pudo lanzar 'code': simulado".to_string())
            },
            |path| {
                events
                    .borrow_mut()
                    .push(format!("fallback:{}", path.display()));
                Ok(())
            },
        );

        result.unwrap();
        assert_eq!(
            events.into_inner(),
            [
                format!("editor:code|{}", canonical.display()),
                format!("fallback:{}", canonical.display()),
            ]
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
        std::os::unix::fs::symlink(proj.join("ignored.txt"), proj.join("src/alias-ignored.txt"))
            .unwrap();
        std::os::unix::fs::symlink(proj.join("src/real.rs"), proj.join("src/alias-real.rs"))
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
            !files.values().any(|v| v.contains("EnvMarkerSynthetic")
                || v.contains("NodeMarkerSynthetic")
                || v.contains("IgnoredMarkerSynthetic")),
            "{files:?}"
        );
    }

    #[test]
    fn editor_and_fallback_errors_are_both_reported() {
        let result = open_canonical_with(
            Path::new("doc.txt"),
            None,
            "code",
            |_, _| Err("fallo del editor".to_string()),
            |_| Err("sin asociación para el tipo de archivo (31)".to_string()),
        );
        let err = result.unwrap_err();
        assert!(err.contains("fallo del editor"), "{err}");
        assert!(err.contains("(31)"), "{err}");
    }

    #[test]
    fn shell_execute_result_only_succeeds_above_32() {
        let path = Path::new("doc.txt");
        check_shell_execute_result(33, path).unwrap();
        for code in [32, 31, 5, 0] {
            let err = check_shell_execute_result(code, path).unwrap_err();
            assert!(err.contains("doc.txt"), "{err}");
            assert!(err.contains(&format!("({code})")), "{err}");
        }
        assert!(shell_execute_error(31).contains("sin asociación"));
    }

    #[test]
    fn non_code_editor_never_receives_goto() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        write(&proj.join("src/main.rs"), "fn main() {}\n");
        let canonical = proj.join("src/main.rs").canonicalize().unwrap();

        let events = RefCell::new(Vec::new());
        let result = open_canonical_with(
            &canonical,
            Some(42),
            "notepad",
            |program, args| {
                events
                    .borrow_mut()
                    .push(format!("editor:{program}|{}", args.join("|")));
                Ok(())
            },
            |_| panic!("el fallback no debe correr si el editor tuvo éxito"),
        );

        result.unwrap();
        assert_eq!(
            events.into_inner(),
            [format!("editor:notepad|{}", canonical.display())]
        );
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn wide_lossy(units: &[u16]) -> String {
        String::from_utf16_lossy(units)
    }

    #[test]
    fn adapt_verbatim_dos_and_unc_to_shell_forms() {
        let adapted = adapt_path_for_shell(&wide(r"\\?\C:\Users\Ana\doc.txt")).unwrap();
        assert_eq!(wide_lossy(&adapted), r"C:\Users\Ana\doc.txt");

        let adapted =
            adapt_path_for_shell(&wide(r"\\?\UNC\servidor\recurso\carpeta\doc.txt")).unwrap();
        assert_eq!(wide_lossy(&adapted), r"\\servidor\recurso\carpeta\doc.txt");
    }

    #[test]
    fn adapt_preserves_plain_dos_unc_and_non_ascii() {
        let cases: &[(&str, &str)] = &[
            (r"C:\Users\Ana\doc.txt", r"C:\Users\Ana\doc.txt"),
            (r"\\servidor\recurso\doc.txt", r"\\servidor\recurso\doc.txt"),
            (
                r"\\?\C:\usuarios\ñoño\archivo ñ.txt",
                r"C:\usuarios\ñoño\archivo ñ.txt",
            ),
            (
                r"\\?\UNC\servidor\recurso\doc.txt",
                r"\\servidor\recurso\doc.txt",
            ),
        ];
        for (input, expected) in cases {
            let adapted = adapt_path_for_shell(&wide(input)).unwrap();
            assert_eq!(wide_lossy(&adapted), *expected, "entrada: {input}");
        }
    }

    #[test]
    fn adapt_rejects_unsupported_namespaces_and_relative_forms() {
        let cases: &[&str] = &[
            r"\\.\C:\doc.txt",
            r"\??\C:\doc.txt",
            r"\\?\UNC\servidor",
            r"\\?\UNC\\recurso\doc.txt",
            r"\\?\C:doc.txt",
            "C:doc.txt",
            r"\doc.txt",
            r"carpeta\doc.txt",
            "C:/carpeta/doc.txt",
            "//servidor/recurso/doc.txt",
            r"\\servidor\",
        ];
        for input in cases {
            let err = adapt_path_for_shell(&wide(input)).unwrap_err();
            assert!(!err.is_empty(), "entrada: {input}");
        }
        assert!(adapt_path_for_shell(&[]).is_err());
        let mut with_nul = wide(r"C:\doc.txt");
        with_nul.insert(3, 0);
        assert!(adapt_path_for_shell(&with_nul).is_err());
    }

    #[test]
    fn adapt_rejects_ambiguous_components() {
        let cases: &[&str] = &[
            r"\\?\C:\a\..\b.txt",
            r"\\?\C:\a\.\b.txt",
            r"\\?\C:\a\archivo.txt.",
            r"\\?\C:\a\archivo.txt ",
            r"\\?\C:\a\CON",
            r"\\?\C:\a\con.txt",
            r"\\?\C:\a\LPT1",
            r"\\?\C:\a\archivo.txt:oculto",
            r"\\?\C:\a\\b.txt",
            r"\\?\C:\a\b.txt\\",
        ];
        for input in cases {
            assert!(
                adapt_path_for_shell(&wide(input)).is_err(),
                "debió rechazar: {input}"
            );
        }
    }

    #[test]
    fn adapt_enforces_max_path_on_the_converted_form() {
        // 259 unidades convertidas + terminador = 260: aceptada.
        let ok259 = format!(r"\\?\C:\{}.txt", "a".repeat(252));
        let adapted = adapt_path_for_shell(&wide(&ok259)).unwrap();
        assert_eq!(adapted.len(), 259);

        // 260 unidades convertidas + terminador = 261 > MAX_PATH: rechazada.
        let err260 = format!(r"\\?\C:\{}.txt", "a".repeat(253));
        let err = adapt_path_for_shell(&wide(&err260)).unwrap_err();
        assert!(err.contains("MAX_PATH"), "{err}");
    }

    #[test]
    fn co_initialize_outcomes_match_the_documented_contract() {
        assert_eq!(RPC_E_CHANGED_MODE, -2_147_417_850);
        assert_eq!(classify_co_initialize(S_OK), ComInitOutcome::Owned);
        assert_eq!(classify_co_initialize(S_FALSE), ComInitOutcome::Owned);
        assert_eq!(
            classify_co_initialize(RPC_E_CHANGED_MODE),
            ComInitOutcome::ForeignIncompatible
        );
        let e_fail = 0x8000_4005_u32 as i32;
        assert_eq!(
            classify_co_initialize(e_fail),
            ComInitOutcome::Failed(e_fail)
        );
    }
}
