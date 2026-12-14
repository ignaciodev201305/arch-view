/**
 * Tipos de referencia encontrados
 */
export interface Reference {
  from: string;
  to: string;
  type: 'import' | 'require' | 'mod' | 'use';
}

/**
 * Resultado del análisis del source index
 */
export interface SourceIndexResult {
  indexText: string;
  coreModules: string[];
  referencesByFile: Record<string, string[]>;
  inboundCounts: Record<string, number>;
}

/**
 * Resuelve una ruta de importación relativa contra el directorio base
 */
function resolveImport(importerPath: string, importPath: string, allPaths: Set<string>): string | null {
  // Ignorar imports de paquetes externos (no relativos y no @/ ~/)
  if (!importPath.startsWith('.') && !importPath.startsWith('@/') && !importPath.startsWith('~/')) {
    return null;
  }

  const importerDir = importerPath.split('/').slice(0, -1).join('/');
  let resolved: string;

  if (importPath.startsWith('@/') || importPath.startsWith('~/')) {
    // Alias @/ o ~/ -> raíz del proyecto
    resolved = importPath.replace(/^[@~]\//, '');
  } else {
    // Import relativo
    const base = importerDir ? `${importerDir}/` : '';
    resolved = `${base}${importPath}`.replace(/\/\.\//g, '/');
    // Resolver ..
    const parts = resolved.split('/');
    const resolvedParts: string[] = [];
    for (const part of parts) {
      if (part === '..') {
        resolvedParts.pop();
      } else if (part !== '.' && part !== '') {
        resolvedParts.push(part);
      }
    }
    resolved = resolvedParts.join('/');
  }

  // Probar extensiones comunes
  const extensions = ['', '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.go', '.java', '.cs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/mod.rs', '/main.rs', '/lib.rs', '/__init__.py'];
  for (const ext of extensions) {
    const candidate = resolved + ext;
    if (allPaths.has(candidate)) {
      return candidate;
    }
  }

  // Probar sin extensión si es un directorio con index
  if (allPaths.has(`${resolved}/index.ts`)) return `${resolved}/index.ts`;
  if (allPaths.has(`${resolved}/index.tsx`)) return `${resolved}/index.tsx`;
  if (allPaths.has(`${resolved}/index.js`)) return `${resolved}/index.js`;
  if (allPaths.has(`${resolved}/index.jsx`)) return `${resolved}/index.jsx`;
  if (allPaths.has(`${resolved}/mod.rs`)) return `${resolved}/mod.rs`;
  if (allPaths.has(`${resolved}/main.rs`)) return `${resolved}/main.rs`;
  if (allPaths.has(`${resolved}/lib.rs`)) return `${resolved}/lib.rs`;
  if (allPaths.has(`${resolved}/__init__.py`)) return `${resolved}/__init__.py`;

  return null;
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

/**
 * Busca paths que terminan con el sufijo dado (igualdad o tras `/`)
 */
function findBySuffix(allPaths: Set<string>, suffix: string, importerPath: string): string[] {
  const matches: string[] = [];
  for (const p of allPaths) {
    if (p === suffix || p.endsWith('/' + suffix)) matches.push(p);
  }
  return rankCandidates(matches, importerPath);
}

function pickBySuffix(allPaths: Set<string>, suffix: string, importerPath: string): string | null {
  const matches = findBySuffix(allPaths, suffix, importerPath);
  return matches.length > 0 ? matches[0] : null;
}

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
 * Extrae imports de TypeScript/JavaScript
 */
function extractTsJsImports(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];

  // import ... from '...'
  const importFromRegex = /import\s+(?:(?:[\w*\s,{}]+)\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = importFromRegex.exec(content)) !== null) {
    const resolved = resolveImport(filePath, match[1], allPaths);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type: 'import' });
    }
  }

  // import('...') dynamic
  const dynamicImportRegex = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicImportRegex.exec(content)) !== null) {
    const resolved = resolveImport(filePath, match[1], allPaths);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type: 'import' });
    }
  }

  // require('...')
  const requireRegex = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = requireRegex.exec(content)) !== null) {
    const resolved = resolveImport(filePath, match[1], allPaths);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type: 'require' });
    }
  }

  // export ... from '...' (re-export)
  const exportFromRegex = /export\s+(?:\*\s+from\s+|[\w\s,{}]+\s+from\s+)['"]([^'"]+)['"]/g;
  while ((match = exportFromRegex.exec(content)) !== null) {
    const resolved = resolveImport(filePath, match[1], allPaths);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type: 'import' });
    }
  }

  return refs;
}

/**
 * Extrae imports de Python
 */
