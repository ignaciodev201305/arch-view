//! Extracción determinista de símbolos (funciones, métodos, identificadores y
//! comandos) para Rust (incl. Tauri), TS/JS (incl. React) y Python.
//!
//! Análisis por líneas sin expresiones regulares: cada línea se "limpia"
//! (comentarios y literales se sustituyen por espacios conservando las
//! posiciones) y sobre la línea limpia se reconocen definiciones con conteo
//! de llaves o indentación. El mismo contenido produce siempre el mismo
//! listado, en orden de aparición. No hay red ni LLM.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Symbol {
    /// Línea 1-based de la definición.
    pub line: usize,
    pub name: String,
    pub kind: String,
    pub language: String,
}

/// Lenguaje indexable de una ruta relativa; `None` para extensiones sin
/// extractor.
pub fn language_for_path(rel_path: &str) -> Option<&'static str> {
    let base = rel_path.rsplit('/').next()?;
    let extension = base.rsplit_once('.').map(|(_, ext)| ext)?;
    match extension.to_ascii_lowercase().as_str() {
        "rs" => Some("rust"),
        "ts" | "mts" | "cts" => Some("typescript"),
        "tsx" => Some("tsx"),
        "js" | "mjs" | "cjs" => Some("javascript"),
        "jsx" => Some("jsx"),
        "py" | "pyi" => Some("python"),
        _ => None,
    }
}

/// Extrae los símbolos de un archivo según su extensión.
pub fn extract_symbols(rel_path: &str, content: &str) -> Vec<Symbol> {
    match language_for_path(rel_path) {
        Some("rust") => extract_rust(content),
        Some(language @ ("typescript" | "tsx" | "javascript" | "jsx")) => {
            extract_ts_js(content, language)
        }
        Some("python") => extract_python(content),
        _ => Vec::new(),
    }
}

fn is_react_like(language: &str) -> bool {
    matches!(language, "tsx" | "jsx")
}

/// Nombre de componente React: inicial mayúscula con alguna minúscula después.
fn is_component_name(name: &str, language: &str) -> bool {
    is_react_like(language)
        && name.chars().next().is_some_and(|c| c.is_uppercase())
        && name.chars().skip(1).any(|c| c.is_lowercase())
}

const MAX_SYMBOLS_PER_FILE: usize = 5000;

fn push_symbol(
    symbols: &mut Vec<Symbol>,
    line: usize,
    name: String,
    kind: &'static str,
    language: &str,
) {
    if symbols.len() >= MAX_SYMBOLS_PER_FILE || name.len() > 256 {
        return;
    }
    symbols.push(Symbol {
        line,
        name,
        kind: kind.to_string(),
        language: language.to_string(),
    });
}

// --- Utilidades de lectura de palabras --------------------------------------

fn read_identifier(chars: &[char], pos: &mut usize) -> Option<String> {
    let start = *pos;
    if !chars
        .get(start)
        .is_some_and(|&c| c.is_alphabetic() || c == '_' || c == '$')
    {
        return None;
    }
    while chars
        .get(*pos)
        .is_some_and(|&c| c.is_alphanumeric() || c == '_' || c == '$')
    {
        *pos += 1;
    }
    Some(chars[start..*pos].iter().collect())
}

/// Palabra completa en `pos` sin avanzar el cursor.
fn peek_word(chars: &[char], mut pos: usize) -> Option<String> {
    while chars.get(pos).is_some_and(|c: &char| c.is_whitespace()) {
        pos += 1;
    }
    let mut end = pos;
    while end < chars.len()
        && (chars[end].is_alphanumeric() || chars[end] == '_' || chars[end] == '$')
    {
        end += 1;
    }
    if end == pos {
        None
    } else {
        Some(chars[pos..end].iter().collect())
    }
}

