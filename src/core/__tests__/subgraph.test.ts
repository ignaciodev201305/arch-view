import { describe, expect, it } from 'vitest';
import type { ArchitectureGraph } from '../../types';
import { deriveSubgraph } from '../subgraph';

/** Grafo de prueba: dos grupos, un nodo sin grupo con ruta fuera de prefijo
 *  y un nodo sin ruta; aristas internas, de borde duplicadas y en sentido
 *  contrario, y una cadena para probar vecindad de 2 saltos. */
function testGraph(): ArchitectureGraph {
  return {
    explanation: 'Arquitectura de prueba para subgrafos.',
    groups: [
      { id: 'core', label: 'Core' },
      { id: 'ui', label: 'UI' },
    ],
    nodes: [
      { id: 'a', label: 'A', groupId: 'core', shape: 'box', path: 'src/core/a.ts', summary: 'a' },
      { id: 'b', label: 'B', groupId: 'core', shape: 'box', path: 'src/core/b.ts', summary: 'b' },
      { id: 'c', label: 'C', groupId: 'ui', shape: 'box', path: 'src/ui/c.ts', summary: 'c' },
      { id: 'd', label: 'D', groupId: null, shape: 'box', path: 'src/corex/d.ts', summary: 'd' },
      { id: 'e', label: 'E', groupId: null, shape: 'box', path: null, summary: 'e' },
    ],
    edges: [
      { from: 'a', to: 'b', label: 'int', style: 'solid', evidencePath: 'src/core/a.ts' },
      { from: 'b', to: 'c', label: 'x1', style: 'solid', evidencePath: 'src/core/b.ts' },
      { from: 'b', to: 'c', label: 'x2', style: 'dashed', evidencePath: null },
      { from: 'c', to: 'b', label: 'back', style: 'solid', evidencePath: 'src/ui/c.ts' },
      { from: 'a', to: 'd', label: 'out', style: 'solid', evidencePath: 'src/core/a.ts' },
      { from: 'c', to: 'e', label: 'chain', style: 'solid', evidencePath: null },
    ],
  };
}

describe('deriveSubgraph por grupo', () => {
  it('filtra nodos, grupos y aristas internas, y colapsa los bordes con conteo', () => {
    const graph = testGraph();
    const { graph: derived, boundaryEdges } = deriveSubgraph(graph, { groupId: 'core' });

    expect(derived.nodes.map((n) => n.id)).toEqual(['a', 'b']);
    expect(derived.groups).toEqual([{ id: 'core', label: 'Core' }]);
    expect(derived.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['a->b']);
    // b->c aparece dos veces (distinta label) y c->b es el par inverso: separado.
    expect(boundaryEdges).toEqual([
      { from: 'b', to: 'c', count: 2 },
      { from: 'c', to: 'b', count: 1 },
      { from: 'a', to: 'd', count: 1 },
    ]);
    expect(derived.explanation).toContain('Arquitectura de prueba para subgrafos.');
    expect(derived.explanation).toContain('Vista derivada: grupo "Core"');
  });

  it('un grupo inexistente devuelve grafo vacío explicativo, no error', () => {
    const { graph: derived, boundaryEdges } = deriveSubgraph(testGraph(), { groupId: 'nope' });
    expect(derived.nodes).toEqual([]);
    expect(derived.edges).toEqual([]);
    expect(derived.groups).toEqual([]);
    expect(derived.explanation).toContain('No se pudo derivar la vista');
    expect(boundaryEdges).toEqual([]);
  });
});

describe('deriveSubgraph por prefijo de ruta', () => {
  it('coincide por segmento completo: src/core no incluye src/corex', () => {
    const { graph: derived } = deriveSubgraph(testGraph(), { pathPrefix: 'src/core' });
    expect(derived.nodes.map((n) => n.id)).toEqual(['a', 'b']);
    expect(derived.explanation).toContain('carpeta "src/core"');
  });

  it('acepta prefijo con barra final y excluye nodos sin path', () => {
    const { graph: derived } = deriveSubgraph(testGraph(), { pathPrefix: 'src/' });
    expect(derived.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd']);
    // Todas las aristas quedan internas salvo la cadena hacia e (sin path).
    expect(derived.edges).toHaveLength(5);
  });

  it('prefijo vacío o sin coincidencias devuelve grafo vacío explicativo', () => {
    for (const pathPrefix of ['', 'nope']) {
      const { graph: derived, boundaryEdges } = deriveSubgraph(testGraph(), { pathPrefix });
      expect(derived.nodes).toEqual([]);
      expect(derived.explanation).toContain('No se pudo derivar la vista');
      expect(boundaryEdges).toEqual([]);
    }
  });
});

describe('deriveSubgraph por vecindad', () => {
  it('1 salto: nodo central más sus vecinos directos (adyacencia no dirigida)', () => {
    const { graph: derived, boundaryEdges } = deriveSubgraph(testGraph(), { nodeId: 'a', hops: 1 });
    // a se conecta con b (a->b) y d (a->d); c queda a 2 saltos vía b.
    expect(derived.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'd']);
    expect(derived.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['a->b', 'a->d']);
    expect(boundaryEdges).toEqual([
      { from: 'b', to: 'c', count: 2 },
      { from: 'c', to: 'b', count: 1 },
    ]);
    expect(derived.explanation).toContain('vecindad de "a" (1 saltos)');
  });

  it('2 saltos: suma los vecinos de los vecinos (c vía b)', () => {
    const { graph: derived, boundaryEdges } = deriveSubgraph(testGraph(), { nodeId: 'a', hops: 2 });
    expect(derived.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(derived.edges).toHaveLength(5);
    // e queda a 3 saltos de a: sigue siendo borde.
    expect(boundaryEdges).toEqual([{ from: 'c', to: 'e', count: 1 }]);
  });

  it('nodo inexistente devuelve grafo vacío explicativo', () => {
    const { graph: derived } = deriveSubgraph(testGraph(), { nodeId: 'zzz', hops: 1 });
    expect(derived.nodes).toEqual([]);
    expect(derived.explanation).toContain('No se pudo derivar la vista');
  });
});

describe('deriveSubgraph no muta el grafo original', () => {
  it('el grafo de entrada queda idéntico tras derivar varias vistas', () => {
    const graph = testGraph();
    const snapshot = JSON.stringify(graph);
    deriveSubgraph(graph, { groupId: 'core' });
    deriveSubgraph(graph, { pathPrefix: 'src' });
    deriveSubgraph(graph, { nodeId: 'a', hops: 2 });
    deriveSubgraph(graph, { groupId: 'nope' });
    expect(JSON.stringify(graph)).toBe(snapshot);
  });

  it('la nota de vista derivada también existe en inglés', () => {
    const { graph: derived } = deriveSubgraph(testGraph(), { nodeId: 'a', hops: 1 }, 'en');
    expect(derived.explanation).toContain('Derived view: neighborhood of "a" (1 hops)');
  });
});
