import { describe, expect, it, vi } from 'vitest';
import type { ArchitectureGraph, FileEntry } from '../../types';
import { addBridges, enrichLocalGraph } from '../graph-bridges';
import { graphQuality } from '../graph-quality';
import { validateAndCleanGraph } from '../graph-schema';

const graph: ArchitectureGraph = {
  explanation: 'Dos módulos independientes', groups: [{id: 'src', label: 'Fuente'}],
  nodes: ['a','b'].map(id => ({id, path: 'src/' + id + '.ts', summary: id, label: id, shape: 'box', groupId: 'src'})),
  edges: [],
};
const relation = (a: string, b: string) => ({ fromPath: 'src/' + a + '.ts', toPath: 'src/' + b + '.ts', kind: 'import' as const });
const paths = new Set(['src/a.ts','src/b.ts','src/index.ts','src/c.ts','src/d.ts']);

describe('recuperación de módulos intermedios', () => {
  it('elige el camino más corto, conserva la dirección y no inventa una llamada directa', () => {
    const links = [relation('a','c'), relation('c','d'), relation('d','b'), relation('a','index'), relation('b','index')];
    const out = addBridges(graph, links, paths);
    expect(out.nodes.slice(2)).toMatchObject([{ path: 'src/index.ts', groupId: 'src' }]);
    expect(out.edges.map(e => [e.from, e.to])).toEqual([['a','bridge_2'],['b','bridge_2']]);
    expect(graphQuality(out).connectedComponents).toBe(1);
    expect(validateAndCleanGraph(out, paths).ok).toBe(true);
    expect(addBridges(out, links, paths)).toEqual(out);
    expect(graph.nodes).toHaveLength(2);
  });

  it('no usa archivos omitidos ni completa caminos parciales', () => {
    const links = [relation('a','hidden'), relation('hidden','b'), relation('a','c')];
    expect(addBridges(graph, links, paths)).toEqual(graph);
  });

  it('respeta el límite de nodos incluso con intermediarios válidos', () => {
    const nodes = Array.from({length: 58}, (_, i) => ({...graph.nodes[0], id: 'extra_' + i, path: null}));
    const full = {...graph, nodes: [...graph.nodes,...nodes]};
    expect(addBridges(full, [relation('a','c'),relation('c','b')], paths)).toEqual(full);
  });

  it('usa archivos locales del escaneo, sin leer rutas privadas ni volver a leer un grafo conectado', async () => {
    const entries = [...paths, '.env','src/tests/index.ts'].map(path => ({path, size: 30, isDir:false} as FileEntry));
    const read = vi.fn(async (_paths: string[]) => ({
      'src/a.ts': "import './index';", 'src/index.ts': "export * from './b';", 'src/b.ts': 'export const b = 1;',
    }));
    const out = await enrichLocalGraph(graph, entries, read);
    expect(read.mock.calls[0][0]).toEqual(['src/a.ts','src/b.ts','src/index.ts']);
    expect(graphQuality(out).connectedComponents).toBe(1);
    await enrichLocalGraph(out, entries, read);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

it('dos comandos declarados juntos no forman un puente de ejecución', () => {
  const manifest = 'pyproject.toml';
  const links = graph.nodes.map(n => ({fromPath: manifest, toPath: n.path!, kind: 'spawn' as const}));
  expect(addBridges(graph, links, new Set([...paths, manifest]))).toEqual(graph);
});