fn skip_whitespace(chars: &[char], pos: &mut usize) {
    while chars.get(*pos).is_some_and(|c: &char| c.is_whitespace()) {
        *pos += 1;
    }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn is_word_boundary(chars: &[char], index: usize) -> bool {
    chars.get(index).is_some_and(|&c| is_word_char(c))
        && (index == 0 || !is_word_char(chars[index - 1]))
}

/// Procesar literales antes que comentarios para respetar, por ejemplo, URLs.
fn mask_quoted(chars: &mut [char], pos: &mut usize, quote: &mut Option<char>) -> bool {
    let Some(delimiter) = *quote else {
        return false;
    };
    let current = chars[*pos];
    if current == delimiter {
        *quote = None;
    }
    let end = (*pos + if current == '\\' { 2 } else { 1 }).min(chars.len());
    chars[*pos..end].fill(' ');
    *pos = end;
    true
}

fn blank_to_spaces(chars: &mut [char], from: usize, to: usize) {
    for slot in chars.iter_mut().take(to).skip(from) {
        *slot = ' ';
    }
}

// --- Limpieza de líneas: Rust ------------------------------------------------

#[derive(Default)]
struct RustLineState {
    block_comment_depth: u32,
    /// Cantidad de `#` del raw string abierto (`r#"..."#`).
    raw_string_hashes: Option<u32>,
    /// Comilla del string sin cerrar que continúa en la línea siguiente.
    pending_quote: Option<char>,
}

impl RustLineState {
    fn clean_line(&mut self, line: &str) -> Vec<char> {
        let mut chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        let mut in_string: Option<char> = self.pending_quote.take();
        while i < chars.len() {
            if self.block_comment_depth > 0 {
                if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    self.block_comment_depth += 1;
                    blank_to_spaces(&mut chars, i, i + 2);
                    i += 2;
                } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    self.block_comment_depth -= 1;
                    blank_to_spaces(&mut chars, i, i + 2);
                    i += 2;
                } else {
                    chars[i] = ' ';
                    i += 1;
                }
                continue;
            }
            if let Some(hashes) = self.raw_string_hashes {
                if chars[i] == '"' {
                    let mut j = i + 1;
                    let mut seen = 0;
                    while seen < hashes && chars.get(j) == Some(&'#') {
                        seen += 1;
                        j += 1;
                    }
                    if seen == hashes {
                        blank_to_spaces(&mut chars, i, j);
                        i = j;
                        self.raw_string_hashes = None;
                        continue;
                    }
                }
                chars[i] = ' ';
                i += 1;
                continue;
            }
            if mask_quoted(&mut chars, &mut i, &mut in_string) {
                continue;
            }
            match chars[i] {
                '/' if chars.get(i + 1) == Some(&'/') => {
                    let line_len = chars.len();
                    blank_to_spaces(&mut chars, i, line_len);
                    break;
                }
                '/' if chars.get(i + 1) == Some(&'*') => {
                    self.block_comment_depth = 1;
                    blank_to_spaces(&mut chars, i, i + 2);
                    i += 2;
                }
                '"' => {
                    in_string = Some('"');
                    chars[i] = ' ';
                    i += 1;
                }
                'r' if chars.get(i + 1) == Some(&'"') || chars.get(i + 1) == Some(&'#') => {
                    let mut j = i + 1;
                    let mut hashes = 0;
                    while chars.get(j) == Some(&'#') {
                        hashes += 1;
                        j += 1;
                    }
                    if chars.get(j) == Some(&'"') {
                        self.raw_string_hashes = Some(hashes);
                        blank_to_spaces(&mut chars, i, j + 1);
                        i = j + 1;
                    } else {
                        // Identificador normal terminado en `r` (p. ej. `bar`).
                        i += 1;
                    }
                }
                '\'' => {
                    // `'x'`, `'\n'`, `'\''` o un lifetime `'a`.
                    let next = chars.get(i + 1).copied();
                    if let (Some(inner), Some(closing)) = (next, chars.get(i + 2).copied()) {
                        if (inner == '\\' || !inner.is_whitespace()) && closing == '\'' {
                            blank_to_spaces(&mut chars, i, i + 3);
                            i += 3;
                            continue;
                        }
                    }
                    chars[i] = ' '; // lifetime
                    i += 1;
                }
                _ => i += 1,
            }
        }
        self.pending_quote = in_string;
        chars
    }
}

// --- Limpieza de líneas: TS/JS -----------------------------------------------

#[derive(Default)]
struct TsLineState {
    block_comment: bool,
    pending_quote: Option<char>,
}

