import { describe, expect, it } from 'vitest';
import { graphQuality, restoreConnections } from '../graph-quality';
import type { DetectedRelation } from '../source-index';
import type { ArchitectureGraph, DiagramEdge, DiagramNode } from '../../types';

const node = (id: string, path: string | null = `${id}.ts`): DiagramNode => ({
  id, label: id, path, groupId: null, shape: 'box', summary: id,
});

const edge = (from: string, to: string, evidencePath: string | null = `${from}.ts`): DiagramEdge => ({
  from, to, label: '', style: 'solid', evidencePath,
});

const graphOf = (nodes: DiagramNode[], edges: DiagramEdge[]): ArchitectureGraph => ({
  explanation: 'test', groups: [], nodes, edges,
});

const rel = (fromPath: string, toPath: string, kind: DetectedRelation['kind'] = 'import'): DetectedRelation => ({
  fromPath, toPath, kind,
});

/** Aristas que restoreConnections añadió, como "from->to@evidencePath", ordenadas. */
const added = (before: ArchitectureGraph, after: ArchitectureGraph): string[] =>
  after.edges
    .filter(e => !before.edges.some(b => b.from === e.from && b.to === e.to))
    .map(e => `${e.from}->${e.to}@${e.evidencePath}`)
    .sort();

describe('graphQuality: warning disconnected', () => {
  it('incluye disconnected cuando hay más de un componente débil en un grafo con al menos dos nodos', () => {
    const g = graphOf(['a', 'b', 'c', 'd'].map(id => node(id)), [edge('a', 'b'), edge('c', 'd')]);
    const report = graphQuality(g);
    expect(report.connectedComponents).toBe(2);
    expect(report.warnings).toContain('disconnected');
  });

  it('también lo incluye cuando además hay nodos aislados', () => {
    // Componentes {a,b}, {c}, {d}: más de un componente débil en un grafo de 4 nodos.
    const g = graphOf(['a', 'b', 'c', 'd'].map(id => node(id)), [edge('a', 'b')]);
    expect(graphQuality(g).connectedComponents).toBe(3);
    expect(graphQuality(g).warnings).toContain('disconnected');
  });

  it('no lo incluye en un grafo conexo ni con menos de dos nodos', () => {
    const connected = graphOf(['a', 'b', 'c'].map(id => node(id)), [edge('a', 'b'), edge('b', 'c')]);
    expect(graphQuality(connected).connectedComponents).toBe(1);
    expect(graphQuality(connected).warnings).not.toContain('disconnected');
    expect(graphQuality(graphOf([node('a')], [])).warnings).not.toContain('disconnected');
    expect(graphQuality(graphOf([], [])).warnings).not.toContain('disconnected');
  });
});

