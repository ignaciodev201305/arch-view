import { lineOf, maskRustSource, pythonLogicalLines, type DetectedRelation } from './source-index';

/** Import `from X.Y import …` pre-indexado: primer segmento → ocurrencias. */
interface FfiImportHit {
  fromPath: string;
  subs: string[];
  line: number;
}

/** Vincular un comando literal a un script resuelto. Una declaración de
 * pyproject por sí sola no prueba que otro componente lo ejecute. */
export function runtimeLinks(files: Record<string, string>, paths: string[], relations: DetectedRelation[]) {
  const links: DetectedRelation[] = [];
  const scripts = new Map<string, string | null>();
  // Líneas físicas cacheadas por archivo: no re-split por cada relación.
  const fileLines = new Map<string, string[]>();
  const linesOfFile = (path: string): string[] => {
    let lines = fileLines.get(path);
    if (!lines) {
      lines = (files[path] ?? '').split('\n');
      fileLines.set(path, lines);
    }
    return lines;
  };
  for (const r of relations) {
    if (r.kind !== 'spawn' || !r.line || !r.fromPath.endsWith('pyproject.toml')) continue;
    const declaration = linesOfFile(r.fromPath)[r.line - 1];
    const name = declaration?.match(/^\s*["']?([\w.-]+)["']?\s*=\s*["']/)?.[1];
    if (name) scripts.set(name, scripts.has(name) ? null : r.toPath);
  }
  if (scripts.size) for (const [fromPath, code] of Object.entries(files)) {
    if (!fromPath.endsWith('.rs')) continue;
    const masked = maskRustSource(code);
    // ¿Hay algún spawn/launch en el archivo? Se evalúa una vez, no por match.
    const hasSpawnOrLaunch = /\b(?:spawn|launch)\s*\(/.test(masked);
    const record = (name: string, offset: number) => {
      const toPath = scripts.get(name);
      if (toPath) links.push({ fromPath, toPath, kind: 'spawn', line: lineOf(code, offset) });
    };
    for (const match of code.matchAll(/\bCommand::new\(\s*"([\w.-]+)"\s*\)/g)) {
      if (masked.startsWith('Command::new', match.index)) record(match[1], match.index);
    }
    // Configuraciones de lanzamiento literales con uv run y argumentos
    // opcionales antes del script. Descartar comandos calculados o ambiguos.
    for (const m of code.matchAll(/\bprogram:\s*"uv"(?:\.into\(\))?,\s*args:\s*\[\s*"run",([^\]]{0,512})\]/g)) {
      if (!masked.startsWith('program:', m.index) || !hasSpawnOrLaunch) continue;
      const args = m[1].split(',').map(x => x.trim()).filter(Boolean);
      while (args.length && /^"--(?:quiet|offline|no-sync)"$/.test(args[0])) args.shift();
      if (args[0] === '"--python"') args.splice(0, 2);
      const script = args[0]?.match(/^"([\w.-]+)"$/);
      if (script) record(script[1], m.index + m[0].indexOf(args[0]));
    }
  }

  // Python ejecuta __init__.py antes de cargar un submódulo. Exigir que
  // el paquete corresponda a la extensión verificada y el submódulo exista.
  const known = new Set(paths);
  // Cuenta de `…/<pkg>/__init__.py` por nombre de paquete, precalculada:
  // antes se filtraba `paths` completo por cada relación ffi.
  const initCounts = new Map<string, number>();
  for (const p of paths) {
    if (!p.endsWith('/__init__.py')) continue;
    const dir = p.slice(0, -'/__init__.py'.length);
    const pkg = dir.slice(dir.lastIndexOf('/') + 1);
    initCounts.set(pkg, (initCounts.get(pkg) ?? 0) + 1);
  }
  // Índice perezoso de imports `from X.Y import …` por primer segmento,
  // parseando cada .py una sola vez por invocación (antes: una pasada
  // completa por cada relación ffi × cada archivo Python).
  let ffiImportIndex: Map<string, FfiImportHit[]> | null = null;
  const buildFfiImportIndex = (): Map<string, FfiImportHit[]> => {
    const index = new Map<string, FfiImportHit[]>();
    for (const [fromPath, code] of Object.entries(files)) {
      if (!fromPath.endsWith('.py')) continue;
      for (const { text, startLine } of pythonLogicalLines(code)) {
        const m = /^from\s+([\w.]+)\s+import\s+/.exec(text);
        if (!m) continue;
        const [name, ...sub] = m[1].split('.');
        if (!sub.length) continue;
        const arr = index.get(name) ?? [];
        arr.push({ fromPath, subs: sub, line: startLine });
        index.set(name, arr);
      }
    }
    return index;
  };
  for (const r of relations) {
    if (r.kind !== 'ffi' || !r.fromPath.endsWith('/__init__.py')) continue;
    const dir = r.fromPath.slice(0, -'/__init__.py'.length);
    const pkg = dir.split('/').at(-1)!;
    if (!/^\w+$/.test(pkg) || (initCounts.get(pkg) ?? 0) !== 1) continue;
    ffiImportIndex ??= buildFfiImportIndex();
    // Primera ocurrencia válida por archivo (equivalente al `break` previo).
    const linked = new Set<string>();
    for (const hit of ffiImportIndex.get(pkg) ?? []) {
      if (hit.fromPath.startsWith(dir + '/') || linked.has(hit.fromPath)) continue;
      const base = [dir, ...hit.subs].join('/');
      if (!known.has(base + '.py') && !known.has(base + '/__init__.py')) continue;
      links.push({ fromPath: hit.fromPath, toPath: r.fromPath, kind: 'import', line: hit.line });
      linked.add(hit.fromPath);
    }
  }
  return links;
}