impl TsLineState {
    fn clean_line(&mut self, line: &str) -> Vec<char> {
        let mut chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        let mut quote = self.pending_quote.take();
        while i < chars.len() {
            if self.block_comment {
                if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    self.block_comment = false;
                    blank_to_spaces(&mut chars, i, i + 2);
                    i += 2;
                } else {
                    chars[i] = ' ';
                    i += 1;
                }
                continue;
            }
            if mask_quoted(&mut chars, &mut i, &mut quote) {
                continue;
            }
            match chars[i] {
                '/' if chars.get(i + 1) == Some(&'/') => {
                    let line_len = chars.len();
                    blank_to_spaces(&mut chars, i, line_len);
                    break;
                }
                '/' if chars.get(i + 1) == Some(&'*') => {
                    self.block_comment = true;
                    blank_to_spaces(&mut chars, i, i + 2);
                    i += 2;
                }
                '`' | '"' | '\'' => {
                    quote = Some(chars[i]);
                    chars[i] = ' ';
                    i += 1;
                }
                _ => i += 1,
            }
        }
        if quote == Some('`') || line.ends_with('\\') {
            self.pending_quote = quote;
        }
        chars
    }
}

// --- Limpieza de líneas: Python ----------------------------------------------

#[derive(Default)]
struct PythonLineState {
    in_triple: Option<char>,
}

impl PythonLineState {
    fn clean_line(&mut self, line: &str) -> Vec<char> {
        let mut chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        let mut quote: Option<char> = None;
        while i < chars.len() {
            if let Some(triple) = self.in_triple {
                if chars[i] == triple
                    && chars.get(i + 1) == Some(&triple)
                    && chars.get(i + 2) == Some(&triple)
                {
                    self.in_triple = None;
                    blank_to_spaces(&mut chars, i, i + 3);
                    i += 3;
                } else {
                    chars[i] = ' ';
                    i += 1;
                }
                continue;
            }
            if mask_quoted(&mut chars, &mut i, &mut quote) {
                continue;
            }
            match chars[i] {
                '#' => {
                    let line_len = chars.len();
                    blank_to_spaces(&mut chars, i, line_len);
                    break;
                }
                '"' | '\'' => {
                    let delimiter = chars[i];
                    if chars.get(i + 1) == Some(&delimiter) && chars.get(i + 2) == Some(&delimiter)
                    {
                        self.in_triple = Some(delimiter);
                        blank_to_spaces(&mut chars, i, i + 3);
                        i += 3;
                    } else {
                        quote = Some(delimiter);
                        chars[i] = ' ';
                        i += 1;
                    }
                }
                _ => i += 1,
            }
        }
        chars
    }
}

// --- Rust ---------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum RustBlock {
    Impl,
    Other,
}

fn is_tauri_command_attr(attr: &str) -> bool {
    attr.contains("tauri::command")
}