describe('restoreConnections', () => {
  it('une islas por imports verificados sin dejar nodos huérfanos', () => {
    const g = graphOf(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(id => node(id)),
      [edge('a', 'b'), edge('c', 'd'), edge('e', 'f')],
    );
    const restored = restoreConnections(g, [rel('a.ts', 'c.ts'), rel('c.ts', 'e.ts')], 10);
    // Cada arista añadida respalda un import detectado y lleva su evidencia (fromPath).
    expect(added(g, restored)).toEqual(['a->c@a.ts', 'c->e@c.ts']);
    const report = graphQuality(restored);
    expect(report.connectedComponents).toBe(1);
    expect(report.isolatedNodeCount).toBe(0);
    expect(report.warnings).not.toContain('disconnected');
  });

  it('no duplica pares dirigidos que ya existen', () => {
    const g = graphOf(
      ['a', 'b', 'c', 'd'].map(id => node(id)),
      [edge('a', 'b'), edge('c', 'd')],
    );
    const restored = restoreConnections(g, [rel('a.ts', 'b.ts'), rel('b.ts', 'c.ts')], 10);
    expect(restored.edges).toHaveLength(3);
    expect(restored.edges.filter(e => e.from === 'a' && e.to === 'b')).toHaveLength(1);
    expect(added(g, restored)).toEqual(['b->c@b.ts']);
  });

  it('no inventa relaciones indirectas: solo aristas respaldadas por una relación detectada', () => {
    const g = graphOf(['a', 'b', 'c'].map(id => node(id)), []);
    const restored = restoreConnections(g, [rel('a.ts', 'b.ts'), rel('b.ts', 'c.ts')], 10);
    // a->b->c conecta la cadena, pero a->c sería una relación indirecta inventada.
    expect(added(g, restored)).toEqual(['a->b@a.ts', 'b->c@b.ts']);
    expect(restored.edges.some(e => e.from === 'a' && e.to === 'c')).toBe(false);
    expect(graphQuality(restored).connectedComponents).toBe(1);
  });

  it('excluye rutas ambiguas, rutas sin nodo en el grafo y bucles', () => {
    const g = graphOf(
      [node('a', 'a.ts'), node('b', 'b.ts'), node('x1', 'dup.ts'), node('x2', 'dup.ts'), node('y', 'y.ts')],
      [],
    );
    const restored = restoreConnections(g, [
      rel('dup.ts', 'y.ts'),   // ambigua: dup.ts resuelve a dos nodos
      rel('a.ts', 'dup.ts'),   // ambigua en el destino
      rel('ghost.ts', 'a.ts'), // origen que no existe en el grafo
      rel('a.ts', 'a.ts'),     // bucle
      rel('a.ts', 'b.ts'),     // única relación usable
    ], 10);
    expect(added(g, restored)).toEqual(['a->b@a.ts']);
    expect(restored.edges.some(e => e.from === e.to)).toBe(false);
  });

  it('respeta maxEdges como techo total priorizando puentes entre componentes', () => {
    const g = graphOf(
      ['a', 'b', 'c', 'd'].map(id => node(id)),
      [edge('a', 'b'), edge('c', 'd')],
    );
    const relations = [
      rel('b.ts', 'a.ts'), // par dirigido nuevo pero dentro del mismo componente
      rel('b.ts', 'c.ts'), // puente entre {a,b} y {c,d}
      rel('a.ts', 'd.ts'), // otro puente entre los mismos componentes
    ];
    // Con 2 aristas existentes y maxEdges 3 solo cabe una: debe ser un puente, no b->a.
    const tight = restoreConnections(g, relations, 3);
    expect(tight.edges.length).toBeLessThanOrEqual(3);
    const summary = added(g, tight);
    expect(summary).toHaveLength(1);
    expect(['b->c@b.ts', 'a->d@a.ts']).toContain(summary[0]);
    // Si ya se alcanzó maxEdges no añade nada.
    expect(restoreConnections(g, relations, 2).edges).toHaveLength(2);
    // Con presupuesto suficiente completa también las relaciones intra-componente.
    expect(added(g, restoreConnections(g, relations, 10))).toEqual([
      'a->d@a.ts', 'b->a@b.ts', 'b->c@b.ts',
    ]);
  });

  it('no altera el grafo ni las relaciones de entrada', () => {
    const g = graphOf(['a', 'b', 'c'].map(id => node(id)), [edge('a', 'b')]);
    const relations = [rel('b.ts', 'c.ts')];
    const graphSnapshot = structuredClone(g);
    const relationsSnapshot = structuredClone(relations);
    const restored = restoreConnections(g, relations, 10);
    expect(g).toEqual(graphSnapshot);
    expect(relations).toEqual(relationsSnapshot);
    expect(restored).not.toBe(g);
    expect(restored.edges).not.toBe(g.edges);
    expect(added(g, restored)).toEqual(['b->c@b.ts']);
  });

  it('caso pequeño: 25 nodos con 5 aislados quedan conexos sin superar maxEdges', () => {
    const nodes = Array.from({ length: 25 }, (_, i) => node(`n${i}`, `src/n${i}.ts`));
    const edges = [
      ...Array.from({ length: 9 }, (_, i) => edge(`n${i}`, `n${i + 1}`, `src/n${i}.ts`)),
      ...Array.from({ length: 9 }, (_, i) => edge(`n${10 + i}`, `n${11 + i}`, `src/n${10 + i}.ts`)),
    ];
    const g = graphOf(nodes, edges);
    const relations = [
      rel('src/n9.ts', 'src/n10.ts'),
      ...Array.from({ length: 5 }, (_, i) => rel('src/n0.ts', `src/n${20 + i}.ts`)),
    ];
    // Antes: dos islas de 10 nodos y 5 aislados (n20..n24).
    expect(graphQuality(g).warnings).toContain('disconnected');
    const restored = restoreConnections(g, relations, 24);
    const report = graphQuality(restored);
    expect(restored.nodes).toHaveLength(25);
    expect(report.connectedComponents).toBe(1);
    expect(report.isolatedNodeCount).toBe(0);
    expect(report.warnings).not.toContain('disconnected');
    expect(restored.edges).toHaveLength(edges.length + 6);
    // El techo manda: con maxEdges 20 solo caben 2 aristas nuevas.
    const capped = restoreConnections(g, relations, 20);
    expect(capped.edges).toHaveLength(20);
    expect(graphQuality(capped).connectedComponents).toBeGreaterThan(1);
    // La entrada no se tocó.
    expect(g.edges).toHaveLength(18);
  });
});
