/**
 * Tipos de referencia encontrados
 */
export interface Reference {
  from: string;
  to: string;
  // `reexport`: `pub use` de Rust (kind `import`); `spawn`: script de
  // pyproject → módulo Python; `ffi`: import Python → extensión PyO3.
  type: 'import' | 'require' | 'mod' | 'use' | 'call' | 'reexport' | 'spawn' | 'ffi';
  /** Línea (1-based) del enunciado verificable, cuando se conoce. */
  line?: number;
}

/**
 * Relación detectada estáticamente entre dos archivos del proyecto.
 * `import`: import/use/require/export-from (incl. `pub use`); `module`:
 * declaración `mod`; `call`: llamada cualificada (Rust) resuelta a un
 * archivo local; `spawn`: entry point de `[project.scripts]` (o legacy
 * de Poetry) resuelto a un `.py` local; `ffi`: import estático Python
 * resuelto a la extensión nativa PyO3 (`.rs` con `#[pymodule]`).
 */
export interface DetectedRelation {
  fromPath: string;
  toPath: string;
  kind: 'import' | 'module' | 'call' | 'spawn' | 'ffi';
  line?: number;
}

/**
 * Resultado del análisis del source index
 */
export interface SourceIndexResult {
  indexText: string;
  coreModules: string[];
  referencesByFile: Record<string, string[]>;
  inboundCounts: Record<string, number>;
  relations: DetectedRelation[];
}

/**
 * Tabla de offsets de `\n` de un contenido, cacheada por string. Evita el
 * re-escaneo desde la posición 0 en cada consulta (antes O(K*N) cuadrático).
 * La cache es un Map con tope: las strings no pueden ser clave de WeakMap.
 */
const LINE_INDEX_CACHE_LIMIT = 256;
const lineIndexCache = new Map<string, number[]>();

function lineOffsets(content: string): number[] {
  const cached = lineIndexCache.get(content);
  if (cached) return cached;
  const offsets: number[] = [];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) offsets.push(i);
  }
  if (lineIndexCache.size >= LINE_INDEX_CACHE_LIMIT) lineIndexCache.clear();
  lineIndexCache.set(content, offsets);
  return offsets;
}

/** Línea 1-based de un índice dentro del contenido (búsqueda binaria O(log N)). */
export function lineOf(content: string, index: number): number {
  const offsets = lineOffsets(content);
  const end = Math.min(Math.max(index, 0), content.length);
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < end) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

/** Normaliza un path del proyecto: colapsa `.` y `..` (sin salir de la raíz). */
function normalizeProjectPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.' && part !== '') parts.push(part);
  }
  return parts.join('/');
}

function joinProjectPath(...parts: string[]): string {
  return normalizeProjectPath(parts.filter(Boolean).join('/'));
}

/** Prueba un path base contra las extensiones/índices habituales en allPaths. */
function probeWithExtensions(base: string, allPaths: Set<string>): string | null {
  const extensions = [
    '', '.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs',
    '.py', '.rs', '.go', '.java', '.cs',
    '/index.ts', '/index.tsx', '/index.js', '/index.jsx',
    '/index.mts', '/index.mjs', '/index.cjs',
    '/mod.rs', '/main.rs', '/lib.rs', '/__init__.py',
  ];
  for (const ext of extensions) {
    const candidate = base + ext;
    if (allPaths.has(candidate)) return candidate;
  }
  return null;
}

/** Resuelve un specifier relativo (`./`, `../`) contra el directorio del importador. */
function resolveRelativeSpecifier(importerPath: string, spec: string, allPaths: Set<string>): string | null {
  const importerDir = dirOf(importerPath);
  const base = normalizeProjectPath(importerDir ? `${importerDir}/${spec}` : spec);
  return probeWithExtensions(base, allPaths);
}

/**
 * Directorio de un path (sin el nombre de archivo)
 */
function dirOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(0, idx) : '';
}

/**
 * Nombre de archivo de un path
 */
function baseNameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function commonPrefixLength(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * Ordena candidatos prefiriendo los que comparten prefijo de directorio
 * con el importador (misma raíz de fuentes), luego el más corto.
 */
function rankCandidates(candidates: string[], importerPath: string): string[] {
  const importerDirSegs = dirOf(importerPath).split('/').filter(Boolean);
  return [...candidates].sort((a, b) => {
    const scoreA = commonPrefixLength(importerDirSegs, dirOf(a).split('/').filter(Boolean));
    const scoreB = commonPrefixLength(importerDirSegs, dirOf(b).split('/').filter(Boolean));
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

// Cada pasada crea su propio Set. No recorrer todo el proyecto por cada import.
const byFilename = new WeakMap<Set<string>, Map<string, string[]>>();

function findBySuffix(allPaths: Set<string>, suffix: string, importerPath: string): string[] {
  let index = byFilename.get(allPaths);
  if (!index) {
    index = new Map();
    for (const path of allPaths) {
      const name = baseNameOf(path);
      const entries = index.get(name) ?? [];
      entries.push(path);
      index.set(name, entries);
    }
    byFilename.set(allPaths, index);
  }
  const matches = (index.get(baseNameOf(suffix)) ?? [])
    .filter(path => path === suffix || path.endsWith('/' + suffix));
  return rankCandidates(matches, importerPath);
}

function pickBySuffix(allPaths: Set<string>, suffix: string, importerPath: string): string | null {
  const matches = findBySuffix(allPaths, suffix, importerPath);
  return matches.length > 0 ? matches[0] : null;
}

/**
 * Índice perezoso de `allPaths` por sufijo de directorio: la clave es un
 * sufijo de segmentos (`com/example` para `com/example` y `x/com/example`)
 * y el valor los paths cuyo directorio termina en ese sufijo. Evita
 * recorridos lineales de `allPaths` por cada directiva wildcard/fallback.
 */
const byDirSuffix = new WeakMap<Set<string>, Map<string, string[]>>();

function dirSuffixIndex(allPaths: Set<string>): Map<string, string[]> {
  let index = byDirSuffix.get(allPaths);
  if (!index) {
    index = new Map();
    for (const p of allPaths) {
      const segs = dirOf(p).split('/').filter(Boolean);
      if (segs.length === 0) {
        const arr = index.get('') ?? [];
        arr.push(p);
        index.set('', arr);
        continue;
      }
      for (let i = 0; i < segs.length; i++) {
        const key = segs.slice(i).join('/');
        const arr = index.get(key) ?? [];
        arr.push(p);
        index.set(key, arr);
      }
    }
    for (const arr of index.values()) arr.sort();
    byDirSuffix.set(allPaths, index);
  }
  return index;
}

/**
 * Paths con extensión `ext` cuyo directorio es `dirSuffix` o termina en
 * `/${dirSuffix}` (equivalente al filtro por sufijo sobre `allPaths`).
 */
function findByDirSuffix(allPaths: Set<string>, dirSuffix: string, ext: string): string[] {
  return (dirSuffixIndex(allPaths).get(dirSuffix) ?? []).filter((p) => p.endsWith(ext));
}

/** Tope de destinos emitidos por directiva wildcard/fallback (anti-explosión). */
const MAX_WILDCARD_TARGETS = 64;

/**
 * Elige el mejor directorio cuando varios terminan con el mismo sufijo
 */
function pickBestDir(dirs: string[], importerPath: string): string {
  const importerDirSegs = dirOf(importerPath).split('/').filter(Boolean);
  return [...dirs].sort((a, b) => {
    const scoreA = commonPrefixLength(importerDirSegs, a.split('/').filter(Boolean));
    const scoreB = commonPrefixLength(importerDirSegs, b.split('/').filter(Boolean));
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  })[0];
}

/**
 * Patrón de alias local resoluble (tsconfig `paths` o `imports` de
 * package.json): prefijo/sufijo alrededor de un único `*` y destinos
 * del proyecto con el mismo comodín.
 */
interface TsAliasPattern {
  directory: string;
  exact: boolean;
  prefix: string;
  suffix: string;
  targets: string[];
}

function parseJsonc(text: string): unknown | null {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) out += text[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i++;
      }
      i++;
      out += ' ';
    } else {
      out += ch;
    }
  }
  try {
    return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Alias locales declarados en los tsconfig/package.json presentes en
 * `files`. Sin configuración leída no se inventa ningún alias más allá
 * de `@/` y `~/` (raíz y `src/`, solo si el archivo destino existe).
 */
function buildTsAliasPatterns(files: Record<string, string>): TsAliasPattern[] {
  const patterns: TsAliasPattern[] = [];
  const addPattern = (directory: string, key: string, targets: string[]): void => {
    const star = key.indexOf('*');
    patterns.push({
      directory, exact: star < 0,
      prefix: star >= 0 ? key.slice(0, star) : key,
      suffix: star >= 0 ? key.slice(star + 1) : '',
      targets,
    });
  };

  for (const [path, content] of Object.entries(files)) {
    const base = baseNameOf(path);
    if (/^tsconfig.*\.json$/.test(base)) {
      const data = asRecord(parseJsonc(content));
      const compilerOptions = asRecord(data?.compilerOptions);
      const paths = asRecord(compilerOptions?.paths);
      if (!paths) continue;
      const baseUrl = typeof compilerOptions?.baseUrl === 'string' ? compilerOptions.baseUrl : '';
      const basePrefix = joinProjectPath(dirOf(path), baseUrl);
      for (const [key, value] of Object.entries(paths)) {
        if (!Array.isArray(value)) continue;
        const targets = value
          .filter((v): v is string => typeof v === 'string')
          .map((v) => joinProjectPath(basePrefix, v));
        if (targets.length > 0) addPattern(dirOf(path), key, targets);
      }
    } else if (base === 'package.json') {
      const data = asRecord(parseJsonc(content));
      const imports = asRecord(data?.imports);
      if (!imports) continue;
      for (const [key, value] of Object.entries(imports)) {
        if (!key.startsWith('#')) continue;
        const raw = typeof value === 'string'
          ? value
          : typeof asRecord(value)?.default === 'string'
            ? (asRecord(value)?.default as string)
            : null;
        if (raw?.startsWith('./')) addPattern(dirOf(path), key, [joinProjectPath(dirOf(path), raw)]);
      }
    }
  }

  patterns.sort((a, b) => b.directory.length - a.directory.length || b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length);
  return patterns;
}

/**
 * Resuelve un specifier TS/JS solo cuando el destino existe en allPaths:
 * relativo, alias declarado (tsconfig/package.json) o `@/`/`~` a raíz/`src/`.
 * Los paquetes bare externos (react, lodash…) devuelven null.
 */
function resolveTsSpecifier(
  spec: string,
  filePath: string,
  allPaths: Set<string>,
  aliasPatterns: TsAliasPattern[]
): string | null {
  if (spec.startsWith('.')) {
    return resolveRelativeSpecifier(filePath, spec, allPaths);
  }

  for (const pattern of aliasPatterns) {
    if (pattern.directory && !filePath.startsWith(pattern.directory + '/')) continue;
    if (pattern.exact && spec !== pattern.prefix) continue;
    if (!spec.startsWith(pattern.prefix) || !spec.endsWith(pattern.suffix)) continue;
    if (spec.length < pattern.prefix.length + pattern.suffix.length) continue;
    const capture = spec.slice(
      pattern.prefix.length,
      pattern.suffix ? spec.length - pattern.suffix.length : undefined
    );
    for (const target of pattern.targets) {
      const candidate = target.includes('*') ? target.replace('*', capture) : target;
      const resolved = probeWithExtensions(candidate, allPaths);
      if (resolved) return resolved;
    }
  }

  if (spec.startsWith('@/') || spec.startsWith('~/')) {
    const rest = spec.slice(2);
    for (const base of [rest, `src/${rest}`]) {
      const resolved = probeWithExtensions(base, allPaths);
      if (resolved) return resolved;
    }
  }

  return null;
}

/**
 * Extrae imports de TypeScript/JavaScript: estáticos, dinámicos con
 * literal completo (sin interpolación), require y re-exports.
 */
function extractTsJsImports(
  content: string,
  filePath: string,
  allPaths: Set<string>,
  aliasPatterns: TsAliasPattern[]
): Reference[] {
  const refs: Reference[] = [];
  // No confundir ejemplos dentro de cadenas o comentarios con código ejecutable.
  const ignored = new Uint8Array(content.length);
  const literals = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
  for (const token of content.matchAll(literals)) {
    ignored.fill(1, token.index, token.index! + token[0].length);
  }
  const push = (spec: string, index: number, type: Reference['type']): void => {
    if (ignored[index]) return;
    const resolved = resolveTsSpecifier(spec, filePath, allPaths, aliasPatterns);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type, line: lineOf(content, index) });
    }
  };

  let match: RegExpExecArray | null;

  // import ... from '...' / import '...' (multilínea, comentarios entre llaves)
  const importFromRegex = /import\s+(?:(?:[\w*\s,{}/*]+)\s+from\s+)?['"]([^'"]+)['"]/g;
  while ((match = importFromRegex.exec(content)) !== null) {
    push(match[1], match.index, 'import');
  }

  // import('...') / import(`...`) dinámico: solo literales completos;
  // un template con ${...} o una expresión no son verificables.
  const dynamicImportRegex = /\bimport\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)?(['"`])((?:\\.|(?!\1)[^\\])*?)\1\s*\)/g;
  while ((match = dynamicImportRegex.exec(content)) !== null) {
    if (match[2].includes('${')) continue;
    push(match[2], match.index, 'import');
  }

  // require('...') / require(`...`) con literal completo
  const requireRegex = /\brequire\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*?)\1\s*\)/g;
  while ((match = requireRegex.exec(content)) !== null) {
    if (match[2].includes('${')) continue;
    push(match[2], match.index, 'require');
  }

  // export ... from '...' (re-export), incl. `export * as ns from`
  const exportFromRegex = /export\s+(?:\*\s+(?:as\s+[\w$]+\s+)?from\s+|[\w\s,{}/*$]+\s+from\s+)['"]([^'"]+)['"]/g;
  while ((match = exportFromRegex.exec(content)) !== null) {
    push(match[1], match.index, 'import');
  }

  return refs;
}

/**
 * Una instrucción lógica de Python: varias líneas físicas unidas por
 * continuación con `\` o por paréntesis/corchetes/llaves abiertos.
 */
interface PythonLogicalLine {
  text: string;
  startLine: number;
  endLine: number;
}

/** Quita el comentario `# ...` respetando literales de una línea. */
function stripPythonComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      // Solo abrir comilla si no es cierre de un literal ya abierto arriba.
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Variación de profundidad de (){}[] fuera de literales de una línea. */
function pythonBracketDelta(text: string): number {
  let delta = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') delta++;
    else if (ch === ')' || ch === ']' || ch === '}') delta--;
  }
  return delta;
}

export function pythonLogicalLines(content: string): PythonLogicalLine[] {
  const physical = content.replace(/("""|''')[\s\S]*?\1/g, block => block.replace(/[^\n]/g, ' ')).split('\n');
  const lines: PythonLogicalLine[] = [];
  let i = 0;
  while (i < physical.length) {
    const startLine = i + 1;
    let text = stripPythonComment(physical[i]);
    let depth = pythonBracketDelta(text);
    while (i + 1 < physical.length) {
      const trimmedRight = text.replace(/[ \t]+$/, '');
      const continuesWithBackslash = trimmedRight.endsWith('\\') && !trimmedRight.endsWith('\\\\');
      if (!continuesWithBackslash && depth <= 0) break;
      if (continuesWithBackslash) text = trimmedRight.slice(0, -1);
      i++;
      const next = stripPythonComment(physical[i]);
      depth += pythonBracketDelta(next);
      text += ` ${next.trim()}`;
    }
    lines.push({ text: text.trim(), startLine, endLine: i + 1 });
    i++;
  }
  return lines;
}

/** Línea física dentro de un span donde aparece la palabra, si se encuentra. */
function pythonSpanLine(physical: string[], logical: PythonLogicalLine, word: string): number {
  const needle = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  for (let ln = logical.startLine; ln <= logical.endLine; ln++) {
    if (needle.test(physical[ln - 1] || '')) return ln;
  }
  return logical.startLine;
}

/**
 * Extrae imports de Python sobre instrucciones lógicas (multilínea con
 * `\` o paréntesis). Solo se emite una relación si el archivo destino
 * existe en allPaths: módulo (`a/b.py`), paquete (`a/__init__.py`) o
 * submódulo nombrado en un `from paquete import submódulo`.
 */
function extractPythonImports(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];
  const physical = content.split('\n');
  const importerDir = dirOf(filePath);
  const importerDirSegs = importerDir ? importerDir.split('/').filter(Boolean) : [];

  const push = (to: string | null, line: number): void => {
    if (to && to !== filePath) {
      refs.push({ from: filePath, to, type: 'import', line });
    }
  };
  // Resuelve un path base de módulo: primero `<base>.py`, luego paquete.
  const resolveModuleBase = (base: string, allowPlainModule: boolean): string | null => {
    if (!base) return null;
    if (allowPlainModule && allPaths.has(`${base}.py`)) return `${base}.py`;
    if (allPaths.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
    return null;
  };
  // Bases candidatas de un import absoluto: raíz, `src/` y directorio del
  // importador (en ese orden), solo con existencia verificable.
  const absoluteBases = (dotted: string): string[] => {
    const rel = dotted.replace(/\./g, '/');
    return [...new Set([rel, `src/${rel}`, importerDir ? `${importerDir}/${rel}` : ''].filter(Boolean))];
  };
  const resolveAbsolute = (dotted: string): string | null => {
    for (const base of absoluteBases(dotted)) {
      const resolved = resolveModuleBase(base, true);
      if (resolved) return resolved;
    }
    return null;
  };

  for (const logical of pythonLogicalLines(content)) {
    const text = logical.text;
    if (!text) continue;

    const fromMatch = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(text);
    if (fromMatch) {
      const moduleToken = fromMatch[1];
      let namesPart = fromMatch[2].trim();
      // Continuación parenthesizada: `from x import (\n a,\n b\n)`
      if (namesPart.startsWith('(')) namesPart = namesPart.slice(1);
      if (namesPart.endsWith(')')) namesPart = namesPart.slice(0, -1);
      const names = namesPart
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);

      const leadingDots = /^(\.+)/.exec(moduleToken)?.[1].length ?? 0;
      const rest = leadingDots > 0 ? moduleToken.slice(leadingDots) : moduleToken;

      let moduleTarget: string | null = null;
      const submoduleBases: string[] = [];
      if (leadingDots > 0) {
        // Nivel 1 = directorio del importador; cada `.` extra sube uno.
        const up = leadingDots - 1;
        if (up > importerDirSegs.length) continue;
        const baseSegs = [...importerDirSegs.slice(0, importerDirSegs.length - up)];
        if (rest) baseSegs.push(...rest.split('.').filter(Boolean));
        const base = baseSegs.join('/');
        moduleTarget = resolveModuleBase(base, rest !== '');
        submoduleBases.push(base);
      } else {
        moduleTarget = resolveAbsolute(rest);
        for (const base of absoluteBases(rest)) submoduleBases.push(base);
      }
      push(moduleTarget, logical.startLine);

      for (const name of names) {
        if (name === '*') continue;
        for (const base of submoduleBases) {
          const subBase = base ? `${base}/${name}` : name;
          const resolved = resolveModuleBase(subBase, true);
          if (resolved && resolved !== moduleTarget) {
            push(resolved, pythonSpanLine(physical, logical, name));
            break;
          }
        }
      }
      continue;
    }

    const importMatch = /^import\s+(.+)$/.exec(text);
    if (importMatch) {
      const items = importMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of items) {
        const dotted = item.split(/\s+as\s+/)[0].trim().split(/\s+/)[0];
        if (!/^[\w.]+$/.test(dotted)) continue;
        const line = items.length > 1
          ? pythonSpanLine(physical, logical, dotted.split('.').pop() || dotted)
          : logical.startLine;
        push(resolveAbsolute(dotted), line);
      }
    }
  }

  return refs;
}

/**
 * Directorio del módulo definido por un archivo .rs (reglas Rust 2018):
 * mod.rs/lib.rs/main.rs definen el módulo de su directorio; cualquier otro
 * archivo `foo.rs` define el módulo `foo` y sus submódulos viven en `foo/`.
 */
function rustModuleDir(filePath: string): string {
  const dir = dirOf(filePath);
  const base = baseNameOf(filePath);
  if (base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') {
    return dir;
  }
  const stem = base.endsWith('.rs') ? base.slice(0, -3) : base;
  return dir ? `${dir}/${stem}` : stem;
}

/**
 * Directorios raíz probables de la crate (`crate::`) para un archivo dado
 */
function rustCrateBases(filePath: string): string[] {
  const parts = filePath.split('/');
  const bases: string[] = [];
  const srcIdx = parts.indexOf('src');
  if (srcIdx >= 0) {
    bases.push(parts.slice(0, srcIdx + 1).join('/'));
  }
  bases.push('src', '');
  return [...new Set(bases)];
}

/**
 * Resuelve segmentos de un path Rust (`a::b::Item`) a un archivo .rs,
 * retrocediendo desde la ruta completa: el último segmento puede ser un
 * ítem definido en el módulo anterior, no un módulo.
 */
function findRustFile(
  baseDirs: string[],
  segments: string[],
  allPaths: Set<string>,
  importerPath: string
): string | null {
  for (let len = segments.length; len >= 1; len--) {
    const prefix = segments.slice(0, len).join('/');
    for (const base of baseDirs) {
      const stem = base ? `${base}/${prefix}` : prefix;
      if (allPaths.has(`${stem}.rs`)) return `${stem}.rs`;
      if (allPaths.has(`${stem}/mod.rs`)) return `${stem}/mod.rs`;
    }
  }
  // Fallback por sufijo: crates anidados u otros layouts de directorio
  for (let len = segments.length; len >= 1; len--) {
    const prefix = segments.slice(0, len).join('/');
    const byFile = pickBySuffix(allPaths, `${prefix}.rs`, importerPath);
    if (byFile) return byFile;
    const byMod = pickBySuffix(allPaths, `${prefix}/mod.rs`, importerPath);
    if (byMod) return byMod;
  }
  return null;
}

/** Como findRustFile pero solo bajo los directorios base dados (sin sufijo global). */
function findRustFileStrict(
  baseDirs: string[],
  segments: string[],
  allPaths: Set<string>
): { path: string; matchedLen: number } | null {
  for (let len = segments.length; len >= 1; len--) {
    const prefix = segments.slice(0, len).join('/');
    for (const base of baseDirs) {
      const stem = base ? `${base}/${prefix}` : prefix;
      if (allPaths.has(`${stem}.rs`)) return { path: `${stem}.rs`, matchedLen: len };
      if (allPaths.has(`${stem}/mod.rs`)) return { path: `${stem}/mod.rs`, matchedLen: len };
    }
  }
  return null;
}

/**
 * Enmascara comentarios y literales (cadenas, raw strings y caracteres)
 * con espacios, conservando índices y líneas: lo que aparezca dentro de
 * un comentario o una cadena nunca genera una relación.
 */
export function maskRustSource(content: string): string {
  const out = content.split('');
  const blank = (idx: number): void => {
    if (out[idx] !== '\n') out[idx] = ' ';
  };
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1] ?? '';

    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') blank(i++);
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 0;
      while (i < content.length) {
        if (content[i] === '/' && content[i + 1] === '*') {
          blank(i); blank(i + 1); i += 2; depth++;
        } else if (content[i] === '*' && content[i + 1] === '/') {
          blank(i); blank(i + 1); i += 2; depth--;
          if (depth === 0) break;
        } else {
          blank(i++);
        }
      }
      continue;
    }

    // Raw strings: r"..." r#"..."# br#"..."#
    const rawPrefix = (i === 0 || !/[\w]/.test(content[i - 1]))
      ? /^(?:br|r)(#*)"/.exec(content.slice(i, i + 32))
      : null;
    if (rawPrefix) {
      const terminator = `"${'#'.repeat(rawPrefix[1].length)}`;
      for (let k = 0; k < rawPrefix[0].length; k++) blank(i + k);
      i += rawPrefix[0].length;
      while (i < content.length) {
        if (content.startsWith(terminator, i)) {
          for (let k = 0; k < terminator.length; k++) blank(i + k);
          i += terminator.length;
          break;
        }
        blank(i++);
      }
      continue;
    }

    // Cadenas normales y byte strings b"..."
    if (ch === '"' || (ch === 'b' && next === '"')) {
      if (ch === 'b') blank(i++);
      blank(i++);
      while (i < content.length) {
        const c = content[i];
        if (c === '\\') {
          blank(i);
          if (i + 1 < content.length) blank(i + 1);
          i += 2;
          continue;
        }
        blank(i++);
        if (c === '"' || c === '\n') break;
      }
      continue;
    }

    // Literales de carácter; los lifetimes ('a, 'static) no coinciden.
    if (ch === "'") {
      const charLiteral = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/.exec(content.slice(i, i + 16));
      if (charLiteral) {
        for (let k = 0; k < charLiteral[0].length; k++) blank(i + k);
        i += charLiteral[0].length;
        continue;
      }
    }

    i++;
  }
  return out.join('');
}

/**
 * Nombres de crate locales declarados en los Cargo.toml leídos
 * (`[package]`/`[lib]`/`[[bin]]`, con `-` → `_` como en Rust) y nombres
 * de dependencias externas, para no tratar crates externos como locales.
 */
interface RustIndex {
  crateNameToSrcDirs: Map<string, string[]>;
  externalNames: Set<string>;
}

function rustCrateIdent(name: string): string {
  return name.replace(/-/g, '_');
}

function buildRustIndex(files: Record<string, string>): RustIndex {
  const crateNameToSrcDirs = new Map<string, string[]>();
  const externalNames = new Set<string>();

  for (const [path, content] of Object.entries(files)) {
    if (baseNameOf(path) !== 'Cargo.toml') continue;
    const dir = dirOf(path);
    const srcDir = dir ? `${dir}/src` : 'src';
    let section = '';
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      const header = /^\[\[?([^\]]+?)\]?\]/.exec(line);
      if (header) {
        section = header[1].trim();
        continue;
      }
      const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(line);
      if (nameMatch && (section === 'package' || section === 'lib' || section === 'bin')) {
        const ident = rustCrateIdent(nameMatch[1]);
        const dirs = crateNameToSrcDirs.get(ident) || [];
        if (!dirs.includes(srcDir)) dirs.push(srcDir);
        crateNameToSrcDirs.set(ident, dirs);
        continue;
      }
      const depMatch = /^([A-Za-z0-9_-]+)\s*(?:=|\{)/.exec(line);
      if (depMatch && /^(dev-|build-)?dependencies(\.|$)/.test(section)) {
        externalNames.add(rustCrateIdent(depMatch[1]));
      }
    }
  }

  return { crateNameToSrcDirs, externalNames };
}

/**
 * ¿El contenido define un ítem con alguno de estos nombres?
 * Cacheado por (contenido, nombre): `resolveCall` lo invoca por cada
 * llamada cualificada que resuelve al mismo archivo destino.
 */
const rustItemCache = new Map<string, Map<string, boolean>>();

function rustItemDefined(fileContent: string, names: string[]): boolean {
  let perContent = rustItemCache.get(fileContent);
  if (!perContent) {
    if (rustItemCache.size >= 128) rustItemCache.clear();
    perContent = new Map();
    rustItemCache.set(fileContent, perContent);
  }
  return names.some((name) => {
    const cached = perContent.get(name);
    if (cached !== undefined) return cached;
    const item = new RegExp(
      `(?:\\b(?:fn|struct|enum|trait|const|static|type|mod|union)\\s+${name}\\b` +
      `|\\bimpl(?:\\s*<[^>]*>)?\\s+${name}\\b|\\b${name}\\s*::\\s*new\\s*\\()`
    );
    const result = item.test(fileContent);
    perContent.set(name, result);
    return result;
  });
}

/**
 * Extrae módulos, `use` y llamadas cualificadas de Rust
 */
function extractRustModules(
  content: string,
  filePath: string,
  allPaths: Set<string>,
  rustIndex: RustIndex,
  files: Record<string, string>
): Reference[] {
  const refs: Reference[] = [];
  const seenPlain = new Set<string>();
  const seenReexport = new Set<string>();
  const reexportTargets = new Set<string>();
  const push = (to: string | null, type: Reference['type'], index?: number): void => {
    if (!to || to === filePath) return;
    const line = index !== undefined ? lineOf(content, index) : undefined;
    if (type === 'reexport') {
      // Un `pub use` aporta su propia relación aunque `mod` o un `use`
      // previo ya apuntaran al mismo archivo; deduplica por destino+línea.
      const key = `${to}\0${line ?? ''}`;
      if (seenReexport.has(key)) return;
      seenReexport.add(key);
      reexportTargets.add(to);
    } else {
      // mod/use: deduplica por destino; si un reexport anterior ya cubre
      // el destino, no se emite otro `use` duplicado (comportamiento previo).
      if (seenPlain.has(to) || reexportTargets.has(to)) return;
      seenPlain.add(to);
    }
    const ref: Reference = { from: filePath, to, type };
    if (line !== undefined) ref.line = line;
    refs.push(ref);
  };

  const moduleDir = rustModuleDir(filePath);
  const fileDir = dirOf(filePath);
  // Comentarios y literales enmascarados: nunca generan relaciones.
  // #[path = "..."] se sigue leyendo del contenido original.
  const masked = maskRustSource(content);
  const useSpans: Array<[number, number]> = [];
  let match: RegExpExecArray | null;

  // Módulos hijo declarados en este archivo (`mod foo;`): un `use foo::…`
  // bare puede nombrarlos (uniform paths) y parte de su `moduleDir`.
  const childModules = new Set<string>();

  // #[path = "..."] mod foo;
  const pathAttrRegex = /\[\s*path\s*=\s*"([^"]+)"\s*\]\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/g;
  while ((match = pathAttrRegex.exec(content)) !== null) {
    childModules.add(match[2]);
    const rel = match[1].replace(/^\.\//, '');
    const joined = moduleDir ? `${moduleDir}/${rel}` : rel;
    const norm: string[] = [];
    for (const part of joined.split('/')) {
      if (part === '..') norm.pop();
      else if (part !== '.' && part !== '') norm.push(part);
    }
    const candidate = norm.join('/');
    if (allPaths.has(candidate)) push(candidate, 'mod', match.index);
  }

  // mod foo; — solo declaraciones terminadas en `;`, no módulos inline `mod foo { ... }`
  const modRegex = /\bmod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/g;
  while ((match = modRegex.exec(masked)) !== null) {
    childModules.add(match[1]);
    const bases = [...new Set([moduleDir, fileDir, ''])];
    push(findRustFile(bases, [match[1]], allPaths, filePath), 'mod', match.index);
  }

  // use ...; — crate::, self::, super:: (repetido), grupos `{...}` y rutas bare locales.
  // `pub use …;` / `pub(crate) use …;` (reexport): mismo destino con su línea propia.
  const useRegex = /(?:\bpub(?:\s*\([^)]*\))?\s+)?\buse\s+([^;]+);/g;
  while ((match = useRegex.exec(masked)) !== null) {
    useSpans.push([match.index, match.index + match[0].length]);
    const isReexport = match[0].startsWith('pub');
    const rawPath = match[1].trim();

    let basePart = rawPath;
    let groupItems: string[] | null = null;
    const braceIdx = rawPath.indexOf('{');
    if (braceIdx >= 0) {
      basePart = rawPath.slice(0, braceIdx).trim().replace(/::$/, '');
      const closeIdx = rawPath.lastIndexOf('}');
      const inner = closeIdx > braceIdx ? rawPath.slice(braceIdx + 1, closeIdx) : '';
      groupItems = inner.split(',').map((s) => s.trim()).filter(Boolean);
    }

    const baseSegs = basePart.split('::').map((s) => s.trim()).filter(Boolean);
    let kind: 'crate' | 'self' | 'super' | 'bare' = 'bare';
    let superCount = 0;
    let restSegs = baseSegs;
    if (baseSegs[0] === 'crate') {
      kind = 'crate';
      restSegs = baseSegs.slice(1);
    } else if (baseSegs[0] === 'self') {
      kind = 'self';
      restSegs = baseSegs.slice(1);
    } else {
      while (restSegs[0] === 'super') {
        kind = 'super';
        superCount++;
        restSegs = restSegs.slice(1);
      }
    }

    // Stdlib de Rust: nunca es local
    if (kind === 'bare' && (restSegs[0] === 'std' || restSegs[0] === 'core' || restSegs[0] === 'alloc')) {
      continue;
    }

    let bases: string[];
    if (kind === 'self') {
      bases = [moduleDir];
    } else if (kind === 'super') {
      let md = moduleDir;
      for (let i = 0; i < superCount; i++) md = dirOf(md);
      bases = [md];
    } else {
      // crate:: y rutas bare (2018) parten de la raíz de la crate; una ruta
      // bare cuyo primer segmento es un `mod` declarado en este archivo
      // parte primero del `moduleDir` (uniform paths: submódulo propio).
      bases = rustCrateBases(filePath);
      if (kind === 'bare' && restSegs[0] && childModules.has(restSegs[0])) {
        bases = [...new Set([moduleDir, ...bases])];
      }
    }

    const segmentLists: string[][] = [];
    if (!groupItems) {
      segmentLists.push(restSegs);
    } else {
      for (const item of groupItems) {
        const clean = item.split(/\s+as\s+/)[0].trim();
        if (clean === 'self') {
          segmentLists.push(restSegs);
        } else {
          const itemSegs = clean.split('::').map((s) => s.trim()).filter(Boolean);
          const itemRest = itemSegs[0] === 'self' ? itemSegs.slice(1) : itemSegs;
          segmentLists.push([...restSegs, ...itemRest]);
        }
      }
    }

    for (const segs of segmentLists) {
      const cleanSegs = segs.filter((s) => s !== '*');
      if (cleanSegs.length === 0) continue;
      push(findRustFile(bases, cleanSegs, allPaths, filePath), isReexport ? 'reexport' : 'use', match.index);
    }
  }

  // Llamadas cualificadas `ruta::a::funcion(...)`: solo si la ruta se
  // resuelve a un .rs local. `crate::`/`self::`/`super::` parten del
  // propio crate; un primer segmento bare solo cuenta si es el nombre
  // del paquete local (Cargo.toml, o carpeta sobre `src/`) o si el resto
  // resuelve bajo el `src/` del importador y el ítem destino está
  // definido en el archivo resuelto leído. Stdlib y dependencias
  // externas declaradas nunca cuentan como locales.
  const ownParts = filePath.split('/');
  const ownSrcIdx = ownParts.indexOf('src');
  const ownSrcDir = ownSrcIdx >= 0 ? ownParts.slice(0, ownSrcIdx + 1).join('/') : null;
  const ownCrateName = ownSrcIdx > 0 ? rustCrateIdent(ownParts[ownSrcIdx - 1]) : null;
  const upModuleDir = (count: number): string => {
    let dir = moduleDir;
    for (let k = 0; k < count; k++) dir = dirOf(dir);
    return dir;
  };
  const resolveCall = (segs: string[]): string | null => {
    // El último identificador es la función. Puede existir un submódulo
    // homónimo (run_server::run y run_server/run.rs).
    const first = segs[0];
    const modules = segs.slice(1, -1);
    if (!modules.length) return null;
    if (first === 'crate') {
      return findRustFileStrict(ownSrcDir ? [ownSrcDir] : rustCrateBases(filePath), modules, allPaths)?.path ?? null;
    }
    if (first === 'self') {
      return findRustFileStrict([moduleDir], modules, allPaths)?.path ?? null;
    }
    if (first === 'super') {
      let count = 0;
      while (segs[count] === 'super') count++;
      const rest = segs.slice(count, -1);
      return rest.length > 0 ? findRustFileStrict([upModuleDir(count)], rest, allPaths)?.path ?? null : null;
    }
    if (first === 'std' || first === 'core' || first === 'alloc') return null;

    const knownSrcDirs = rustIndex.crateNameToSrcDirs.get(first)
      ?? (ownCrateName === first && ownSrcDir ? [ownSrcDir] : undefined);
    if (knownSrcDirs) {
      return findRustFileStrict(knownSrcDirs, modules, allPaths)?.path ?? null;
    }
    if (rustIndex.externalNames.has(first)) return null;

    // Sin nombre de paquete verificable: el resto debe resolver bajo el
    // `src/` del propio importador, con el ítem final definido allí.
    const rest = segs.slice(1);
    if (rest.length < 2) return null;
    const strict = findRustFileStrict(ownSrcDir ? [ownSrcDir] : rustCrateBases(filePath), modules, allPaths);
    if (!strict) return null;
    const dropped = rest.slice(strict.matchedLen);
    const targetContent = files[strict.path];
    if (targetContent !== undefined) {
      return dropped.length === 0 || rustItemDefined(targetContent, dropped) ? strict.path : null;
    }
    return null;
  };

  const callRegex = /[A-Za-z_][A-Za-z0-9_]*(?:\s*::\s*(?:[A-Za-z_][A-Za-z0-9_]*|<[^<>;{}]*>))*\s*\(/g;
  while ((match = callRegex.exec(masked)) !== null) {
    const callMatch: RegExpExecArray = match;
    if (callMatch.index > 0 && /[\w:]/.test(masked[callMatch.index - 1])) continue;
    if (useSpans.some(([start, end]) => callMatch.index >= start && callMatch.index < end)) continue;
    const pathText = callMatch[0].replace(/\(\s*$/, '').trim();
    const segs = pathText
      .split('::')
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
    if (segs.length < 2) continue;
    const to = resolveCall(segs);
    if (to && to !== filePath) {
      refs.push({ from: filePath, to, type: 'call', line: lineOf(content, callMatch.index) });
    }
  }

  return refs;
}

/**
 * Índice de Go: módulo declarado en go.mod (si el contenido fue leído)
 * y archivos .go agrupados por directorio (los imports de Go son paquetes)
 */
interface GoIndex {
  moduleName: string | null;
  moduleDir: string;
  filesByDir: Map<string, string[]>;
  /** Sufijo de segmentos de directorio → dirs de `filesByDir` que terminan en él. */
  dirsBySuffix: Map<string, string[]>;
}

function buildGoIndex(files: Record<string, string>, allPaths: Set<string>): GoIndex {
  let moduleName: string | null = null;
  let moduleDir = '';
  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith('go.mod')) continue;
    const m = /^module\s+(\S+)/m.exec(content);
    if (m) {
      moduleName = m[1];
      moduleDir = dirOf(path);
      break;
    }
  }

  const filesByDir = new Map<string, string[]>();
  for (const p of allPaths) {
    if (!p.endsWith('.go')) continue;
    const d = dirOf(p);
    const arr = filesByDir.get(d) || [];
    arr.push(p);
    filesByDir.set(d, arr);
  }
  for (const arr of filesByDir.values()) arr.sort();

  // Sufijos de directorio precalculados (acotados a los últimos 8 segmentos
  // más la ruta completa) para evitar crecimiento O(D²) en árboles profundos.
  const MAX_GO_SUFFIX_DEPTH = 8;
  const dirsBySuffix = new Map<string, string[]>();
  const addSuffix = (key: string, dir: string) => {
    const arr = dirsBySuffix.get(key);
    if (arr) {
      if (arr[arr.length - 1] !== dir) arr.push(dir);
    } else {
      dirsBySuffix.set(key, [dir]);
    }
  };
  for (const d of filesByDir.keys()) {
    const segs = d.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    if (segs.length > MAX_GO_SUFFIX_DEPTH) {
      addSuffix(d, d);
    }
    const start = Math.max(0, segs.length - MAX_GO_SUFFIX_DEPTH);
    let suffix = '';
    for (let i = segs.length - 1; i >= start; i--) {
      suffix = suffix ? `${segs[i]}/${suffix}` : segs[i];
      addSuffix(suffix, d);
    }
  }

  return { moduleName, moduleDir, filesByDir, dirsBySuffix };
}

/**
 * Resuelve un import path de Go al directorio local del paquete, o null
 * si es externo (stdlib o módulo de terceros sin código en el proyecto).
 */
function resolveGoPackageDir(imp: string, filePath: string, index: GoIndex): string | null {
  const importerDir = dirOf(filePath);

  // Import relativo legacy: ./foo o ../foo
  if (imp.startsWith('./') || imp.startsWith('../')) {
    const parts = `${importerDir}/${imp}`.split('/');
    const norm: string[] = [];
    for (const part of parts) {
      if (part === '..') norm.pop();
      else if (part !== '.' && part !== '') norm.push(part);
    }
    const dir = norm.join('/');
    return index.filesByDir.has(dir) ? dir : null;
  }

  // Con go.mod conocido, solo resuelve imports del propio módulo
  if (index.moduleName) {
    if (imp !== index.moduleName && !imp.startsWith(index.moduleName + '/')) {
      return null;
    }
    const rest = imp.slice(index.moduleName.length).replace(/^\//, '');
    const dir = index.moduleDir ? (rest ? `${index.moduleDir}/${rest}` : index.moduleDir) : rest;
    return index.filesByDir.has(dir) ? dir : null;
  }

  // Sin go.mod: buscar por sufijo de directorio, del más largo al más corto
  const segments = imp.split('/').filter(Boolean);
  const hasDotFirst = segments.length > 0 && segments[0].includes('.');
  if (segments.length > 8) {
    const exact = index.dirsBySuffix.get(segments.join('/')) ?? [];
    if (exact.length > 0) return pickBestDir(exact, filePath);
  }
  const maxLen = Math.min(segments.length, 8);
  for (let len = maxLen; len >= 1; len--) {
    const suffix = segments.slice(segments.length - len).join('/');
    const matched = index.dirsBySuffix.get(suffix) ?? [];
    if (matched.length === 0) continue;
    // Un sufijo de un solo segmento sobre una ruta con dominio es demasiado
    // débil: probablemente un paquete externo (github.com/x/uuid ≠ ./uuid)
    if (len === 1 && hasDotFirst && segments.length > 1) return null;
    return pickBestDir(matched, filePath);
  }
  return null;
}

/**
 * Extrae imports de Go (`import "path"` y bloques `import ( ... )`,
 * con alias `_`, `.` o nombre). Un import resuelve a todos los .go del paquete.
 */
function extractGoImports(content: string, filePath: string, index: GoIndex): Reference[] {
  const refs: Reference[] = [];

  // Quitar comentarios de línea para no detectar imports comentados
  const stripped = content
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//');
      return idx >= 0 ? line.slice(0, idx) : line;
    })
    .join('\n');

  const importPaths = new Map<string, number>();
  let match: RegExpExecArray | null;

  // Bloques import ( ... ): una spec por línea, alias opcional
  const blockRegex = /\bimport\s*\(([\s\S]*?)\)/g;
  while ((match = blockRegex.exec(stripped)) !== null) {
    let offset = match.index + match[0].indexOf(match[1]);
    for (const line of match[1].split('\n')) {
      const m = /^\s*(?:[\w.]+\s+)?"([^"]+)"/.exec(line);
      if (m && !importPaths.has(m[1])) {
        importPaths.set(m[1], lineOf(stripped, offset + line.indexOf('"')));
      }
      offset += line.length + 1;
    }
  }

  // import simple: import "path" / import alias "path"
  const singleRegex = /\bimport\s+(?:[\w.]+\s+)?"([^"]+)"/g;
  while ((match = singleRegex.exec(stripped)) !== null) {
    if (!importPaths.has(match[1])) importPaths.set(match[1], lineOf(stripped, match.index));
  }

  for (const [imp, line] of importPaths) {
    const targetDir = resolveGoPackageDir(imp, filePath, index);
    if (targetDir === null) continue;
    const pkgFiles = index.filesByDir.get(targetDir) || [];
    for (const f of pkgFiles) {
      if (f !== filePath) refs.push({ from: filePath, to: f, type: 'import', line });
    }
  }

  return refs;
}

/**
 * Índice de Java: nombre totalmente calificado (paquete + tipo) → path,
 * construido desde las declaraciones `package` y de tipos en el contenido.
 * Para archivos sin contenido leído se resuelve por sufijo de path.
 */
interface JavaIndex {
  classIndex: Map<string, string>;
}

function buildJavaIndex(files: Record<string, string>): JavaIndex {
  const classIndex = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith('.java')) continue;
    const pkgMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(content);
    const pkg = pkgMatch ? pkgMatch[1] : '';
    const typeNames = new Set<string>([baseNameOf(path).replace(/\.java$/, '')]);
    let m: RegExpExecArray | null;
    const typeRegex = /(?:class|interface|enum|record|@interface)\s+([A-Za-z_$][\w$]*)/g;
    while ((m = typeRegex.exec(content)) !== null) typeNames.add(m[1]);
    for (const t of typeNames) {
      const fqcn = pkg ? `${pkg}.${t}` : t;
      if (!classIndex.has(fqcn)) classIndex.set(fqcn, path);
    }
  }
  return { classIndex };
}

/**
 * Resuelve un nombre de tipo Java a un .java local: primero por FQCN
 * (contenido), luego por sufijo de path descartando segmentos finales
 * (clases anidadas). Null si es externo (p. ej. java.util.*).
 */
function resolveJavaClass(
  dotted: string,
  filePath: string,
  allPaths: Set<string>,
  index: JavaIndex
): string | null {
  const direct = index.classIndex.get(dotted);
  if (direct) return direct;
  const segments = dotted.split('.');
  for (let len = segments.length; len >= 1; len--) {
    const candidate = segments.slice(0, len).join('/') + '.java';
    const found = pickBySuffix(allPaths, candidate, filePath);
    if (found) return found;
  }
  return null;
}

/**
 * Extrae imports de Java: normales, static, wildcard de paquete y
 * wildcard static, resolviendo contra los .java locales del proyecto.
 */
function extractJavaImports(content: string, filePath: string, allPaths: Set<string>, index: JavaIndex): Reference[] {
  const refs: Reference[] = [];
  const importRegex = /^\s*import\s+(static\s+)?([\w.]+(?:\.\*)?)\s*;/gm;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(content)) !== null) {
    const isStatic = !!match[1];
    const raw = match[2];
    const isWildcard = raw.endsWith('.*');
    const dotted = isWildcard ? raw.slice(0, -2) : raw;

    if (isWildcard && !isStatic) {
      // import paquete.* → todos los .java directamente en ese paquete
      const pkgPath = dotted.replace(/\./g, '/');
      const line = lineOf(content, match.index);
      const targets = findByDirSuffix(allPaths, pkgPath, '.java');
      let emitted = 0;
      for (const t of targets) {
        if (t === filePath) continue;
        if (emitted >= MAX_WILDCARD_TARGETS) break;
        refs.push({ from: filePath, to: t, type: 'import', line });
        emitted++;
      }
      continue;
    }

    let resolved: string | null = null;
    if (isStatic && !isWildcard) {
      // import static a.b.C.miembro → descartar el miembro (y anidadas si las hay)
      const segments = dotted.split('.');
      for (let len = segments.length - 1; len >= 1 && !resolved; len--) {
        resolved = resolveJavaClass(segments.slice(0, len).join('.'), filePath, allPaths, index);
      }
      if (!resolved) resolved = resolveJavaClass(dotted, filePath, allPaths, index);
    } else {
      // Normal y static wildcard (a.b.C.*): el destino es la clase indicada
      resolved = resolveJavaClass(dotted, filePath, allPaths, index);
    }

    if (resolved && resolved !== filePath) {
      refs.push({ from: filePath, to: resolved, type: 'import', line: lineOf(content, match.index) });
    }
  }
  return refs;
}

/**
 * Índice de C#: namespace → archivos que lo declaran, Namespace.Tipo → path
 * y Tipo → archivos, construidos desde las declaraciones en el contenido.
 */
interface CSharpIndex {
  namespaceFiles: Map<string, string[]>;
  classIndex: Map<string, string>;
  classFiles: Map<string, string[]>;
}

function sortedArraysByKey(map: Map<string, Set<string>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [k, v] of map.entries()) out.set(k, [...v].sort());
  return out;
}

function buildCSharpIndex(files: Record<string, string>): CSharpIndex {
  const namespaceSets = new Map<string, Set<string>>();
  const classIndex = new Map<string, string>();
  const classSets = new Map<string, Set<string>>();

  for (const [path, content] of Object.entries(files)) {
    if (!path.endsWith('.cs')) continue;
    const namespaces = new Set<string>();
    let m: RegExpExecArray | null;
    // namespace A.B; (file-scoped) y namespace A.B { ... } (block-scoped)
    const fileScoped = /^\s*namespace\s+([\w.]+)\s*;/gm;
    while ((m = fileScoped.exec(content)) !== null) namespaces.add(m[1]);
    const blockScoped = /^\s*namespace\s+([\w.]+)\s*\{/gm;
    while ((m = blockScoped.exec(content)) !== null) namespaces.add(m[1]);

    const typeNames = new Set<string>([baseNameOf(path).replace(/\.cs$/, '')]);
    const typeRegex = /(?:class|interface|struct|enum|record|delegate)\s+(\w+)/g;
    while ((m = typeRegex.exec(content)) !== null) typeNames.add(m[1]);

    for (const ns of namespaces) {
      const set = namespaceSets.get(ns) || new Set<string>();
      set.add(path);
      namespaceSets.set(ns, set);
      for (const t of typeNames) {
        const key = `${ns}.${t}`;
        if (!classIndex.has(key)) classIndex.set(key, path);
      }
    }
    for (const t of typeNames) {
      const set = classSets.get(t) || new Set<string>();
      set.add(path);
      classSets.set(t, set);
    }
  }

  return {
    namespaceFiles: sortedArraysByKey(namespaceSets),
    classIndex,
    classFiles: sortedArraysByKey(classSets),
  };
}

/**
 * Resuelve un tipo C# (Namespace.Clase) a un .cs local: por índice de
 * contenido, por sufijo de path y por nombre de clase. Null si es externo.
 */
function resolveCSharpClass(
  dotted: string,
  filePath: string,
  allPaths: Set<string>,
  index: CSharpIndex
): string | null {
  const direct = index.classIndex.get(dotted);
  if (direct) return direct;
  const byPath = pickBySuffix(allPaths, dotted.replace(/\./g, '/') + '.cs', filePath);
  if (byPath) return byPath;
  const last = dotted.split('.').pop() || dotted;
  const byName = index.classFiles.get(last);
  if (byName && byName.length > 0) return rankCandidates(byName, filePath)[0];
  return pickBySuffix(allPaths, `${last}.cs`, filePath);
}

/**
 * Extrae directivas `using` de C#: de namespace (incl. `global using`),
 * alias (`using X = ...`) y `using static`, resolviendo contra los .cs
 * locales. Los namespaces externos (System, Microsoft.*, NuGet) se ignoran.
 */
function extractCSharpImports(content: string, filePath: string, allPaths: Set<string>, index: CSharpIndex): Reference[] {
  const refs: Reference[] = [];
  const usingRegex = /^\s*(?:global\s+)?using\s+(static\s+)?(?:(\w+)\s*=\s*)?([\w.]+)\s*;/gm;
  let match: RegExpExecArray | null;
  while ((match = usingRegex.exec(content)) !== null) {
    const isStatic = !!match[1];
    const alias = match[2];
    const dotted = match[3];

    if (alias || isStatic) {
      const resolved = resolveCSharpClass(dotted, filePath, allPaths, index);
      if (resolved && resolved !== filePath) {
        refs.push({ from: filePath, to: resolved, type: 'import', line: lineOf(content, match.index) });
      }
      continue;
    }

    // using de namespace: archivos locales que declaran ese namespace
    const line = lineOf(content, match.index);
    const nsFiles = index.namespaceFiles.get(dotted);
    if (nsFiles && nsFiles.length > 0) {
      for (const t of nsFiles) {
        if (t !== filePath) refs.push({ from: filePath, to: t, type: 'import', line });
      }
      continue;
    }

    // Fallback por convención: Namespace → carpeta con ese sufijo de path
    const dirSuffix = dotted.replace(/\./g, '/');
    const targets = findByDirSuffix(allPaths, dirSuffix, '.cs');
    let emitted = 0;
    for (const t of targets) {
      if (t === filePath) continue;
      if (emitted >= MAX_WILDCARD_TARGETS) break;
      refs.push({ from: filePath, to: t, type: 'import', line });
      emitted++;
    }
  }
  return refs;
}

/** Cabecera de sección TOML (`[a.b]` / `[[a.b]]`), sin contenido. */
function tomlSectionHeader(line: string): string | null {
  const m = /^\s*\[\[?([^\]]+?)\]?\]\s*(?:#.*)?$/.exec(line);
  return m ? m[1].trim() : null;
}

/** Valor string simple `key = "..."` / `key = '...'` de una línea TOML. */
function tomlStringValue(line: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(line);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

const SPAWN_TOML_SECTIONS = new Set(['project.scripts', 'project.gui-scripts', 'tool.poetry.scripts']);

/**
 * ¿`attr` está definido o importado en el módulo Python (líneas lógicas)?
 * Cacheado por (contenido, attr): se invoca por cada entrada de scripts de
 * pyproject y no debe reparsear el módulo destino en cada llamada.
 */
const pythonAttrCache = new Map<string, { searchable: string; results: Map<string, boolean> }>();

function pythonAttrDefined(content: string, attr: string): boolean {
  let entry = pythonAttrCache.get(content);
  if (!entry) {
    if (pythonAttrCache.size >= 128) pythonAttrCache.clear();
    entry = {
      searchable: pythonLogicalLines(content).map((l) => l.text).join('\n'),
      results: new Map(),
    };
    pythonAttrCache.set(content, entry);
  }
  const cached = entry.results.get(attr);
  if (cached !== undefined) return cached;
  const searchable = entry.searchable;
  const result = (
    new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?(?:def|class)\\s+${attr}\\b`).test(searchable) ||
    new RegExp(`(?:^|\\n)\\s*${attr}\\s*(?::[^=\\n]+)?=(?!=)`).test(searchable) ||
    new RegExp(`(?:^|\\n)\\s*from\\s+[\\w.]+\\s+import\\s+[^\\n]*\\b${attr}\\b`).test(searchable) ||
    new RegExp(`\\bimport\\s+[^\\n]*\\bas\\s+${attr}\\b`).test(searchable)
  );
  entry.results.set(attr, result);
  return result;
}

/**
 * Scripts de `pyproject.toml` → Python (`spawn`): entradas
 * `nombre = "modulo:attr"` de `[project[.gui-]scripts]` y del legacy
 * `[tool.poetry.scripts]` (más la tabla inline de una línea en
 * `[project]`/`[tool.poetry]`). Conservador: exige `modulo:attr`
 * válido, archivo `.py`/`__init__.py` existente en `allPaths` bajo el
 * directorio del manifiesto o su `src/`, y —si el contenido del destino
 * fue leído— que `attr` esté definido/importado allí.
 */
function extractPyprojectSpawn(
  content: string,
  filePath: string,
  allPaths: Set<string>,
  files: Record<string, string>
): Reference[] {
  const refs: Reference[] = [];
  const seen = new Set<string>();
  const dir = dirOf(filePath);

  const push = (rawValue: string, line: number): void => {
    const value = rawValue.trim().replace(/\s*\[[^\]]*\]\s*$/, '');
    const m = /^([\w]+(?:\.[\w]+)*):([\w]+(?:\.[\w]+)*)$/.exec(value);
    if (!m) return;
    const rel = m[1].replace(/\./g, '/');
    const bases = [...new Set([joinProjectPath(dir, rel), joinProjectPath(dir, 'src', rel)])];
    let target: string | null = null;
    for (const base of bases) {
      if (allPaths.has(`${base}.py`)) { target = `${base}.py`; break; }
      if (allPaths.has(`${base}/__init__.py`)) { target = `${base}/__init__.py`; break; }
    }
    if (!target || target === filePath) return;
    const key = `${target}\0${line}`;
    if (seen.has(key)) return;
    const targetContent = files[target];
    if (targetContent !== undefined && !pythonAttrDefined(targetContent, m[2].split('.')[0])) return;
    seen.add(key);
    refs.push({ from: filePath, to: target, type: 'spawn', line });
  };

  let section = '';
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = tomlSectionHeader(line);
    if (header !== null) {
      section = header;
      continue;
    }
    if (SPAWN_TOML_SECTIONS.has(section)) {
      const m = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
      if (m) push(m[4] ?? m[5] ?? '', i + 1);
      continue;
    }
    if (section === 'project' || section === 'tool.poetry') {
      const m = /^\s*((?:gui-)?scripts)\s*=\s*\{([^{}]*)\}\s*(?:#.*)?$/.exec(line);
      if (!m || (section === 'tool.poetry' && m[1].startsWith('gui-'))) continue;
      const pairRegex = /(?:[A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let pair: RegExpExecArray | null;
      while ((pair = pairRegex.exec(m[2])) !== null) push(pair[1] ?? pair[2] ?? '', i + 1);
    }
  }
  return refs;
}

/** Extensión nativa PyO3 verificable en los archivos recibidos. */
interface Pyo3Extension {
  cargoPath: string;
  targetPath: string;
  leaves: Set<string>;
  fullModule: string | null;
}

interface Pyo3Index {
  extensions: Pyo3Extension[];
  byFull: Map<string, Pyo3Extension>;
  byLeaf: Map<string, Pyo3Extension[]>;
}

interface MaturinEntry {
  fullModule: string;
  manifestPath: string | null;
}

/** Nombres de `#[pymodule] fn …` en Rust enmascarado (sin comentarios/cadenas). */
function rustPymoduleNames(maskedContent: string): string[] {
  const names: string[] = [];
  const re = /#\[\s*pymodule(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*\]\s*(?:pub(?:\s*\([^)]*\))?\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(maskedContent)) !== null) {
    if (!names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/**
 * Índice de extensiones PyO3 desde los manifiestos leídos: `[tool.maturin]`
 * `module-name`/`manifest-path` de pyproject.toml y `Cargo.toml` con
 * dependencia `pyo3` + `crate-type = ["cdylib", …]` y/o `#[pymodule]` en el
 * `.rs` destino (si su contenido fue leído). Sin esa verificación no hay
 * extensión: nada se inventa desde el nombre de un archivo suelto.
 */
function buildPyo3ExtensionIndex(files: Record<string, string>, allPaths: Set<string>): Pyo3Index {
  const extensions: Pyo3Extension[] = [];
  const maturinEntries: MaturinEntry[] = [];

  for (const [path, content] of Object.entries(files)) {
    if (baseNameOf(path) !== 'pyproject.toml') continue;
    let section = '';
    let moduleName: string | null = null;
    let manifestRaw: string | null = null;
    for (const line of content.split('\n')) {
      const header = tomlSectionHeader(line);
      if (header !== null) {
        section = header;
        continue;
      }
      if (section !== 'tool.maturin') continue;
      moduleName ??= tomlStringValue(line, 'module-name');
      manifestRaw ??= tomlStringValue(line, 'manifest-path');
    }
    if (moduleName && /^[\w]+(?:\.[\w]+)*$/.test(moduleName)) {
      maturinEntries.push({
        fullModule: moduleName,
        manifestPath: manifestRaw ? joinProjectPath(dirOf(path), manifestRaw) : null,
      });
    }
  }

  for (const [path, content] of Object.entries(files)) {
    if (baseNameOf(path) !== 'Cargo.toml') continue;
    const dir = dirOf(path);
    const srcDir = dir ? `${dir}/src` : 'src';
    let section = '';
    let libName = '';
    let libPath = '';
    let hasPyo3 = false;
    const libLines: string[] = [];
    for (const rawLine of content.split('\n')) {
      const header = tomlSectionHeader(rawLine);
      if (header !== null) {
        section = header;
        continue;
      }
      if (section === 'lib') {
        libLines.push(rawLine);
        libName ||= tomlStringValue(rawLine, 'name') ?? '';
        libPath ||= tomlStringValue(rawLine, 'path') ?? '';
      }
      if (/(?:^|\.)(?:dev-|build-)?dependencies(?:\.|$)/.test(section) && /^pyo3\s*=/.test(rawLine.trim())) {
        hasPyo3 = true;
      }
    }
    const isCdylib = /crate-type\s*=\s*\[([\s\S]*?)\]/.exec(libLines.join('\n'))?.[1].includes('cdylib') ?? false;
    const defaultTarget = libPath ? joinProjectPath(dir, libPath) : joinProjectPath(dir, 'src/lib.rs');

    // `#[pymodule]` en el destino por defecto; si no, único hit bajo `src/`.
    let targetPath: string | null = null;
    let pymoduleNames: string[] = [];
    const defaultContent = files[defaultTarget];
    if (defaultContent !== undefined) pymoduleNames = rustPymoduleNames(maskRustSource(defaultContent));
    if (pymoduleNames.length > 0) {
      targetPath = defaultTarget;
    } else {
      const hits: Array<{ path: string; names: string[] }> = [];
      for (const [rsPath, rsContent] of Object.entries(files)) {
        if (!rsPath.endsWith('.rs') || !(rsPath === srcDir || rsPath.startsWith(srcDir + '/'))) continue;
        const names = rustPymoduleNames(maskRustSource(rsContent));
        if (names.length > 0) hits.push({ path: rsPath, names });
      }
      if (hits.length === 1) {
        targetPath = hits[0].path;
        pymoduleNames = hits[0].names;
      }
    }
    if (!targetPath && hasPyo3 && isCdylib && allPaths.has(defaultTarget)) targetPath = defaultTarget;
    if (!targetPath || !allPaths.has(targetPath)) continue;
    if (!pymoduleNames.length && !(hasPyo3 && isCdylib)) continue;

    const leaves = new Set<string>();
    if (libName) leaves.add(rustCrateIdent(libName));
    for (const name of pymoduleNames) leaves.add(name);
    extensions.push({ cargoPath: path, targetPath, leaves, fullModule: null });
  }

  // Nombre completo (maturin): primero el `manifest-path` exacto; si ese
  // Cargo no está entre los recibidos, el único con la hoja coincidente.
  const assignedEntries = new Set<number>();
  const assignedFull = new Map<Pyo3Extension, string>();
  maturinEntries.forEach((entry, idx) => {
    if (!entry.manifestPath) return;
    const matches = extensions.filter((e) => e.cargoPath === entry.manifestPath);
    if (matches.length === 1) {
      assignedFull.set(matches[0], entry.fullModule);
      assignedEntries.add(idx);
    }
  });
  maturinEntries.forEach((entry, idx) => {
    if (assignedEntries.has(idx)) return;
    const leaf = entry.fullModule.split('.').pop() || entry.fullModule;
    const candidates = extensions.filter((e) => !assignedFull.has(e) && e.leaves.has(leaf));
    if (candidates.length === 1) assignedFull.set(candidates[0], entry.fullModule);
  });
  for (const ext of extensions) {
    const full = assignedFull.get(ext);
    if (full) {
      ext.fullModule = full;
      ext.leaves.add(full.split('.').pop() || full);
    }
  }

  const byFull = new Map<string, Pyo3Extension>();
  const fullCounts = new Map<string, number>();
  for (const ext of extensions) {
    if (ext.fullModule) fullCounts.set(ext.fullModule, (fullCounts.get(ext.fullModule) ?? 0) + 1);
  }
  for (const ext of extensions) {
    if (ext.fullModule && fullCounts.get(ext.fullModule) === 1) byFull.set(ext.fullModule, ext);
  }
  const byLeaf = new Map<string, Pyo3Extension[]>();
  for (const ext of extensions) {
    for (const leaf of ext.leaves) {
      const arr = byLeaf.get(leaf) ?? [];
      arr.push(ext);
      byLeaf.set(leaf, arr);
    }
  }
  return { extensions, byFull, byLeaf };
}

/** ¿`parent` coincide con los últimos segmentos de `dir`? */
function pathEndsWith(dir: string, parent: string): boolean {
  if (!parent) return true;
  const d = dir.split('/').filter(Boolean);
  const p = parent.split('/').filter(Boolean);
  if (p.length > d.length) return false;
  return p.every((seg, i) => d[d.length - p.length + i] === seg);
}

/**
 * Imports estáticos de Python → extensión PyO3 (`ffi`). Solo cuentan si
 * la extensión está verificada en el índice y ningún `.py` local resuelve
 * el mismo módulo (un shim Python gana al nativo). Coincidencia por
 * nombre completo de maturin, o por hoja única con paquete padre
 * verificable (en `allPaths` o conteniendo al importador). Los imports
 * dinámicos (`importlib.import_module`) no se detectan.
 */
function extractPythonFfiImports(
  content: string,
  filePath: string,
  allPaths: Set<string>,
  index: Pyo3Index
): Reference[] {
  if (index.extensions.length === 0) return [];
  const refs: Reference[] = [];
  const seen = new Set<string>();
  const physical = content.split('\n');
  const importerDir = dirOf(filePath);
  const importerDirSegs = importerDir ? importerDir.split('/').filter(Boolean) : [];

  const push = (ext: Pyo3Extension | null, line: number, logicalStart: number): void => {
    if (!ext || ext.targetPath === filePath) return;
    const key = `${ext.targetPath}\0${logicalStart}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ from: filePath, to: ext.targetPath, type: 'ffi', line });
  };

  const pythonShadowed = (bases: string[]): boolean =>
    bases.some((b) => allPaths.has(`${b}.py`) || allPaths.has(`${b}/__init__.py`));

  const parentVerifiable = (parentPath: string): boolean =>
    parentPath === '' ||
    allPaths.has(`${parentPath}/__init__.py`) ||
    allPaths.has(`src/${parentPath}/__init__.py`) ||
    pathEndsWith(importerDir, parentPath);

  const resolveAbsolute = (dotted: string): Pyo3Extension | null => {
    if (!/^[\w]+(?:\.[\w]+)*$/.test(dotted)) return null;
    const rel = dotted.replace(/\./g, '/');
    const bases = [...new Set([rel, `src/${rel}`, importerDir ? `${importerDir}/${rel}` : ''].filter(Boolean))];
    if (pythonShadowed(bases)) return null;
    const full = index.byFull.get(dotted);
    if (full) return full;
    const segs = dotted.split('.');
    const candidates = index.byLeaf.get(segs[segs.length - 1]) ?? [];
    if (candidates.length !== 1) return null;
    return parentVerifiable(segs.slice(0, -1).join('/')) ? candidates[0] : null;
  };

  const resolveRelativePath = (candidatePath: string): Pyo3Extension | null => {
    if (!candidatePath || pythonShadowed([candidatePath])) return null;
    for (const ext of index.extensions) {
      if (!ext.fullModule) continue;
      const modulePath = ext.fullModule.replace(/\./g, '/');
      if (candidatePath === modulePath || candidatePath === `src/${modulePath}`) return ext;
    }
    const segs = candidatePath.split('/').filter(Boolean);
    const candidates = index.byLeaf.get(segs[segs.length - 1] ?? '') ?? [];
    if (candidates.length !== 1) return null;
    return parentVerifiable(segs.slice(0, -1).join('/')) ? candidates[0] : null;
  };

  for (const logical of pythonLogicalLines(content)) {
    const text = logical.text;
    if (!text) continue;

    const fromMatch = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(text);
    if (fromMatch) {
      const moduleToken = fromMatch[1];
      let namesPart = fromMatch[2].trim();
      if (namesPart.startsWith('(')) namesPart = namesPart.slice(1);
      if (namesPart.endsWith(')')) namesPart = namesPart.slice(0, -1);
      const names = namesPart
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);

      const leadingDots = /^(\.+)/.exec(moduleToken)?.[1].length ?? 0;
      if (leadingDots > 0) {
        const up = leadingDots - 1;
        if (up > importerDirSegs.length) continue;
        const baseSegs = [...importerDirSegs.slice(0, importerDirSegs.length - up)];
        const rest = moduleToken.slice(leadingDots);
        if (rest) baseSegs.push(...rest.split('.').filter(Boolean));
        const candidatePath = baseSegs.join('/');
        push(resolveRelativePath(candidatePath), logical.startLine, logical.startLine);
        for (const name of names) {
          if (name === '*' || !/^[\w]+$/.test(name)) continue;
          const subPath = candidatePath ? `${candidatePath}/${name}` : name;
          push(resolveRelativePath(subPath), pythonSpanLine(physical, logical, name), logical.startLine);
        }
      } else {
        push(resolveAbsolute(moduleToken), logical.startLine, logical.startLine);
        for (const name of names) {
          if (name === '*' || !/^[\w]+$/.test(name)) continue;
          push(resolveAbsolute(`${moduleToken}.${name}`), pythonSpanLine(physical, logical, name), logical.startLine);
        }
      }
      continue;
    }

    const importMatch = /^import\s+(.+)$/.exec(text);
    if (importMatch) {
      const items = importMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of items) {
        const dotted = item.split(/\s+as\s+/)[0].trim().split(/\s+/)[0];
        if (!/^[\w.]+$/.test(dotted)) continue;
        const line = items.length > 1
          ? pythonSpanLine(physical, logical, dotted.split('.').pop() || dotted)
          : logical.startLine;
        push(resolveAbsolute(dotted), line, logical.startLine);
      }
    }
  }
  return refs;
}

/**
 * Detecta el lenguaje por extensión
 */
function getLanguage(filePath: string): string {
  if (baseNameOf(filePath) === 'pyproject.toml') return 'pyproject';
  const ext = filePath.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'tsjs';
    case 'py':
      return 'python';
    case 'rs':
      return 'rust';
    case 'go':
      return 'go';
    case 'java':
      return 'java';
    case 'cs':
      return 'csharp';
    default:
      return 'unknown';
  }
}

/**
 * Construye el índice de fuentes determinista
 */
export function buildSourceIndex(
  files: Record<string, string>,
  allPaths: string[]
): SourceIndexResult {
  const allPathsSet = new Set(allPaths);
  const javaIndex = buildJavaIndex(files);
  const csharpIndex = buildCSharpIndex(files);
  const goIndex = buildGoIndex(files, allPathsSet);
  const rustIndex = buildRustIndex(files);
  const pyo3Index = buildPyo3ExtensionIndex(files, allPathsSet);
  const tsAliasPatterns = buildTsAliasPatterns(files);
  const allReferences: Reference[] = [];
  const relations: DetectedRelation[] = [];
  const seenRelations = new Set<string>();
  const referencesByFile: Record<string, string[]> = {};

  // Extraer referencias de cada archivo
  for (const [filePath, content] of Object.entries(files)) {
    const lang = getLanguage(filePath);
    let refs: Reference[] = [];

    switch (lang) {
      case 'tsjs':
        refs = extractTsJsImports(content, filePath, allPathsSet, tsAliasPatterns);
        break;
      case 'python':
        refs = [
          ...extractPythonImports(content, filePath, allPathsSet),
          ...extractPythonFfiImports(content, filePath, allPathsSet, pyo3Index),
        ];
        break;
      case 'pyproject':
        refs = extractPyprojectSpawn(content, filePath, allPathsSet, files);
        break;
      case 'rust':
        refs = extractRustModules(content, filePath, allPathsSet, rustIndex, files);
        break;
      case 'go':
        refs = extractGoImports(content, filePath, goIndex);
        break;
      case 'java':
        refs = extractJavaImports(content, filePath, allPathsSet, javaIndex);
        break;
      case 'csharp':
        refs = extractCSharpImports(content, filePath, allPathsSet, csharpIndex);
        break;
    }

    // Toda referencia alimenta `relations` distinguiendo la clase; los
    // conteos históricos conservan los imports repetidos sin añadir sus llamadas.
    const countingRefs: Reference[] = [];
    const countedTargets = new Set<string>();
    for (const ref of refs) {
      const kind: DetectedRelation['kind'] = ref.type === 'mod'
        ? 'module'
        : ref.type === 'call'
          ? 'call'
          : ref.type === 'spawn'
            ? 'spawn'
            : ref.type === 'ffi'
              ? 'ffi'
              : 'import';
      const relationKey = `${ref.from}\0${ref.to}\0${kind}\0${ref.line ?? ''}`;
      if (!seenRelations.has(relationKey)) {
        seenRelations.add(relationKey);
        const relation: DetectedRelation = { fromPath: ref.from, toPath: ref.to, kind };
        if (ref.line !== undefined) relation.line = ref.line;
        relations.push(relation);
      }
      // call/reexport/spawn/ffi no suman dos veces el mismo (origen, destino)
      // en los conteos históricos; sus relaciones conservan su línea.
      if (
        (ref.type === 'call' || ref.type === 'reexport' || ref.type === 'spawn' || ref.type === 'ffi') &&
        countedTargets.has(ref.to)
      ) continue;
      countedTargets.add(ref.to);
      countingRefs.push(ref);
    }

    if (countingRefs.length > 0) {
      referencesByFile[filePath] = countingRefs.map(r => r.to);
      allReferences.push(...countingRefs);
    }
  }

  // Calcular inboundCounts: cuántos archivos del proyecto importan cada path
  const inboundCounts: Record<string, number> = {};
  for (const ref of allReferences) {
    inboundCounts[ref.to] = (inboundCounts[ref.to] || 0) + 1;
  }

  // Calcular core modules: archivos más referenciados
  const referenceCount = new Map<string, number>();
  for (const ref of allReferences) {
    referenceCount.set(ref.to, (referenceCount.get(ref.to) || 0) + 1);
  }

  // Filtrar barrels (archivos que solo re-exportan) y manifiestos
  const isBarrelOrManifest = (path: string): boolean => {
    const name = path.split('/').pop() || '';
    return (
      name === 'index.ts' ||
      name === 'index.tsx' ||
      name === 'index.js' ||
      name === 'index.jsx' ||
      name === 'mod.rs' ||
      name === 'lib.rs' ||
      name === 'main.rs' ||
      name === '__init__.py' ||
      name === 'package.json' ||
      name === 'tsconfig.json' ||
      name === 'Cargo.toml' ||
      name === 'go.mod' ||
      name === 'pom.xml'
    );
  };

  const coreModules = Array.from(referenceCount.entries())
    .filter(([path]) => !isBarrelOrManifest(path))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([path]) => path);

  // Generar indexText (presupuesto máx 9,000 chars)
  const indexLines: string[] = [];
  let charCount = 0;
  const MAX_CHARS = 9000;

  // Agrupar por archivo origen
  const byFrom = new Map<string, Reference[]>();
  for (const ref of allReferences) {
    const arr = byFrom.get(ref.from) || [];
    arr.push(ref);
    byFrom.set(ref.from, arr);
  }

  for (const [from, refs] of byFrom.entries()) {
    const uniqueTos = [...new Set(refs.map(r => r.to))].sort();
    const line = `${from} -> ${uniqueTos.join(', ')}`;
    if (charCount + line.length + 1 > MAX_CHARS) {
      indexLines.push('... (truncated)');
      break;
    }
    indexLines.push(line);
    charCount += line.length + 1;
  }

  const indexText = indexLines.join('\n');

  return {
    inboundCounts,
    indexText,
    coreModules,
    referencesByFile,
    relations,
  };
}