fn extract_rust(content: &str) -> Vec<Symbol> {
    let mut symbols: Vec<Symbol> = Vec::new();
    let mut state = RustLineState::default();
    let mut blocks: Vec<RustBlock> = Vec::new();
    // Contexto del bloque que abrirá la siguiente `{` (impl/trait/fn/...).
    let mut pending_block: Option<RustBlock> = None;
    // Atributos `#[...]` pendientes de aplicar al siguiente ítem.
    let mut pending_attrs: Vec<String> = Vec::new();

    for (index, raw_line) in content.lines().enumerate() {
        if symbols.len() >= MAX_SYMBOLS_PER_FILE {
            break;
        }
        let line_number = index + 1;
        let chars = state.clean_line(raw_line);
        let trimmed: String = chars.iter().collect::<String>().trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let is_attr_line = trimmed.starts_with("#[") || trimmed.starts_with("#![");
        if is_attr_line {
            pending_attrs.push(trimmed.clone());
        }
        let mut same_line_tauri_cmd = false;
        let mut i = 0;
        while i < chars.len() && symbols.len() < MAX_SYMBOLS_PER_FILE {
            match chars[i] {
                '#' if chars.get(i + 1) == Some(&'[') => {
                    let mut end = i + 2;
                    let limit = (i + 2 + 256).min(chars.len());
                    while end < limit && chars[end] != ']' {
                        end += 1;
                    }
                    let attr_slice: String = chars[i..end.min(chars.len())].iter().collect();
                    if is_tauri_command_attr(&attr_slice) {
                        same_line_tauri_cmd = true;
                    }
                    i = if end < chars.len() && chars[end] == ']' {
                        end + 1
                    } else {
                        i + 1
                    };
                }
                '{' => {
                    blocks.push(pending_block.take().unwrap_or(RustBlock::Other));
                    same_line_tauri_cmd = false;
                    i += 1;
                }
                '}' => {
                    blocks.pop();
                    same_line_tauri_cmd = false;
                    i += 1;
                }
                ';' => {
                    pending_block = None;
                    same_line_tauri_cmd = false;
                    i += 1;
                }
                _ if is_word_boundary(&chars, i) => {
                    let start = i;
                    let mut end = i;
                    while end < chars.len() && is_word_char(chars[end]) {
                        end += 1;
                    }
                    let word: String = chars[start..end].iter().collect();
                    i = end;
                    match word.as_str() {
                        "fn" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                if !name.is_empty() {
                                    let is_command = same_line_tauri_cmd
                                        || pending_attrs
                                            .iter()
                                            .any(|attr| is_tauri_command_attr(attr));
                                    let kind = if is_command {
                                        "command"
                                    } else if blocks.last() == Some(&RustBlock::Impl) {
                                        "method"
                                    } else {
                                        "function"
                                    };
                                    push_symbol(&mut symbols, line_number, name, kind, "rust");
                                }
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                            same_line_tauri_cmd = false;
                        }
                        "impl" => {
                            pending_block = Some(RustBlock::Impl);
                            pending_attrs.clear();
                        }
                        "trait" => {
                            pending_block = Some(RustBlock::Impl);
                            pending_attrs.clear();
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "trait", "rust");
                            }
                        }
                        "struct" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "struct", "rust");
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                        }
                        "enum" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "enum", "rust");
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                        }
                        "mod" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "module", "rust");
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                        }
                        "type" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                skip_whitespace(&chars, &mut i);
                                if chars.get(i) == Some(&'=') {
                                    push_symbol(&mut symbols, line_number, name, "type", "rust");
                                }
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                        }
                        "const" | "static" => {
                            // `const fn`/`static fn` los reporta el manejo de `fn`.
                            let mut probe = i;
                            skip_whitespace(&chars, &mut probe);
                            match peek_word(&chars, probe).as_deref() {
                                Some("fn") => continue,
                                Some("mut") => probe += 3,
                                _ => {}
                            }
                            skip_whitespace(&chars, &mut probe);
                            if let Some(name) = read_identifier(&chars, &mut probe) {
                                push_symbol(&mut symbols, line_number, name, "constant", "rust");
                                i = probe;
                            }
                            pending_block = Some(RustBlock::Other);
                            pending_attrs.clear();
                        }
                        _ => {}
                    }
                }
                _ => i += 1,
            }
        }
        if !is_attr_line {
            // Una línea de código consume los atributos pendientes.
            pending_attrs.clear();
        }
    }
    symbols
}

// --- TS/JS ---------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum TsBlock {
    Class,
    Other,
}

const TS_METHOD_KEYWORDS: [&str; 17] = [
    "if", "for", "while", "switch", "catch", "return", "new", "typeof", "await", "yield", "throw",
    "function", "class", "do", "else", "delete", "in",
];

