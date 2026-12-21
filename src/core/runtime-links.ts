import { maskRustSource, pythonLogicalLines, type DetectedRelation } from './source-index';

/** Vincular un comando literal a un script resuelto. Una declaración de
 * pyproject por sí sola no prueba que otro componente lo ejecute. */
export function runtimeLinks(files: Record<string, string>, paths: string[], relations: DetectedRelation[]) {
  const links: DetectedRelation[] = [];
  const scripts = new Map<string, string | null>();
  for (const r of relations) {
    if (r.kind !== 'spawn' || !r.line || !r.fromPath.endsWith('pyproject.toml')) continue;
    const declaration = files[r.fromPath]?.split('\n')[r.line - 1];
    const name = declaration?.match(/^\s*["']?([\w.-]+)["']?\s*=\s*["']/)?.[1];
    if (name) scripts.set(name, scripts.has(name) ? null : r.toPath);
  }
  if (scripts.size) for (const [fromPath, code] of Object.entries(files)) {
    if (!fromPath.endsWith('.rs')) continue;
    const masked = maskRustSource(code);
    const record = (name: string, offset: number) => {
      const toPath = scripts.get(name);
      if (toPath) links.push({ fromPath, toPath, kind: 'spawn', line: code.slice(0, offset).split('\n').length });
    };
    for (const match of code.matchAll(/\bCommand::new\(\s*"([\w.-]+)"\s*\)/g)) {
      if (masked.startsWith('Command::new', match.index)) record(match[1], match.index);
    }
    // Configuraciones de lanzamiento literales con uv run y argumentos
    // opcionales antes del script. Descartar comandos calculados o ambiguos.
    for (const m of code.matchAll(/\bprogram:\s*"uv"(?:\.into\(\))?,\s*args:\s*\[\s*"run",([^\]]{0,512})\]/g)) {
      if (!masked.startsWith('program:', m.index) || !/\b(?:spawn|launch)\s*\(/.test(masked)) continue;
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
  for (const r of relations) {
    if (r.kind !== 'ffi' || !r.fromPath.endsWith('/__init__.py')) continue;
    const dir = r.fromPath.slice(0, -'/__init__.py'.length);
    const pkg = dir.split('/').at(-1)!;
    if (!/^\w+$/.test(pkg) || paths.filter(p => p === pkg + '/__init__.py' || p.endsWith('/' + pkg + '/__init__.py')).length !== 1) continue;
    for (const [fromPath, code] of Object.entries(files)) {
      if (!fromPath.endsWith('.py') || fromPath.startsWith(dir + '/')) continue;
      for (const { text, startLine } of pythonLogicalLines(code)) {
        const m = /^from\s+([\w.]+)\s+import\s+/.exec(text);
        if (!m) continue;
        const [name, ...sub] = m[1].split('.');
        if (name !== pkg || !sub.length) continue;
        const base = [dir, ...sub].join('/');
        if (!known.has(base + '.py') && !known.has(base + '/__init__.py')) continue;
        links.push({ fromPath, toPath: r.fromPath, kind: 'import', line: startLine });
        break;
      }
    }
  }
  return links;
}
