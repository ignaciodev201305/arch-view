import { describe, expect, it } from 'vitest';
import { architectureIndex, graphQuality } from '../graph-quality';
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