fn extract_ts_js(content: &str, language: &str) -> Vec<Symbol> {
    let mut symbols: Vec<Symbol> = Vec::new();
    let mut state = TsLineState::default();
    let mut blocks: Vec<TsBlock> = Vec::new();
    let mut pending_block: Option<TsBlock> = None;

    for (index, raw_line) in content.lines().enumerate() {
        if symbols.len() >= MAX_SYMBOLS_PER_FILE {
            break;
        }
        let line_number = index + 1;
        let chars = state.clean_line(raw_line);
        let trimmed: String = chars.iter().collect::<String>().trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let mut i = 0;
        while i < chars.len() && symbols.len() < MAX_SYMBOLS_PER_FILE {
            match chars[i] {
                '{' => {
                    blocks.push(pending_block.take().unwrap_or(TsBlock::Other));
                    i += 1;
                }
                '}' => {
                    blocks.pop();
                    i += 1;
                }
                ';' => {
                    pending_block = None;
                    i += 1;
                }
                _ if is_word_boundary(&chars, i) => {
                    let start = i;
                    let mut end = i;
                    while end < chars.len() && is_word_char(chars[end]) {
                        end += 1;
                    }
                    let word: String = chars[start..end].iter().collect();
                    i = end;
                    match word.as_str() {
                        "function" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                let kind = if is_component_name(&name, language) {
                                    "component"
                                } else {
                                    "function"
                                };
                                push_symbol(&mut symbols, line_number, name, kind, language);
                            }
                            pending_block = Some(TsBlock::Other);
                        }
                        "class" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "class", language);
                            }
                            pending_block = Some(TsBlock::Class);
                        }
                        "interface" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "interface", language);
                            }
                            pending_block = Some(TsBlock::Other);
                        }
                        "enum" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                push_symbol(&mut symbols, line_number, name, "enum", language);
                            }
                            pending_block = Some(TsBlock::Other);
                        }
                        "type" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                skip_whitespace(&chars, &mut i);
                                if chars.get(i) == Some(&'=') {
                                    push_symbol(&mut symbols, line_number, name, "type", language);
                                }
                            }
                            pending_block = Some(TsBlock::Other);
                        }
                        "const" | "let" | "var" => {
                            skip_whitespace(&chars, &mut i);
                            if let Some(name) = read_identifier(&chars, &mut i) {
                                skip_whitespace(&chars, &mut i);
                                if chars.get(i) == Some(&'=') {
                                    let mut after = i + 1;
                                    skip_whitespace(&chars, &mut after);
                                    let rhs: String = chars[after..].iter().take(128).collect();
                                    let looks_functional = rhs.starts_with("function")
                                        || rhs.starts_with("useCallback(")
                                        || rhs.starts_with("React.useCallback(")
                                        || rhs
                                            .split([';', '{'])
                                            .next()
                                            .is_some_and(|expr| expr.contains("=>"));
                                    let kind = if looks_functional {
                                        if is_component_name(&name, language) {
                                            "component"
                                        } else {
                                            "function"
                                        }
                                    } else {
                                        "constant"
                                    };
                                    push_symbol(&mut symbols, line_number, name, kind, language);
                                }
                            }
                            pending_block = Some(TsBlock::Other);
                        }
                        _ => {
                            // Método de clase: identificador seguido de `(` en
                            // el primer nivel de un bloque `class`.
                            if blocks.last() == Some(&TsBlock::Class)
                                && !TS_METHOD_KEYWORDS.contains(&word.as_str())
                            {
                                let mut probe = i;
                                skip_whitespace(&chars, &mut probe);
                                if chars.get(probe) == Some(&'(') {
                                    push_symbol(
                                        &mut symbols,
                                        line_number,
                                        word,
                                        "method",
                                        language,
                                    );
                                }
                            }
                        }
                    }
                }
                _ => i += 1,
            }
        }
    }
    symbols
}

// --- Python --------------------------------------------------------------------

