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
 * Extrae módulos de Rust
 */
function extractRustModules(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];

  // mod name; o mod name { ... }
  const modRegex = /\bmod\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/g;
  let match;
  while ((match = modRegex.exec(content)) !== null) {
    const modName = match[1];
    const importerDir = filePath.split('/').slice(0, -1).join('/');
    const candidates = [
      `${importerDir}/${modName}.rs`,
      `${importerDir}/${modName}/mod.rs`,
      `${modName}.rs`,
      `${modName}/mod.rs`,
    ];
    for (const cand of candidates) {
      if (allPaths.has(cand)) {
        refs.push({ from: filePath, to: cand, type: 'mod' });
        break;
      }
    }
  }

  // use crate::path::to::module;
  const useCrateRegex = /use\s+crate::([\w:]+)\s*;/g;
  while ((match = useCrateRegex.exec(content)) !== null) {
    const path = match[1].replace(/::/g, '/');
    const candidates = [
      `src/${path}.rs`,
      `src/${path}/mod.rs`,
      `${path}.rs`,
      `${path}/mod.rs`,
    ];
    for (const cand of candidates) {
      if (allPaths.has(cand)) {
        refs.push({ from: filePath, to: cand, type: 'use' });
        break;
      }
    }
  }

  // use self::path o use super::path
  const useSelfSuperRegex = /use\s+(self|super)::([\w:]+)\s*;/g;
  while ((match = useSelfSuperRegex.exec(content)) !== null) {
    const base = match[1] === 'self'
      ? filePath.split('/').slice(0, -1).join('/')
      : filePath.split('/').slice(0, -2).join('/');
    const path = match[2].replace(/::/g, '/');
    const candidates = [
      `${base}/${path}.rs`,
      `${base}/${path}/mod.rs`,
    ];
    for (const cand of candidates) {
      if (allPaths.has(cand)) {
        refs.push({ from: filePath, to: cand, type: 'use' });
        break;
      }
    }
  }

  return refs;
}

/**
 * Extrae imports de Go
 */
function extractGoImports(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];

  // import "path" o import ( "a" "b" )
  const importRegex = /import\s+(?:"([^"]+)"|\(([\s\S]*?)\))/g;
  let match;
  while ((match = importRegex.exec(content)) !== null) {
    const imports = match[1] ? [match[1]] : match[2].split('\n').map(l => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
    for (const imp of imports) {
      // Go imports son externos o relativos al módulo, difícil de resolver sin go.mod
      // Intentamos resolver como path relativo al proyecto
      const resolved = resolveImport(filePath, `./${imp}`, allPaths);
      if (resolved) {
        refs.push({ from: filePath, to: resolved, type: 'import' });
      }
    }
  }

  return refs;
}

/**
 * Extrae imports de Java/C#
 */
function extractJavaCsImports(content: string, filePath: string, allPaths: Set<string>): Reference[] {
  const refs: Reference[] = [];

  // Java: import package.Class; o import package.*;
  // C#: using Namespace;
  const importRegex = /^\s*(?:import|using)\s+([\w.]+)\s*;/gm;
  let match;
  while ((match = importRegex.exec(content)) !== null) {
    const fullPath = match[1];
    // Difícil de resolver sin classpath/namespace mapping
    // Intentamos convertir a path de archivo
    const candidate = fullPath.replace(/\./g, '/');
    const extensions = ['.java', '.cs'];
    for (const ext of extensions) {
      const resolved = resolveImport(filePath, `./${candidate}${ext}`, allPaths);
      if (resolved) {
        refs.push({ from: filePath, to: resolved, type: 'import' });
        break;
      }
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
        refs = extractGoImports(content, filePath, allPathsSet);
        break;
      case 'java':
      case 'csharp':
        refs = extractJavaCsImports(content, filePath, allPathsSet);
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