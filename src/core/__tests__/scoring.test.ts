import { describe, expect, it } from 'vitest';
import type { FileEntry } from '../../types';
import { filePathsOf, scoreFile, selectCandidatePathsForIndex, selectFilesForContext } from '../scoring';

function file(path: string): FileEntry {
  return { path, size: 100, isDir: false };
}

describe('scoring e índice de fuentes', () => {
  it('prioriza código Spring Boot dentro de paquetes profundos', () => {
    const base = 'src/main/java/cl/edu/delban10/alumnos';
    const sources = [
      `${base}/controllers/AlumnoController.java`,
      `${base}/services/AlumnoService.java`,
      `${base}/DelBan10Application.java`,
    ];
    const configs = ['src/main/resources/application.properties', 'src/main/resources/application.yml'];
    const manifest = 'pom.xml';
    const noise = ['mvnw', 'mvnw.cmd', '.mvn/wrapper/maven-wrapper.properties', 'target/classes/application.yml'];
    const files = [manifest, ...noise, ...sources, ...configs].map(file);

    for (const path of sources) {
      expect(scoreFile(file(path))).toBeGreaterThan(scoreFile(file(manifest)) * 4);
    }
    const candidates = selectCandidatePathsForIndex(files);
    expect(candidates.slice(0, sources.length)).toEqual(expect.arrayContaining(sources));
    expect(candidates).toHaveLength(sources.length + configs.length + 1);
    expect(candidates).toEqual(expect.arrayContaining([...configs, manifest]));
    expect(selectFilesForContext(files).listedPaths).toEqual([...sources, ...configs, manifest].sort());
  });

  it('incluye las entradas, el controlador y los manifiestos de .NET', () => {
    const base = 'src/Example.Api';
    const projectFiles = [
      `${base}/Program.cs`,
      `${base}/Startup.cs`,
      `${base}/Features/Users/Http/Controllers/UsersController.cs`,
      `${base}/Infrastructure/Data/Contexts/AppDbContext.cs`,
      `${base}/appsettings.json`,
      `${base}/Example.Api.csproj`,
      'Example.sln',
    ];
    const noise = [
      `${base}/bin/Debug/net8.0/appsettings.json`,
      `${base}/obj/Debug/net8.0/Example.AssemblyInfo.cs`,
      `${base}/Views/Main.Designer.cs`,
    ];

    const candidates = selectCandidatePathsForIndex([...noise, ...projectFiles].map(file));
    expect(candidates.slice(0, 5)).toEqual(expect.arrayContaining(projectFiles.slice(0, 5)));
    expect(candidates).toHaveLength(projectFiles.length);
    expect(candidates).toEqual(expect.arrayContaining(projectFiles));
  });

  it('prioriza las convenciones de Next.js App Router en rutas anidadas', () => {
    const base = 'src/app/(dashboard)/users/[id]';
    const sources = [
      `${base}/page.tsx`,
      `${base}/layout.tsx`,
      `${base}/actions.ts`,
      'src/app/api/users/[id]/route.ts',
      'src/middleware.ts',
    ];
    const config = 'next.config.mjs';
    const manifest = 'package.json';
    const candidates = selectCandidatePathsForIndex([manifest, config, ...sources, '.next/server/app/page.js'].map(file));

    expect(candidates.slice(0, -1)).toEqual(expect.arrayContaining([...sources, config]));
    expect(candidates.slice(-1)).toEqual([manifest]);
    expect(candidates).toHaveLength(sources.length + 2);
    expect(scoreFile(file(`src/app/(private)/${base.slice('src/app/'.length)}/page.tsx`)))
      .toBe(scoreFile(file('src/app/[id]/page.tsx')));
  });

  it.each([
    ['controller', 'controllers'], ['service', 'services'], ['model', 'models'],
    ['repository', 'repositories'], ['entity', 'entities'], ['route', 'routes'],
    ['handler', 'handlers'], ['middleware', 'middlewares'], ['component', 'components'],
    ['page', 'pages'], ['hook', 'hooks'], ['action', 'actions'], ['filter', 'filters'],
    ['mapper', 'mappers'], ['dto', 'dtos'], ['dao', 'daos'], ['hub', 'hubs'],
    ['config', 'configs'],
  ])('puntúa igual las carpetas %s y %s', (singular, plural) => {
    const score = scoreFile(file(`src/${singular}/Sample.cs`));
    expect(scoreFile(file(`src/${plural}/Sample.cs`))).toBe(score);
    expect(score).toBeGreaterThan(scoreFile(file('src/misc/Sample.cs')));
  });

  it('excluye wrappers de Gradle y lockfiles del índice y del contexto', () => {
    const noise = [
      'gradlew', 'gradlew.bat', 'gradle/wrapper/gradle-wrapper.properties',
      'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
      'Cargo.lock', 'go.sum', 'Gemfile.lock',
    ].map(file);
    expect(selectCandidatePathsForIndex(noise)).toEqual([]);
    expect(selectFilesForContext(noise).listedPaths).toEqual([]);
  });

  it('no excluye paquetes Java com/example/... pero sí directorios example/ en raíz', () => {
    const javaPkg = 'src/main/java/com/example/demo/controllers/AlumnoController.java';
    const rootExample = 'example/demo.ts';
    const nestedExamples = 'packages/ui/examples/Button.tsx';
    const files = [javaPkg, rootExample, nestedExamples].map(file);

    expect(selectCandidatePathsForIndex(files)).toEqual([javaPkg]);
    expect(selectFilesForContext(files).listedPaths).toEqual([javaPkg]);
  });
});