fn extract_python(content: &str) -> Vec<Symbol> {
    let mut symbols: Vec<Symbol> = Vec::new();
    let mut state = PythonLineState::default();
    // Pila de (indentación, es-clase) para clasificar cada `def`.
    let mut blocks: Vec<(usize, bool)> = Vec::new();
    let mut pending_decorators: Vec<String> = Vec::new();

    for (index, raw_line) in content.lines().enumerate() {
        let line_number = index + 1;
        let chars = state.clean_line(raw_line);
        let trimmed: String = chars.iter().collect::<String>().trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let indent = raw_line.chars().take_while(|c| c.is_whitespace()).count();
        if trimmed.starts_with('@') {
            pending_decorators.push(trimmed.clone());
            continue;
        }
        let mut pos = 0;
        skip_whitespace(&chars, &mut pos);
        let mut keyword = read_identifier(&chars, &mut pos);
        if keyword.as_deref() == Some("async") {
            skip_whitespace(&chars, &mut pos);
            keyword = read_identifier(&chars, &mut pos);
        }
        skip_whitespace(&chars, &mut pos);
        if keyword.as_deref() == Some("def") {
            while blocks
                .last()
                .is_some_and(|(block_indent, _)| *block_indent >= indent)
            {
                blocks.pop();
            }
            if let Some(name) = read_identifier(&chars, &mut pos) {
                let in_class = blocks.last().is_some_and(|&(_, class_block)| class_block);
                let is_command = pending_decorators
                    .iter()
                    .any(|decorator| decorator.contains("command"));
                let kind = if is_command {
                    "command"
                } else if in_class {
                    "method"
                } else {
                    "function"
                };
                push_symbol(&mut symbols, line_number, name, kind, "python");
            }
            blocks.push((indent, false));
            pending_decorators.clear();
            continue;
        }
        if keyword.as_deref() == Some("class") {
            while blocks
                .last()
                .is_some_and(|(block_indent, _)| *block_indent >= indent)
            {
                blocks.pop();
            }
            if let Some(name) = read_identifier(&chars, &mut pos) {
                push_symbol(&mut symbols, line_number, name, "class", "python");
            }
            blocks.push((indent, true));
            pending_decorators.clear();
            continue;
        }
        pending_decorators.clear();
    }
    symbols
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(symbols: &[Symbol]) -> Vec<(usize, String, String, String)> {
        symbols
            .iter()
            .map(|s| (s.line, s.name.clone(), s.kind.clone(), s.language.clone()))
            .collect()
    }

    #[test]
    fn rust_extracts_items_and_tauri_commands() {
        let content = r##"//! Module docs
use std::io;

/// Docs with the word fn struct fake() in a comment
const MAX_RETRIES: u32 = 3;
static VERSION: &str = "1.0 fn fake()";

#[tauri::command(rename_all = "snake_case")]
pub fn guardar_imagen(ruta: String) -> String {
    let helper = |x: i32| { x + 1 };
    fn interna() -> u32 { 1 }
    helper(2)
}

pub struct CacheEntry {
    pub data: Vec<u8>,
}

pub enum Estado { Activo, Inactivo }

pub trait Almacen {
    fn leer(&self, id: u32) -> Option<Vec<u8>>;
}

impl CacheEntry {
    pub fn new() -> Self { Self { data: Vec::new() } }
}

impl Almacen for CacheEntry {
    fn leer(&self, _id: u32) -> Option<Vec<u8>> { None }
}

pub type Entradas = Vec<CacheEntry>;
mod submodulo { pub fn dentro() {} }
fn main() {
    let raw = r#"{ fake }"#;
    let s = "fn fake_in_string()";
    println!("{} {}", raw, s);
}
"##;
        let symbols = extract_rust(content);
        let found = named(&symbols);
        let has = |line: usize, name: &str, kind: &str| {
            found
                .iter()
                .any(|(l, n, k, _)| *l == line && n == name && k == kind)
        };
        assert!(has(5, "MAX_RETRIES", "constant"), "{found:?}");
        assert!(has(6, "VERSION", "constant"), "{found:?}");
        assert!(has(9, "guardar_imagen", "command"), "{found:?}");
        assert!(has(11, "interna", "function"), "{found:?}");
        assert!(has(15, "CacheEntry", "struct"), "{found:?}");
        assert!(has(19, "Estado", "enum"), "{found:?}");
        assert!(has(21, "Almacen", "trait"), "{found:?}");
        assert!(has(22, "leer", "method"), "{found:?}");
        assert!(has(26, "new", "method"), "{found:?}");
        assert!(has(30, "leer", "method"), "{found:?}");
        assert!(has(33, "Entradas", "type"), "{found:?}");
        assert!(has(34, "submodulo", "module"), "{found:?}");
        assert!(has(34, "dentro", "function"), "{found:?}");
        assert!(has(35, "main", "function"), "{found:?}");
        assert!(
            !symbols.iter().any(|s| s.name.contains("fake")),
            "strings, comments and raw strings must not produce symbols: {found:?}"
        );
    }

    #[test]
    fn rust_lambda_braces_do_not_confuse_method_classification() {
        let content = "impl S {\n    fn a(&self) -> Vec<u32> { vec![1].into_iter().map(|x| { x }).collect() }\n    fn b(&self) {}\n}\n";
        let symbols = extract_rust(content);
        let found = named(&symbols);
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 2 && n == "a" && k == "method"),
            "{found:?}"
        );
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 3 && n == "b" && k == "method"),
            "{found:?}"
        );
    }

    #[test]
    fn ts_extracts_functions_classes_and_components() {
        let content = r#"// comment with function fake() {}
import path from "path";

export interface RepoConfig { name: string }
export type Resultado = number | string;
export enum Modo { Lectura, Escritura }

export function guardarImagen(nombre: string) { return nombre; }

const MAX_INTENTOS = 3;
const manejarError = () => { throw new Error("x"); };
const usarCache = function () { return 1; };

export class Almacenamiento {
    private cache: Record<string, string> = {};
    constructor() { this.cache = {}; }
    obtener(clave: string) { return this.cache[clave]; }
    static nuevo() { return new Almacenamiento(); }
    async vaciar() { this.cache = {}; }
}

export default function ResumenPanel() {
    const [abierto, setAbierto] = useState(false);
    const guardar = () => setAbierto(true);
    return null;
}
const Cabecera = () => <div />;
const URL_BASE = "https://fn fake()";
"#;
        let symbols = extract_ts_js(content, "tsx");
        let found = named(&symbols);
        let has = |line: usize, name: &str, kind: &str| {
            found
                .iter()
                .any(|(l, n, k, _)| *l == line && n == name && k == kind)
        };
        assert!(has(4, "RepoConfig", "interface"), "{found:?}");
        assert!(has(5, "Resultado", "type"), "{found:?}");
        assert!(has(6, "Modo", "enum"), "{found:?}");
        assert!(has(8, "guardarImagen", "function"), "{found:?}");
        assert!(has(10, "MAX_INTENTOS", "constant"), "{found:?}");
        assert!(has(11, "manejarError", "function"), "{found:?}");
        assert!(has(12, "usarCache", "function"), "{found:?}");
        assert!(has(14, "Almacenamiento", "class"), "{found:?}");
        assert!(has(16, "constructor", "method"), "{found:?}");
        assert!(has(17, "obtener", "method"), "{found:?}");
        assert!(has(18, "nuevo", "method"), "{found:?}");
        assert!(has(19, "vaciar", "method"), "{found:?}");
        assert!(has(22, "ResumenPanel", "component"), "{found:?}");
        assert!(has(27, "Cabecera", "component"), "{found:?}");
        assert!(has(28, "URL_BASE", "constant"), "{found:?}");
        assert!(
            !symbols.iter().any(|s| s.name.contains("fake")),
            "{found:?}"
        );
        assert!(
            !found.iter().any(|(_, n, k, _)| (n == "guardar"
                || n == "setAbierto"
                || n == "useState")
                && k == "method"),
            "los helpers del cuerpo no son métodos: {found:?}"
        );
        // En .ts el mismo nombre PascalCase es una función, no un componente.
        let plain = extract_ts_js("export function Resumen() { return 1; }\n", "typescript");
        assert_eq!(plain[0].kind, "function");
    }

    #[test]
    fn js_class_methods_and_no_component_kind() {
        let content = "function App() { return 1; }\nclass Cola {\n  push(item) { this.q.push(item); }\n  pop() { return this.q.pop(); }\n}\n";
        let symbols = extract_ts_js(content, "javascript");
        let found = named(&symbols);
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 1 && n == "App" && k == "function"),
            "{found:?}"
        );
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 2 && n == "Cola" && k == "class"),
            "{found:?}"
        );
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 3 && n == "push" && k == "method"),
            "{found:?}"
        );
        assert!(
            found
                .iter()
                .any(|(l, n, k, _)| *l == 4 && n == "pop" && k == "method"),
            "{found:?}"
        );
    }

    #[test]
    fn python_extracts_defs_classes_and_commands() {
        let content = "\"\"\"Modulo con docstring que menciona def falso(): en texto.\"\"\"
import os

MAX_INTENTOS = 3

def procesar_pedido(pedido_id):
    \"\"\"Docstring con def interno(): dentro.\"\"\"
    return pedido_id

class GestorPedidos:
    def procesar(self, pedido):
        return pedido

    @app.command()
    def limpiar(self):
        return None

@app.command()
def sincronizar():
    return True

def helper_interno():
    return 1
";
        let symbols = extract_python(content);
        let found = named(&symbols);
        let has = |line: usize, name: &str, kind: &str| {
            found
                .iter()
                .any(|(l, n, k, _)| *l == line && n == name && k == kind)
        };
        assert!(has(6, "procesar_pedido", "function"), "{found:?}");
        assert!(has(10, "GestorPedidos", "class"), "{found:?}");
        assert!(has(11, "procesar", "method"), "{found:?}");
        assert!(has(15, "limpiar", "command"), "{found:?}");
        assert!(has(19, "sincronizar", "command"), "{found:?}");
        assert!(has(22, "helper_interno", "function"), "{found:?}");
        assert!(
            !symbols.iter().any(|s| s.name.contains("falso")),
            "{found:?}"
        );
        // El docstring de la línea 6 no genera un `interno` falso.
        assert!(
            !found
                .iter()
                .any(|(l, n, _, _)| *l == 6 && n.contains("interno")),
            "{found:?}"
        );
    }

    #[test]
    fn python_nested_def_inside_method_stays_deterministic() {
        let content = "class A:\n    def f(self):\n        if x:\n            def g():\n                pass\n";
        let symbols = extract_python(content);
        // `class`, método `f` y `g`: un def anidado dentro de otro def es
        // función anidada, no método de la clase.
        assert_eq!(symbols.len(), 3);
        assert_eq!(symbols[0].name, "A");
        assert_eq!(symbols[1].kind, "method");
        assert_eq!(symbols[2].kind, "function");
    }

    #[test]
    fn unknown_extensions_have_no_symbols() {
        assert!(extract_symbols("docs/readme.md", "# fn fake()").is_empty());
        assert!(extract_symbols("src/data.json", "{\"a\":1}").is_empty());
        assert_eq!(language_for_path("src/app.rs"), Some("rust"));
        assert_eq!(language_for_path("src/App.tsx"), Some("tsx"));
        assert_eq!(language_for_path("src/tool.pyi"), Some("python"));
        assert_eq!(language_for_path("noext"), None);
        assert_eq!(language_for_path(".env"), None);
    }

    #[test]
    fn extraction_is_deterministic() {
        let content = "fn a() {}\nfn b() {}\n";
        assert_eq!(extract_rust(content), extract_rust(content));
    }

    #[test]
    fn literal_urls_and_keywords_inside_identifiers_preserve_definitions() {
        let rust = extract_symbols(
            "app.rs",
            r#"const URL: &str = "https://example.org";
static mut COUNT: usize = 0;
#[tauri::command]
fn save_png_file() {}"#,
        );
        assert!(rust
            .iter()
            .any(|s| s.name == "save_png_file" && s.kind == "command" && s.line == 4));
        assert!(rust.iter().any(|s| s.name == "COUNT"));
        let py = extract_symbols(
            "app.py",
            "async def default_config(): pass\ndef redefine(): pass",
        );
        assert_eq!(
            py.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["default_config", "redefine"]
        );
        let ts = extract_symbols(
            "canvas.tsx",
            "const exportPng = useCallback(async () => {});",
        );
        assert!(ts
            .iter()
            .any(|s| s.name == "exportPng" && s.kind == "function"));
    }

    #[test]
    fn single_line_rust_and_ts_extraction_is_linear() {
        use std::time::Instant;

        let rust_line = "fn a(){} ".repeat(12_000);
        let t0 = Instant::now();
        let rust_syms = extract_symbols("src/lib.rs", &rust_line);
        let rust_ms = t0.elapsed().as_millis();
        assert_eq!(rust_syms.len(), MAX_SYMBOLS_PER_FILE);
        assert!(rust_ms < 2_000, "extract_rust took {rust_ms}ms");

        let ts_line = "type A = number; ".repeat(12_000);
        let t1 = Instant::now();
        let ts_syms = extract_symbols("src/types.ts", &ts_line);
        let ts_ms = t1.elapsed().as_millis();
        assert_eq!(ts_syms.len(), MAX_SYMBOLS_PER_FILE);
        assert!(ts_ms < 2_000, "extract_ts_js took {ts_ms}ms");
    }
}
