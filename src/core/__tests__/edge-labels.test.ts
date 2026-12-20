import { describe, expect, it } from 'vitest';
import { placeEdgeLabels } from '../edge-labels';
import type { ArchFlowEdge, ArchFlowNode } from '../elk-layout';

const nodes: ArchFlowNode[] = [
  {
    id: 'group:cli', type: 'archGroup', position: { x: 100, y: 100 },
    style: { width: 500, height: 320 },
    data: { groupId: 'cli', label: 'CLI', colorIndex: 0, nodeCount: 1 },
  },
  {
    id: 'main', type: 'archNode', parentId: 'group:cli',
    position: { x: 50, y: 80 }, width: 230, height: 74,
    data: {
      node: { id: 'main', groupId: 'cli', label: 'Main', summary: 'Main', shape: 'box', path: null },
      groupId: 'cli', colorIndex: 0,
    },
  },
];

function edge(id: string, y: number): ArchFlowEdge {
  return {
    id, source: 'a', target: 'b', label: 'llama',
    data: {
      edge: { from: 'a', to: 'b', label: 'llama', style: 'solid', evidencePath: null },
      points: [{ x: 220, y }, { x: 320, y }],
    },
  };
}

describe('ubicación de etiquetas de conexiones', () => {
  it('respeta cabeceras y coordenadas absolutas de componentes', () => {
    const edges = [edge('header', 122), edge('card', 204), edge('free', 310)];
    const placed = placeEdgeLabels(nodes, edges, null, () => 42);
    expect([...placed.entries()]).toEqual([['free', { x: 270, y: 310 }]]);
  });

  it('da prioridad al cursor y no apila etiquetas en un mismo tramo', () => {
    const placed = placeEdgeLabels(nodes, [edge('a', 310), edge('b', 310)], 'b', () => 80);
    expect([...placed.keys()]).toEqual(['b']);
  });

  it('busca otra posición cuando el centro cae sobre una tarjeta', () => {
    const line = edge('move', 204);
    line.data!.points = [{ x: 0, y: 204 }, { x: 600, y: 204 }];
    expect(placeEdgeLabels(nodes, [line], null, () => 40).get('move')).toEqual({ x: 450, y: 204 });
  });
});
