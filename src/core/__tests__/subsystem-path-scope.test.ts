import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry } from '../../types';
import {
  buildPathScopeContext,
  directoryOfPath,
  isPathUnderPrefix,
  pathWikiGroupId,
  selectFilesUnderPrefix,
} from '../path-scope';
import { generateSubsystemWiki } from '../mistral-client';

/**
 * Detalle LLM por carpeta: el alcance por prefijo limita todo el prompt
 * (focales, árbol, índice y excerpts) y el universo knownPaths fuerza que
 * las rutas del subgrafo resultante queden dentro del prefijo.
 * Transporte simulado vía el proxy `mistral_chat` mockeado; sin red.
 */

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const files: FileEntry[] = [
  { path: 'src', size: 0, isDir: true },
  { path: 'src/core', size: 0, isDir: true },
  { path: 'src/core/a.ts', size: 100, isDir: false },
  { path: 'src/core/b.ts', size: 100, isDir: false },
  { path: 'src/core/deep/c.ts', size: 100, isDir: false },
  { path: 'src/ui/x.ts', size: 100, isDir: false },
  { path: 'README.md', size: 100, isDir: false },
];

const contents: Record<string, string> = {
  'src/core/a.ts': "import { b } from './b';\nexport const a = b + 1;\n",
  'src/core/b.ts': 'export const b = 2;\n',
  'src/core/deep/c.ts': 'export const c = 3;\n',
};

const read = async (paths: string[]) =>
  Object.fromEntries(paths.filter((p) => p in contents).map((p) => [p, contents[p]]));

afterEach(() => invoke.mockReset());

describe('helpers de alcance por prefijo', () => {
  it('isPathUnderPrefix coincide por segmento completo', () => {
    expect(isPathUnderPrefix('src/core/a.ts', 'src/core')).toBe(true);
    expect(isPathUnderPrefix('src/core/deep/c.ts', 'src/core/')).toBe(true);
    expect(isPathUnderPrefix('src/core', 'src/core')).toBe(true);
    expect(isPathUnderPrefix('src/corex/d.ts', 'src/core')).toBe(false);
    expect(isPathUnderPrefix('src/ui/x.ts', 'src/core')).toBe(false);
    expect(isPathUnderPrefix('a.ts', '')).toBe(false);
  });

  it('selectFilesUnderPrefix excluye directorios y rutas fuera del prefijo', () => {
    const scoped = selectFilesUnderPrefix(files, 'src/core').map((f) => f.path);
    expect(scoped).toEqual(['src/core/a.ts', 'src/core/b.ts', 'src/core/deep/c.ts']);
  });

  it('directoryOfPath y pathWikiGroupId', () => {
    expect(directoryOfPath('src/core/a.ts')).toBe('src/core');
    expect(directoryOfPath('main.ts')).toBeNull();
    expect(pathWikiGroupId('src/core/')).toBe('path:src/core');
  });
});

describe('buildPathScopeContext + generateSubsystemWiki (transporte simulado)', () => {
  it('el prompt solo incluye rutas bajo el prefijo y el subgrafo queda dentro del alcance', async () => {
    const scope = await buildPathScopeContext({ files, prefix: 'src/core', read });
    expect(scope).not.toBeNull();
    expect(scope!.focusPaths).toEqual(['src/core/a.ts', 'src/core/b.ts', 'src/core/deep/c.ts']);
    expect([...scope!.knownPaths].sort()).toEqual([
      'src/core/a.ts',
      'src/core/b.ts',
      'src/core/deep/c.ts',
    ]);
    expect(scope!.treeText).toContain('src/core/a.ts');
    expect(scope!.treeText).not.toContain('src/ui/x.ts');
    expect(scope!.treeText).not.toContain('README.md');

    // Respuesta del modelo con rutas dentro y fuera del alcance.
    const llmGraph = {
      explanation: 'Subgrafo del alcance de carpeta solicitado.',
      groups: [{ id: 'core', label: 'Core' }],
      nodes: [
        { id: 'node_a', label: 'A', groupId: 'core', shape: 'box', path: 'src/core/a.ts', summary: 'Componente A del alcance.' },
        { id: 'node_x', label: 'X', groupId: 'core', shape: 'box', path: 'src/ui/x.ts', summary: 'Nodo fuera del alcance.' },
        { id: 'node_y', label: 'Y', groupId: null, shape: 'box', path: 'inventado.ts', summary: 'Nodo con ruta inventada.' },
      ],
      edges: [
        { from: 'node_a', to: 'node_x', label: 'usa', style: 'solid', evidencePath: 'src/core/a.ts' },
      ],
    };
    invoke.mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                markdown: '## Propósito\nDetalle de la carpeta.',
                graph: llmGraph,
              }),
            },
          },
        ],
      }),
    });

    const result = await generateSubsystemWiki({
      apiKey: '__TAURI_PROXY__',
      provider: 'mistral',
      model: 'test-model',
      projectName: 'demo',
      groupLabel: scope!.groupLabel,
      focusPaths: scope!.focusPaths,
      treeText: scope!.treeText,
      sourceFilesText: scope!.sourceFilesText,
      knownPaths: scope!.knownPaths,
    });

    // El prompt enviado solo contiene rutas del alcance.
    expect(invoke).toHaveBeenCalledTimes(1);
    const [command, args] = invoke.mock.calls[0] as [string, { body: { messages: Array<{ content: string }> } }];
    expect(command).toBe('mistral_chat');
    const userPrompt = args.body.messages[1].content;
    expect(userPrompt).toContain('src/core/a.ts');
    expect(userPrompt).toContain('src/core/b.ts');
    expect(userPrompt).toContain('src/core/deep/c.ts');
    expect(userPrompt).not.toContain('src/ui/x.ts');
    expect(userPrompt).not.toContain('README.md');

    // knownPaths limitado al alcance limpia las rutas fuera de él (quedan null).
    expect(result.graph.nodes.find((n) => n.id === 'node_a')?.path).toBe('src/core/a.ts');
    expect(result.graph.nodes.find((n) => n.id === 'node_x')?.path).toBeNull();
    expect(result.graph.nodes.find((n) => n.id === 'node_y')?.path).toBeNull();
    expect(
      result.graph.nodes.every((n) => n.path === null || n.path.startsWith('src/core/')),
    ).toBe(true);
  });

  it('devuelve null cuando no hay archivos bajo el prefijo', async () => {
    await expect(
      buildPathScopeContext({ files, prefix: 'nope', read }),
    ).resolves.toBeNull();
    await expect(
      buildPathScopeContext({ files, prefix: '', read }),
    ).resolves.toBeNull();
  });
});
