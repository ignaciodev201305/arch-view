import { describe, expect, it } from 'vitest';
import { buildSourceIndex, type DetectedRelation } from '../source-index';
import { runtimeLinks } from '../runtime-links';

/** Líneas 1-based de las directivas, dado un contenido ya construido. */
function directiveLines(content: string, needle: string): number[] {
  const lines: number[] = [];
  content.split('\n').forEach((line, i) => {
    if (line.includes(needle)) lines.push(i + 1);
  });
  return lines;
}

describe('security: indexación sin rescans cuadráticos', () => {
  it('buildSourceIndex con 20.000 imports en un TS de ~300KB es rápido y preciso', () => {
    const N = 20_000;
    let content = 'import "./a";\n'.repeat(N);
    const padLine = `// ${'x'.repeat(57)}\n`;
    while (content.length < 300_000) content += padLine;
    expect(content.length).toBeGreaterThanOrEqual(300_000);

    const files = { 'src/main.ts': content, 'src/a.ts': 'export const a = 1;\n' };
    const start = performance.now();
    const result = buildSourceIndex(files, Object.keys(files));
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(3000);
    const rels = result.relations.filter(
      (r) => r.fromPath === 'src/main.ts' && r.toPath === 'src/a.ts' && r.kind === 'import'
    );
    expect(rels).toHaveLength(N);
    expect(rels[0].line).toBe(1);
    expect(rels[N - 1].line).toBe(N);
    expect(rels[12_345].line).toBe(12_346);
  });

  it('wildcard Java y fallback C# con muchos allPaths son rápidos, precisos y acotados', () => {
    // --- Java: 50 directivas wildcard, 100 destinos posibles (tope 64) ---
    const JAVA_PAD_LINES = 20_000;
    const JAVA_DIRECTIVES = 50;
    let javaContent = '// padding\n'.repeat(JAVA_PAD_LINES);
    for (let i = 0; i < JAVA_DIRECTIVES; i++) javaContent += 'import com.example.*;\n';

    const javaPaths = ['src/App.java'];
    for (let i = 0; i < 100; i++) javaPaths.push(`com/example/F${String(i).padStart(3, '0')}.java`);
    for (let g = 0; g < 50; g++) {
      for (let h = 0; h < 100; h++) javaPaths.push(`filler/G${g}/N${h}.java`);
    }

    let start = performance.now();
    const javaResult = buildSourceIndex({ 'src/App.java': javaContent }, javaPaths);
    const javaElapsed = performance.now() - start;

    expect(javaElapsed).toBeLessThan(3000);
    const javaLines = directiveLines(javaContent, 'import com.example.*;');
    expect(javaLines).toHaveLength(JAVA_DIRECTIVES);
    const javaRels = javaResult.relations.filter((r) => r.fromPath === 'src/App.java');
    expect(javaRels).toHaveLength(JAVA_DIRECTIVES * 64);
    // Tope de 64 destinos por directiva: los 64 primeros en orden sorted.
    const expectedTargets = javaPaths.slice(1, 65);
    expect(javaRels.slice(0, 64).map((r) => r.toPath)).toEqual(expectedTargets);
    for (const [idx, line] of javaLines.entries()) {
      const atLine = javaRels.filter((r) => r.line === line);
      expect(atLine).toHaveLength(64);
      expect(atLine.every((r) => r.kind === 'import')).toBe(true);
      expect(javaRels[idx * 64].line).toBe(line);
    }

    // --- C#: 50 directivas using con fallback de carpeta, 100 destinos ---
    const CS_PAD_LINES = 20_000;
    const CS_DIRECTIVES = 50;
    let csContent = '// padding\n'.repeat(CS_PAD_LINES);
    for (let i = 0; i < CS_DIRECTIVES; i++) csContent += 'using Acme.Widgets;\n';

    const csPaths = ['src/Program.cs'];
    for (let i = 0; i < 100; i++) csPaths.push(`Acme/Widgets/W${String(i).padStart(3, '0')}.cs`);
    for (let g = 0; g < 50; g++) {
      for (let h = 0; h < 100; h++) csPaths.push(`filler/G${g}/N${h}.cs`);
    }

    start = performance.now();
    const csResult = buildSourceIndex({ 'src/Program.cs': csContent }, csPaths);
    const csElapsed = performance.now() - start;

    expect(csElapsed).toBeLessThan(3000);
    const csLines = directiveLines(csContent, 'using Acme.Widgets;');
    expect(csLines).toHaveLength(CS_DIRECTIVES);
    const csRels = csResult.relations.filter((r) => r.fromPath === 'src/Program.cs');
    expect(csRels).toHaveLength(CS_DIRECTIVES * 64);
    expect(csRels.slice(0, 64).map((r) => r.toPath)).toEqual(csPaths.slice(1, 65));
    for (const line of csLines) {
      expect(csRels.filter((r) => r.line === line)).toHaveLength(64);
    }
  });

  it('runtimeLinks con muchas relaciones ffi/spawn sobre archivos grandes es rápido', () => {
    const PKGS = 100;
    const paths: string[] = [];
    const relations: DetectedRelation[] = [];
    const files: Record<string, string> = {};

    for (let i = 0; i < PKGS; i++) {
      paths.push(`p${i}/__init__.py`, `p${i}/sub.py`);
      files[`p${i}/__init__.py`] = '# pkg\n';
      relations.push({ fromPath: `p${i}/__init__.py`, toPath: `p${i}/ext.rs`, kind: 'ffi' });
    }

    // Archivos Python grandes con imports `from pK.sub import …` dispersos.
    const PY_FILES = 24;
    const PY_LINES = 3000;
    for (let f = 0; f < PY_FILES; f++) {
      const lines = Array.from({ length: PY_LINES }, () => '# padding');
      lines[999] = `from p${f}.sub import helper`;
      lines[2999] = `from p${(f * 7 + 1) % PKGS}.sub import helper`;
      files[`app/f${f}.py`] = lines.join('\n') + '\n';
    }
    // Import en línea conocida + archivo dentro del paquete (debe ignorarse).
    const mainLines = Array.from({ length: 3000 }, () => '# padding');
    mainLines[1999] = 'from p0.sub import helper';
    files['app/main.py'] = mainLines.join('\n') + '\n';
    files['p0/inner.py'] = 'from p0.sub import helper\n';

    // Spawn: pyproject con 50 scripts y un .rs grande con muchos Command::new.
    const SCRIPTS = 50;
    let pyproject = '[project.scripts]\n';
    for (let i = 0; i < SCRIPTS; i++) {
      pyproject += `s${i} = "app.mod:main"\n`;
      relations.push({ fromPath: 'pyproject.toml', toPath: 'app/mod.py', kind: 'spawn', line: i + 2 });
    }
    files['pyproject.toml'] = pyproject;
    files['app/mod.py'] = 'def main():\n    pass\n';

    const RS_LINES = 20_000;
    const rsLines: string[] = [];
    const cmdLines: number[] = [];
    for (let l = 1; l <= RS_LINES; l++) {
      if (l === 7) {
        rsLines.push('fn launch() { Config { program: "uv".into(), args: ["run", "--quiet", "s1"] } }');
      } else if (l % 10 === 0) {
        rsLines.push(`    Command::new("s${(l / 10) % SCRIPTS}");`);
        cmdLines.push(l);
      } else {
        rsLines.push('    // padding');
      }
    }
    files['src/main.rs'] = rsLines.join('\n') + '\n';

    const start = performance.now();
    const links = runtimeLinks(files, paths, relations);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(3000);

    // FFI: link desde app/main.py a p0/__init__.py en la línea 2000.
    expect(links).toContainEqual({
      fromPath: 'app/main.py',
      toPath: 'p0/__init__.py',
      kind: 'import',
      line: 2000,
    });
    // El archivo dentro del directorio del paquete no genera link.
    expect(links.some((l) => l.fromPath === 'p0/inner.py')).toBe(false);
    // Cada archivo app/f*.py enlaza con sus paquetes en las líneas exactas.
    expect(links).toContainEqual({ fromPath: 'app/f0.py', toPath: 'p0/__init__.py', kind: 'import', line: 1000 });
    expect(links).toContainEqual({ fromPath: 'app/f0.py', toPath: 'p1/__init__.py', kind: 'import', line: 3000 });

    // Spawn: cada Command::new enlaza con la línea exacta del .rs.
    for (const l of [10, 5000, 20_000]) {
      expect(links).toContainEqual({
        fromPath: 'src/main.rs',
        toPath: 'app/mod.py',
        kind: 'spawn',
        line: l,
      });
    }
    // Config uv run literal en la línea 7.
    expect(links).toContainEqual({ fromPath: 'src/main.rs', toPath: 'app/mod.py', kind: 'spawn', line: 7 });
    expect(cmdLines.length).toBe(2000);
  });
});
