import { describe, expect, it } from 'vitest';
import type { ArchitectureGraph, DiagramEdge, DiagramNode } from '../../types';
import {
  analyzeArchitectureHealth,
  GOD_MODULE_DEGREE_THRESHOLD,
} from '../arch-health';

function node(id: string, label = id): DiagramNode {
  return {
    id,
    label,
    groupId: null,
    shape: 'box',
    path: null,
    summary: `Resumen de ${label}.`,
  };
}

function edge(from: string, to: string): DiagramEdge {
  return { from, to, label: '', style: 'solid', evidencePath: null };
}

function graph(nodes: string[], edges: Array<[string, string]>): ArchitectureGraph {
  return {
    explanation: 'Grafo de prueba para el diagnóstico de salud.',
    groups: [],
    nodes: nodes.map((id) => node(id)),
    edges: edges.map(([from, to]) => edge(from, to)),
  };
}

/** Hub con `fanOut` salidas y `fanIn` entradas hacia vecinos hoja. */
function hubGraph(fanOut: number, fanIn: number): ArchitectureGraph {
  const outs = Array.from({ length: fanOut }, (_, i) => `out_${i}`);
  const ins = Array.from({ length: fanIn }, (_, i) => `in_${i}`);
  return graph(
    ['hub', ...outs, ...ins],
    [
      ...outs.map((id): [string, string] => ['hub', id]),
      ...ins.map((id): [string, string] => [id, 'hub']),
    ],
  );
}

