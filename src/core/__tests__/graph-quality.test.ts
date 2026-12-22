import { describe, expect, it } from 'vitest';
import { architectureIndex, graphCoverage, graphQuality } from '../graph-quality';
import type { ArchitectureGraph } from '../../types';

describe('calidad de las relaciones', () => {
  it('cuenta componentes débiles y no usa bucles para ocultar nodos aislados', () => {
    const graph: ArchitectureGraph = {
      explanation: 'Ejemplo desconectado', groups: [],
      nodes: ['a', 'b', 'c', 'd'].map(id => ({ id, label: id, path: null, groupId: null, shape: 'box', summary: id })),
      edges: [
        { from: 'b', to: 'a', evidencePath: 'b.ts', label: '', style: 'solid' },
        { from: 'c', to: 'c', evidencePath: null, label: '', style: 'solid' },
      ],
    };
    expect(graphQuality(graph, 5)).toMatchObject({
      connectedComponents: 3, isolatedNodeCount: 2, isolatedRatio: 0.5, evidenceCoverage: 0.5,
      validEdgeCount: 2, droppedEdgeCount: 3, warnings: ['many_isolated', 'many_discarded', 'disconnected'],
    });
  });

  it('no divulga rutas fuera del árbol y conserva la procedencia y el límite del índice', () => {
    const refs = Array.from({ length: 800 }, (_, i) => ({
      fromPath: 'main.rs', toPath: 'pkg/' + i + '.rs', kind: 'import' as const, line: i + 1,
    }));
    const tree = ['main.rs', 'server.rs', ...refs.map(r => r.toPath)].map(p => '  ' + p).join('\n');
    const { relations, indexText } = architectureIndex([
      ...refs,
      { fromPath: 'main.rs', toPath: 'hidden.rs', kind: 'module' },
      { fromPath: 'main.rs', toPath: 'server.rs', kind: 'call', line: 173 },
    ], tree, ['main.rs', 'server.rs']);
    expect(indexText.startsWith('main.rs:173 --call--> server.rs')).toBe(true);
    expect(indexText.length).toBeLessThanOrEqual(9000);
    expect(indexText).not.toContain('hidden.rs');
    expect(relations.length).toBe(indexText.trim().split('\n').length);
  });
});

describe('cobertura de archivos del grafo', () => {
  const known = new Set(['src/a.ts', 'src/b.ts', 'src/core/c.ts', 'docs/guia.md', 'main.ts']);

  it('sin nodos con path no cubre nada y agrupa las faltantes por primer segmento', () => {
    const graph: ArchitectureGraph = {
      explanation: 'Grafo sin rutas asociadas',
      groups: [],
      nodes: [
        { id: 'a', label: 'A', groupId: null, shape: 'box', path: null, summary: 'a' },
      ],
      edges: [],
    };
    const report = graphCoverage(graph, known);
    expect(report.coveredPaths).toEqual([]);
    expect(report.knownCount).toBe(5);
    expect(report.coverageRatio).toBe(0);
    expect(report.missingPaths).toEqual({
      src: ['src/a.ts', 'src/b.ts', 'src/core/c.ts'],
      docs: ['docs/guia.md'],
      'main.ts': ['main.ts'],
    });
  });

  it('solo cuenta rutas de nodos dentro de knownPaths, sin duplicados', () => {
    const graph: ArchitectureGraph = {
      explanation: 'Grafo con cobertura parcial',
      groups: [],
      nodes: [
        { id: 'a', label: 'A', groupId: null, shape: 'box', path: 'src/a.ts', summary: 'a' },
        { id: 'a2', label: 'A2', groupId: null, shape: 'box', path: 'src/a.ts', summary: 'a2' },
        { id: 'x', label: 'X', groupId: null, shape: 'box', path: 'inventado.ts', summary: 'x' },
        { id: 'n', label: 'N', groupId: null, shape: 'box', path: null, summary: 'n' },
      ],
      edges: [],
    };
    const report = graphCoverage(graph, known);
    expect(report.coveredPaths).toEqual(['src/a.ts']);
    expect(report.knownCount).toBe(5);
    expect(report.coverageRatio).toBe(1 / 5);
    expect(report.missingPaths.src).toEqual(['src/b.ts', 'src/core/c.ts']);
    expect(report.missingPaths['inventado.ts']).toBeUndefined();
    expect(Object.values(report.missingPaths).flat()).toHaveLength(4);
  });

  it('un grafo legacy sin quality sigue tipando y cargando', () => {
    // Los grafos cacheados antes de este campo no tienen quality: son válidos.
    const legacyJson = JSON.stringify({
      explanation: 'Grafo legacy cacheado',
      groups: [],
      nodes: [
        { id: 'a', label: 'A', groupId: null, shape: 'box', path: 'src/a.ts', summary: 'a' },
      ],
      edges: [],
    });
    const loaded = JSON.parse(legacyJson) as ArchitectureGraph;
    expect(loaded.quality).toBeUndefined();
    expect(loaded.nodes).toHaveLength(1);
    // La cobertura también se puede calcular sobre grafos legacy.
    expect(graphCoverage(loaded, known).coveredPaths).toEqual(['src/a.ts']);
  });
});