describe('selección de contexto en repositorios grandes', () => {
  it('prioriza fuentes y excluye artefactos E2E, benchmarks y empaquetado', () => {
    const noise = [
      'client-e2e/scenarios/config/config.py', 'scripts/benchmark_app_server_startup.py',
      'scripts/benchmark_app_server_multiplex.py', 'vibe-app-server.spec', 'fixtures/server.rs',
      'other/goldens/case.json', '.env', 'credential.ts',
    ];
    const files = [
      ...Array.from({ length: 6000 }, (_, i) => `client-e2e/goldens/case_${i}/request.json`),
      ...Array.from({ length: 2300 }, (_, i) => `a/pkg${i}/data.json`),
      ...noise, 'vibe/cli-rust/src/main.rs', 'vibe/app_server/server.py',
      'z/dispatch.rs', 'z/Cargo.toml', 'z/auth/controller.ts', 'z/store/database.ts',
      'z/logic/engine.rs', 'z/http/router.ts', 'z/subsystem/service.ts', 'z/app.ts',
      'z/state/handler.ts', 'z/other/index.ts', 'z/bootstrap.ts', 'z/component.ts',
    ].map(file);
    const result = selectFilesForContext(files, { 'z/dispatch.rs': 8 });
    expect(result.excerptPaths).toHaveLength(12);
    expect(result.treeText.length).toBeLessThanOrEqual(24000);
    expect(result.treeText).toContain('... (truncated)');
    expect(result.treeText).not.toContain('goldens/');
    for (const path of [...result.excerptPaths, ...result.referencePaths, 'z/dispatch.rs', 'z/Cargo.toml']) {
      expect(result.treeText.split('\n')).toContain('  ' + path);
    }
    const candidates = selectCandidatePathsForIndex(files);
    for (const path of noise) {
      expect(candidates).not.toContain(path);
      expect(result.listedPaths).not.toContain(path);
    }
  });
});

describe('filePathsOf (universo de archivos para tier y cobertura)', () => {
  it('excluye directorios y deduplica rutas', () => {
    const files: FileEntry[] = [
      { path: 'src', size: 0, isDir: true },
      { path: 'src/core', size: 0, isDir: true },
      file('src/a.ts'),
      file('src/b.ts'),
      file('src/a.ts'),
      { path: 'docs', size: 0, isDir: true },
      file('README.md'),
    ];
    const paths = filePathsOf(files);
    expect(paths.size).toBe(3);
    expect([...paths].sort()).toEqual(['README.md', 'src/a.ts', 'src/b.ts']);
  });
});