describe('analyzeArchitectureHealth', () => {
  it('devuelve un informe vacío y sano para un grafo vacío', () => {
    const report = analyzeArchitectureHealth(graph([], []));

    expect(report.isHealthy).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.cycles).toEqual([]);
    expect(report.godModules).toEqual([]);
    expect(report.orphans).toEqual([]);
    expect(report.metrics).toEqual([]);
    expect(report.cycleEdges).toEqual([]);
    expect(report.counts).toEqual({ cycles: 0, godModules: 0, orphans: 0, total: 0 });
  });

  it('no marca hallazgos en una cadena sana a -> b -> c', () => {
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]),
    );

    expect(report.isHealthy).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.metrics).toEqual([
      { nodeId: 'a', label: 'a', fanIn: 0, fanOut: 1, degree: 1 },
      { nodeId: 'b', label: 'b', fanIn: 1, fanOut: 1, degree: 2 },
      { nodeId: 'c', label: 'c', fanIn: 1, fanOut: 0, degree: 1 },
    ]);
  });

  it('no confunde un diamante DAG con un ciclo', () => {
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]),
    );

    expect(report.cycles).toEqual([]);
    expect(report.isHealthy).toBe(true);
  });

  it('detecta un ciclo de tres nodos y sus aristas internas', () => {
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 'c', 'd'], [['a', 'b'], ['b', 'c'], ['c', 'a'], ['d', 'a']]),
    );

    expect(report.counts.cycles).toBe(1);
    expect(report.cycles).toEqual([
      { kind: 'cycle', id: 'cycle:a,b,c', nodeIds: ['a', 'b', 'c'] },
    ]);
    expect(report.cycleNodeIds).toEqual(['a', 'b', 'c']);
    expect(report.cycleEdges).toEqual([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
      { from: 'c', to: 'a' },
    ]);
    // d solo entra al ciclo: no forma parte de él ni es huérfano.
    expect(report.orphanNodeIds).toEqual([]);
    expect(report.isHealthy).toBe(false);
  });

  it('detecta un auto-bucle como ciclo de un nodo, sin marcarlo huérfano', () => {
    const report = analyzeArchitectureHealth(graph(['a', 'b'], [['a', 'a'], ['a', 'b']]));

    expect(report.cycles).toEqual([{ kind: 'cycle', id: 'cycle:a', nodeIds: ['a'] }]);
    expect(report.cycleEdges).toEqual([{ from: 'a', to: 'a' }]);
    expect(report.orphanNodeIds).toEqual([]);
    expect(report.metrics.find((m) => m.nodeId === 'a')).toEqual({
      nodeId: 'a',
      label: 'a',
      fanIn: 1,
      fanOut: 2,
      degree: 3,
    });
  });

  it('agrupa en una sola SCC los ciclos que comparten un nodo', () => {
    // a <-> b y b <-> c: los tres nodos son mutuamente alcanzables.
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'a'], ['b', 'c'], ['c', 'b']]),
    );

    expect(report.cycles).toHaveLength(1);
    expect(report.cycles[0].nodeIds).toEqual(['a', 'b', 'c']);
  });

  it('ordena ciclos disjuntos por su primer nodo, sin depender del orden de entrada', () => {
    const report = analyzeArchitectureHealth(
      graph(['x', 'y', 'a', 'b'], [['x', 'y'], ['y', 'x'], ['a', 'b'], ['b', 'a']]),
    );

    expect(report.cycles.map((cycle) => cycle.nodeIds)).toEqual([
      ['a', 'b'],
      ['x', 'y'],
    ]);
    expect(report.findings.map((finding) => finding.id)).toEqual([
      'cycle:a,b',
      'cycle:x,y',
    ]);
  });

  it('marca god modules en el umbral por defecto (grado >= 6) y no por debajo', () => {
    expect(GOD_MODULE_DEGREE_THRESHOLD).toBe(6);

    const atThreshold = analyzeArchitectureHealth(hubGraph(3, 3));
    expect(atThreshold.godModules).toEqual([
      {
        kind: 'god-module',
        id: 'god-module:hub',
        nodeId: 'hub',
        label: 'hub',
        fanIn: 3,
        fanOut: 3,
        degree: 6,
      },
    ]);
    expect(atThreshold.godModuleNodeIds).toEqual(['hub']);

    const below = analyzeArchitectureHealth(hubGraph(3, 2));
    expect(below.godModules).toEqual([]);
    expect(below.godModuleNodeIds).toEqual([]);
  });

  it('respeta un umbral personalizado y ordena god modules por grado descendente', () => {
    const custom = analyzeArchitectureHealth(hubGraph(2, 2), {
      godModuleDegreeThreshold: 4,
    });
    expect(custom.godModuleNodeIds).toEqual(['hub']);

    const strict = analyzeArchitectureHealth(hubGraph(3, 3), {
      godModuleDegreeThreshold: 7,
    });
    expect(strict.godModules).toEqual([]);

    // Dos hubs: el de mayor grado va primero aunque su id sea posterior.
    // aaa: 5 entradas + 1 salida = 6; zzz: 5 entradas + 2 salidas = 7.
    const twoHubs = graph(
      ['aaa', 'zzz', 's1', 's2', 's3', 's4', 's5', 't1', 't2', 't3', 't4', 'u1', 'u2'],
      [
        ['s1', 'aaa'], ['s2', 'aaa'], ['s3', 'aaa'], ['s4', 'aaa'], ['s5', 'aaa'],
        ['aaa', 'zzz'],
        ['t1', 'zzz'], ['t2', 'zzz'], ['t3', 'zzz'], ['t4', 'zzz'],
        ['zzz', 'u1'], ['zzz', 'u2'],
      ],
    );
    const report = analyzeArchitectureHealth(twoHubs);
    expect(report.godModules.map((god) => god.nodeId)).toEqual(['zzz', 'aaa']);
    expect(report.godModules.map((god) => god.degree)).toEqual([7, 6]);
    expect(report.godModuleNodeIds).toEqual(['aaa', 'zzz']);
  });

  it('sustituye umbrales inválidos por el predeterminado', () => {
    for (const threshold of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      const report = analyzeArchitectureHealth(hubGraph(3, 2), {
        godModuleDegreeThreshold: threshold,
      });
      expect(report.godModules).toEqual([]);
    }
  });

  it('detecta huérfanos aislados y no nodos con una sola dirección', () => {
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 'c', 'solo'], [['a', 'b'], ['c', 'a']]),
    );

    expect(report.orphans).toEqual([
      { kind: 'orphan', id: 'orphan:solo', nodeId: 'solo', label: 'solo' },
    ]);
    expect(report.orphanNodeIds).toEqual(['solo']);
    expect(report.counts).toEqual({ cycles: 0, godModules: 0, orphans: 1, total: 1 });
  });

  it('un nodo puede ser ciclo y god module a la vez; se cuentan ambos hallazgos', () => {
    // b está en el ciclo a <-> b y además concentra 5 aristas extra (grado 7).
    const report = analyzeArchitectureHealth(
      graph(['a', 'b', 's1', 's2', 's3', 't1', 't2'], [
        ['a', 'b'], ['b', 'a'],
        ['s1', 'b'], ['s2', 'b'], ['s3', 'b'],
        ['b', 't1'], ['b', 't2'],
      ]),
    );

    expect(report.cycleNodeIds).toContain('b');
    expect(report.godModuleNodeIds).toEqual(['b']);
    expect(report.findings.map((finding) => finding.kind)).toEqual(['cycle', 'god-module']);
    expect(report.counts).toEqual({ cycles: 1, godModules: 1, orphans: 0, total: 2 });
  });

  it('es determinista ante reordenaciones y no muta el grafo de entrada', () => {
    const base = graph(
      ['a', 'b', 'c', 'hub', 'o1', 'o2', 'solo'],
      [
        ['a', 'b'], ['b', 'c'], ['c', 'a'],
        ['a', 'hub'], ['solo', 'hub'],
        ['o1', 'hub'], ['o2', 'hub'],
        ['hub', 'o1'], ['hub', 'o2'], ['hub', 'solo'],
      ],
    );
    const shuffled: ArchitectureGraph = {
      ...base,
      nodes: [...base.nodes].reverse(),
      edges: [...base.edges].reverse(),
    };
    const snapshot = JSON.stringify(base);

    const first = analyzeArchitectureHealth(base);
    const second = analyzeArchitectureHealth(shuffled);

    expect(second).toEqual(first);
    expect(JSON.stringify(base)).toBe(snapshot);
  });

  it('ignora aristas con extremos inexistentes y deduplica nodos repetidos', () => {
    const withGhosts: ArchitectureGraph = {
      ...graph(['a', 'b'], [['a', 'b']]),
      edges: [edge('ghost', 'a'), edge('a', 'ghost'), edge('a', 'b')],
    };
    const report = analyzeArchitectureHealth(withGhosts);
    expect(report.metrics).toEqual([
      { nodeId: 'a', label: 'a', fanIn: 0, fanOut: 1, degree: 1 },
      { nodeId: 'b', label: 'b', fanIn: 1, fanOut: 0, degree: 1 },
    ]);
    expect(report.isHealthy).toBe(true);

    const duplicated: ArchitectureGraph = {
      explanation: 'Grafo con un nodo duplicado a propósito.',
      groups: [],
      nodes: [node('a', 'Primera'), node('a', 'Segunda'), node('b')],
      edges: [edge('a', 'b')],
    };
    const deduped = analyzeArchitectureHealth(duplicated);
    expect(deduped.metrics).toHaveLength(2);
    expect(deduped.metrics[0]).toMatchObject({ nodeId: 'a', label: 'Primera' });
  });

  it('cuenta aristas duplicadas una a una en fanIn/fanOut y deduplica cycleEdges', () => {
    const duplicates = analyzeArchitectureHealth(
      graph(['a', 'b'], [['a', 'b'], ['a', 'b'], ['b', 'a'], ['b', 'a']]),
    );
    expect(duplicates.metrics).toEqual([
      { nodeId: 'a', label: 'a', fanIn: 2, fanOut: 2, degree: 4 },
      { nodeId: 'b', label: 'b', fanIn: 2, fanOut: 2, degree: 4 },
    ]);
    expect(duplicates.cycleEdges).toEqual([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ]);
  });
});
