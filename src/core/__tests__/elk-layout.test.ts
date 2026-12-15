import { describe, expect, it } from 'vitest';
import type { ArchitectureGraph } from '../../types';
import { ARCH_NODE_HEIGHT, ARCH_NODE_WIDTH, computeElkLayout } from '../elk-layout';

function sampleGraph(): ArchitectureGraph {
  return {
    explanation: 'API que lee de la base de datos y expone endpoints.',
    groups: [
      { id: 'api', label: 'API' },
      { id: 'data', label: 'Datos' },
    ],
    nodes: [
      {
        id: 'gateway',
        label: 'Gateway',
        groupId: 'api',
        shape: 'box',
        path: 'src/gateway.ts',
        summary: 'Recibe las peticiones externas.',
      },
      {
        id: 'users',
        label: 'Users',
        groupId: 'api',
        shape: 'box',
        path: 'src/users.ts',
        summary: 'Gestiona usuarios.',
      },
      {
        id: 'db',
        label: 'Database',
        groupId: 'data',
        shape: 'database',
        path: null,
        summary: 'Persistencia principal.',
      },
      {
        id: 'external',
        label: 'Cliente externo',
        groupId: null,
        shape: 'circle',
        path: null,
        summary: 'Actor externo al sistema.',
      },
    ],
    edges: [
      { from: 'gateway', to: 'users', label: 'routes', style: 'solid', evidencePath: null },
      { from: 'users', to: 'db', label: 'reads', style: 'solid', evidencePath: null },
      { from: 'external', to: 'gateway', label: 'calls', style: 'solid', evidencePath: null },
    ],
  };
}

describe('computeElkLayout', () => {
  it('aplaya grupos y nodos con datos compatibles con React Flow', async () => {
    const { nodes, edges } = await computeElkLayout(sampleGraph());

    const groups = nodes.filter(node => node.type === 'archGroup');
    const components = nodes.filter(node => node.type === 'archNode');
    expect(groups).toHaveLength(2);
    expect(components).toHaveLength(4);

    const apiGroup = groups.find(node => node.id === 'api');
    expect(apiGroup?.data).toMatchObject({ label: 'API', groupId: 'api', nodeCount: 2 });
    expect(typeof apiGroup?.data.colorIndex).toBe('number');
    expect(apiGroup?.style?.width).toBeGreaterThan(0);
    expect(apiGroup?.style?.height).toBeGreaterThan(0);

    const gateway = components.find(node => node.id === 'gateway');
    expect(gateway?.data.node.id).toBe('gateway');
    expect(gateway?.data.groupId).toBe('api');
    expect(gateway?.width).toBe(ARCH_NODE_WIDTH);
    expect(gateway?.height).toBe(ARCH_NODE_HEIGHT);

    expect(edges).toHaveLength(3);
    for (const edge of edges) {
      expect(edge.type).toBe('smoothstep');
      expect(edge.source).toBe(edge.data?.edge.from);
      expect(edge.target).toBe(edge.data?.edge.to);
      expect(edge.label).toBe(edge.data?.edge.label);
      expect(edge.id).toBeTruthy();
    }
  });

  it('produce posiciones y tamaños numéricos finitos sin NaN', async () => {
    const { nodes } = await computeElkLayout(sampleGraph());

    for (const node of nodes) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(Number.isFinite(node.position.y)).toBe(true);
    }
    for (const group of nodes.filter(node => node.type === 'archGroup')) {
      expect(Number.isFinite(group.style?.width)).toBe(true);
      expect(Number.isFinite(group.style?.height)).toBe(true);
    }
  });

  it('asigna parentId y extent parent correctos y ordena padres antes que hijos', async () => {
    const { nodes } = await computeElkLayout(sampleGraph());

    const gateway = nodes.find(node => node.id === 'gateway');
    expect(gateway?.parentId).toBe('api');
    expect(gateway?.extent).toBe('parent');

    const external = nodes.find(node => node.id === 'external');
    expect(external?.parentId).toBeUndefined();
    expect(external?.data.groupId).toBeNull();

    const indexOf = (id: string) => nodes.findIndex(node => node.id === id);
    expect(indexOf('api')).toBeLessThan(indexOf('gateway'));
    expect(indexOf('api')).toBeLessThan(indexOf('users'));
    expect(indexOf('data')).toBeLessThan(indexOf('db'));
  });

  it('filtra aristas con IDs inexistentes', async () => {
    const graph = sampleGraph();
    graph.edges.push(
      { from: 'ghost', to: 'db', label: 'roto', style: 'solid', evidencePath: null },
      { from: 'users', to: 'missing', label: 'roto', style: 'solid', evidencePath: null }
    );

    const { nodes, edges } = await computeElkLayout(graph);
    const componentIds = new Set(nodes.filter(node => node.type === 'archNode').map(node => node.id));

    expect(edges).toHaveLength(3);
    for (const edge of edges) {
      expect(componentIds.has(edge.source)).toBe(true);
      expect(componentIds.has(edge.target)).toBe(true);
    }
  });

  it('devuelve vacío para un grafo vacío', async () => {
    const empty: ArchitectureGraph = {
      explanation: 'Sin elementos todavía.',
      groups: [],
      nodes: [],
      edges: [],
    };

    await expect(computeElkLayout(empty)).resolves.toEqual({ nodes: [], edges: [] });
  });
});