function extractPythonImports(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];

  // from X import Y
  const fromImportRegex = /^from\s+([.\w]+)\s+import\s+/gm;
  let match;
  while ((match = fromImportRegex.exec(content)) !== null) {
    const modulePath = match[1];
    // Convertir módulo Python a path de archivo
    const candidate = modulePath.replace(/\./g, '/') + '.py';
    const resolved = resolveImport(filePath, candidate.startsWith('.') ? candidate : `./${candidate}`, allPaths);
    if (resolved) {
      refs.push({ from: filePath, to: resolved, type: 'import' });
    }
  }

  // import X
  const importRegex = /^import\s+([\w.]+)/gm;
  while ((match = importRegex.exec(content)) !== null) {
    const modules = match[1].split(',').map(m => m.trim());
    for (const mod of modules) {
      const candidate = mod.replace(/\./g, '/') + '.py';
      const resolved = resolveImport(filePath, candidate.startsWith('.') ? candidate : `./${candidate}`, allPaths);
      if (resolved) {
        refs.push({ from: filePath, to: resolved, type: 'import' });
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

/**
 * Extrae módulos y `use` de Rust
 */
function extractRustModules(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];
  const seen = new Set<string>();
  const push = (to: string | null, type: Reference['type']): void => {
    if (to && to !== filePath && !seen.has(to)) {
      seen.add(to);
      refs.push({ from: filePath, to, type });
    }
  };

  const moduleDir = rustModuleDir(filePath);
  const fileDir = dirOf(filePath);
  let match: RegExpExecArray | null;

  // #[path = "..."] mod foo;
  const pathAttrRegex = /\[\s*path\s*=\s*"([^"]+)"\s*\]\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+[a-zA-Z_][a-zA-Z0-9_]*\s*;/g;
  while ((match = pathAttrRegex.exec(content)) !== null) {
    const rel = match[1].replace(/^\.\//, '');
    const joined = moduleDir ? `${moduleDir}/${rel}` : rel;
    const norm: string[] = [];
    for (const part of joined.split('/')) {
      if (part === '..') norm.pop();
      else if (part !== '.' && part !== '') norm.push(part);
    }
    const candidate = norm.join('/');
    if (allPaths.has(candidate)) push(candidate, 'mod');
  }

  // mod foo; — solo declaraciones terminadas en `;`, no módulos inline `mod foo { ... }`
  const modRegex = /\bmod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/g;
  while ((match = modRegex.exec(content)) !== null) {
    const bases = [...new Set([moduleDir, fileDir, ''])];
    push(findRustFile(bases, [match[1]], allPaths, filePath), 'mod');
  }

  // use ...; — crate::, self::, super:: (repetido), grupos `{...}` y rutas bare locales
  const useRegex = /\buse\s+([^;]+);/g;
  while ((match = useRegex.exec(content)) !== null) {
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
      // crate:: y rutas bare (2018) parten de la raíz de la crate
      bases = rustCrateBases(filePath);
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
      push(findRustFile(bases, cleanSegs, allPaths, filePath), 'use');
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

  return { moduleName, moduleDir, filesByDir };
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
  const dirs = [...index.filesByDir.keys()];
  for (let len = segments.length; len >= 1; len--) {
    const suffix = segments.slice(segments.length - len).join('/');
    const matched = dirs.filter((d) => d === suffix || d.endsWith('/' + suffix));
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

  const importPaths = new Set<string>();
  let match: RegExpExecArray | null;

  // Bloques import ( ... ): una spec por línea, alias opcional
  const blockRegex = /\bimport\s*\(([\s\S]*?)\)/g;
  while ((match = blockRegex.exec(stripped)) !== null) {
    for (const line of match[1].split('\n')) {
      const m = /^\s*(?:[\w.]+\s+)?"([^"]+)"/.exec(line);
      if (m) importPaths.add(m[1]);
    }
  }

  // import simple: import "path" / import alias "path"
  const singleRegex = /\bimport\s+(?:[\w.]+\s+)?"([^"]+)"/g;
  while ((match = singleRegex.exec(stripped)) !== null) {
    importPaths.add(match[1]);
  }

  for (const imp of importPaths) {
    const targetDir = resolveGoPackageDir(imp, filePath, index);
    if (targetDir === null) continue;
    const pkgFiles = index.filesByDir.get(targetDir) || [];
    for (const f of pkgFiles) {
      if (f !== filePath) refs.push({ from: filePath, to: f, type: 'import' });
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
      const targets: string[] = [];
      for (const p of allPaths) {
        if (!p.endsWith('.java')) continue;
        const d = dirOf(p);
        if (d === pkgPath || d.endsWith('/' + pkgPath)) targets.push(p);
      }
      targets.sort();
      for (const t of targets) {
        if (t !== filePath) refs.push({ from: filePath, to: t, type: 'import' });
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
      refs.push({ from: filePath, to: resolved, type: 'import' });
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
        refs.push({ from: filePath, to: resolved, type: 'import' });
      }
      continue;
    }

    // using de namespace: archivos locales que declaran ese namespace
    const nsFiles = index.namespaceFiles.get(dotted);
    if (nsFiles && nsFiles.length > 0) {
      for (const t of nsFiles) {
        if (t !== filePath) refs.push({ from: filePath, to: t, type: 'import' });
      }
      continue;
    }

    // Fallback por convención: Namespace → carpeta con ese sufijo de path
    const dirSuffix = dotted.replace(/\./g, '/');
    const targets: string[] = [];
    for (const p of allPaths) {
      if (!p.endsWith('.cs')) continue;
      const d = dirOf(p);
      if (d === dirSuffix || d.endsWith('/' + dirSuffix)) targets.push(p);
    }
    targets.sort();
    for (const t of targets) {
      if (t !== filePath) refs.push({ from: filePath, to: t, type: 'import' });
    }
  }
  return refs;
}

/**
 * Detecta el lenguaje por extensión
 */
function getLanguage(filePath: string): string {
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
  const allReferences: Reference[] = [];
  const referencesByFile: Record<string, string[]> = {};

  // Extraer referencias de cada archivo
  for (const [filePath, content] of Object.entries(files)) {
    const lang = getLanguage(filePath);
    let refs: Reference[] = [];

    switch (lang) {
      case 'tsjs':
        refs = extractTsJsImports(content, filePath, allPathsSet);
        break;
      case 'python':
        refs = extractPythonImports(content, filePath, allPathsSet);
        break;
      case 'rust':
        refs = extractRustModules(content, filePath, allPathsSet);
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

    if (refs.length > 0) {
      referencesByFile[filePath] = refs.map(r => r.to);
      allReferences.push(...refs);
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
  };
}