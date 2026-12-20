import { describe, expect, it } from 'vitest';
import { adoptUserNodes, type NodeBase, type NodeLookup, type ParentLookup } from '@xyflow/system';
import type { ArchitectureGraph, DiagramEdge, DiagramNode } from '../../types';
import {
  ARCH_NODE_HEIGHT,
  ARCH_NODE_WIDTH,
  computeElkLayout,
  type ArchFlowLayoutResult,
  type ArchFlowNode,
} from '../elk-layout';

function makeNode(id: string, groupId: string | null, label = id): DiagramNode {
  return {
    id,
    label,
    groupId,
    shape: 'box',
    path: `src/${id}.ts`,
    summary: `Resumen de ${id}.`,
  };
}

function makeEdge(from: string, to: string, label = `${from}->${to}`): DiagramEdge {
  return { from, to, label, style: 'solid', evidencePath: null };
}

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

/** Grafo denso determinista: 60 nodos (48 agrupados en 6 grupos, 12 sueltos) y 100 aristas. */
function denseGraph(nodeCount: number, edgeCount: number): ArchitectureGraph {
  const groupCount = 6;
  const groupedCount = 48;
  const groups = Array.from({ length: groupCount }, (_, i) => ({
    id: `g${i}`,
    label: `Group ${i}`,
  }));
  const nodes: DiagramNode[] = Array.from({ length: nodeCount }, (_, i) =>
    makeNode(`n${i}`, i < groupedCount ? `g${Math.floor((i * groupCount) / groupedCount)}` : null, `Node ${i}`)
  );
  // LCG determinista (Numerical Recipes) para que las aristas sean reproducibles.
  let seed = 0x2f6e2b1;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const edges: DiagramEdge[] = [];
  const seen = new Set<string>();
  while (edges.length < edgeCount) {
    const from = Math.floor(random() * nodeCount);
    const to = Math.floor(random() * nodeCount);
    if (from === to) continue;
    const key = `${from}->${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(makeEdge(`n${from}`, `n${to}`, `e${edges.length}`));
  }
  return { explanation: 'Grafo denso determinista.', groups, nodes, edges };
}

type AbsoluteRect = { x: number; y: number; width: number; height: number };

const EPSILON = 1e-6;

/** Dimensiones que el canvas mediría para cada nodo del layout. */
function measuredDimensions(node: ArchFlowNode): { width: number; height: number } {
  if (node.type === 'archGroup') {
    return {
      width: Number(node.style?.width ?? Number.NaN),
      height: Number(node.style?.height ?? Number.NaN),
    };
  }
  return {
    width: node.width ?? ARCH_NODE_WIDTH,
    height: node.height ?? ARCH_NODE_HEIGHT,
  };
}

/**
 * Pasa los nodos del layout por adoptUserNodes de @xyflow/system (el mismo
 * procedimiento que aplica React Flow) con las dimensiones medidas y devuelve
 * los rectángulos absolutos resultantes.
 */
function adoptAbsoluteRects(result: ArchFlowLayoutResult): {
  rects: Map<string, AbsoluteRect>;
  nodesInitialized: boolean;
} {
  const userNodes: NodeBase[] = result.nodes.map(node => ({
    id: node.id,
    position: { x: node.position.x, y: node.position.y },
    data: { ...node.data } as Record<string, unknown>,
    parentId: node.parentId,
    extent: node.extent,
    measured: measuredDimensions(node),
  }));
  const nodeLookup: NodeLookup = new Map();
  const parentLookup: ParentLookup = new Map();
  const adoption = adoptUserNodes(userNodes, nodeLookup, parentLookup);
  const rects = new Map<string, AbsoluteRect>();
  for (const [id, internal] of nodeLookup) {
    rects.set(id, {
      x: internal.internals.positionAbsolute.x,
      y: internal.internals.positionAbsolute.y,
      width: internal.measured.width ?? Number.NaN,
      height: internal.measured.height ?? Number.NaN,
    });
  }
  return { rects, nodesInitialized: adoption.nodesInitialized };
}

/**
 * Verifica límites y no solapamiento de los rectángulos absolutos que resultan
 * de pasar el layout por adoptUserNodes con dimensiones medidas:
 * - coordenadas finitas y no negativas, dimensiones positivas;
 * - cada hijo queda contenido en los límites de su grupo (extent 'parent');
 * - ningún par de nodos se solapa, salvo la contención padre-hijo.
 */
function expectValidAbsoluteGeometry(result: ArchFlowLayoutResult): void {
  const { rects, nodesInitialized } = adoptAbsoluteRects(result);
  expect(rects.size).toBe(result.nodes.length);
  if (result.nodes.length > 0) {
    expect(nodesInitialized).toBe(true);
  }

  for (const [id, rect] of rects) {
    expect(Number.isFinite(rect.x), `x de ${id} es finito`).toBe(true);
    expect(Number.isFinite(rect.y), `y de ${id} es finito`).toBe(true);
    expect(Number.isFinite(rect.width), `width de ${id} es finito`).toBe(true);
    expect(Number.isFinite(rect.height), `height de ${id} es finito`).toBe(true);
    expect(rect.x, `x de ${id} no negativa`).toBeGreaterThanOrEqual(-EPSILON);
    expect(rect.y, `y de ${id} no negativa`).toBeGreaterThanOrEqual(-EPSILON);
    expect(rect.width, `width de ${id} positiva`).toBeGreaterThan(0);
    expect(rect.height, `height de ${id} positiva`).toBeGreaterThan(0);
  }

  const nodeById = new Map(result.nodes.map(node => [node.id, node]));

  for (const node of result.nodes) {
    if (!node.parentId) continue;
    const child = rects.get(node.id);
    const parent = rects.get(node.parentId);
    expect(parent, `existe el padre ${node.parentId} de ${node.id}`).toBeDefined();
    if (!child || !parent) continue;
    expect(child.x, `${node.id} dentro de ${node.parentId} (x)`).toBeGreaterThanOrEqual(parent.x - EPSILON);
    expect(child.y, `${node.id} dentro de ${node.parentId} (y)`).toBeGreaterThanOrEqual(parent.y - EPSILON);
    expect(child.x + child.width, `${node.id} dentro de ${node.parentId} (x+w)`).toBeLessThanOrEqual(
      parent.x + parent.width + EPSILON
    );
    expect(child.y + child.height, `${node.id} dentro de ${node.parentId} (y+h)`).toBeLessThanOrEqual(
      parent.y + parent.height + EPSILON
    );
  }

  const entries = [...rects.entries()];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const [idA, a] = entries[i];
      const [idB, b] = entries[j];
      const parentOfA = nodeById.get(idA)?.parentId;
      const parentOfB = nodeById.get(idB)?.parentId;
      if (parentOfA === idB || parentOfB === idA) continue; // contención padre-hijo, no solapamiento indebido
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      const overlaps = overlapX > EPSILON && overlapY > EPSILON;
      expect(overlaps, `solapamiento absoluto entre ${idA} y ${idB}`).toBe(false);
    }
  }
}

describe('computeElkLayout', () => {
  it('aplaya grupos con ID group:<id>, parentId igual, nodos con su id y aristas edge: smoothstep', async () => {
    const { nodes, edges } = await computeElkLayout(sampleGraph());

    const groups = nodes.filter(node => node.type === 'archGroup');
    const components = nodes.filter(node => node.type === 'archNode');
    expect(groups).toHaveLength(2);
    expect(components).toHaveLength(4);

    // Los grupos usan el prefijo group: y conservan el id original en data.
    expect(groups.map(node => node.id).sort()).toEqual(['group:api', 'group:data']);
    const apiGroup = groups.find(node => node.id === 'group:api');
    expect(apiGroup?.data).toMatchObject({ label: 'API', groupId: 'api', nodeCount: 2 });
    expect(typeof apiGroup?.data.colorIndex).toBe('number');
    expect(Number(apiGroup?.style?.width)).toBeGreaterThan(0);
    expect(Number(apiGroup?.style?.height)).toBeGreaterThan(0);

    // Los componentes conservan su id plano.
    expect(components.map(node => node.id).sort()).toEqual(['db', 'external', 'gateway', 'users']);
    const gateway = components.find(node => node.id === 'gateway');
    expect(gateway?.data.node.id).toBe('gateway');
    expect(gateway?.data.groupId).toBe('api');
    expect(gateway?.width).toBe(ARCH_NODE_WIDTH);
    expect(gateway?.height).toBe(ARCH_NODE_HEIGHT);

    // IDs de nodo únicos en todo el resultado (grupo y nodo homónimos no colisionan).
    expect(new Set(nodes.map(node => node.id)).size).toBe(nodes.length);

    // Aristas edge:<from>-><to> con type smoothstep (el canvas elige el renderer después).
    expect(edges).toHaveLength(3);
    expect(edges.map(edge => edge.id).sort()).toEqual([
      'edge:external->gateway',
      'edge:gateway->users',
      'edge:users->db',
    ]);
    for (const edge of edges) {
      expect(edge.id.startsWith('edge:')).toBe(true);
      expect(edge.type).toBe('smoothstep');
      expect(edge.source).toBe(edge.data?.edge.from);
      expect(edge.target).toBe(edge.data?.edge.to);
      expect(edge.label).toBe(edge.data?.edge.label);
    }
    expect(new Set(edges.map(edge => edge.id)).size).toBe(edges.length);
  });

  it('produce posiciones y tamaños numéricos finitos sin NaN', async () => {
    const { nodes } = await computeElkLayout(sampleGraph());

    for (const node of nodes) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(Number.isFinite(node.position.y)).toBe(true);
    }
    for (const group of nodes.filter(node => node.type === 'archGroup')) {
      expect(Number.isFinite(Number(group.style?.width))).toBe(true);
      expect(Number.isFinite(Number(group.style?.height))).toBe(true);
    }
  });

  it('asigna parentId group:<id> con extent parent y ordena padres antes que hijos', async () => {
    const { nodes } = await computeElkLayout(sampleGraph());

    const gateway = nodes.find(node => node.id === 'gateway');
    expect(gateway?.parentId).toBe('group:api');
    expect(gateway?.extent).toBe('parent');

    const external = nodes.find(node => node.id === 'external');
    expect(external?.parentId).toBeUndefined();
    expect(external?.data.groupId).toBeNull();

    const indexOf = (id: string) => nodes.findIndex(node => node.id === id);
    expect(indexOf('group:api')).toBeLessThan(indexOf('gateway'));
    expect(indexOf('group:api')).toBeLessThan(indexOf('users'));
    expect(indexOf('group:data')).toBeLessThan(indexOf('db'));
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

  it('verifica límites y no solapamiento de rectángulos absolutos tras adoptUserNodes de @xyflow/system', async () => {
    const result = await computeElkLayout(sampleGraph());

    expectValidAbsoluteGeometry(result);

    const { rects, nodesInitialized } = adoptAbsoluteRects(result);
    expect(nodesInitialized).toBe(true);
    expect(rects.get('group:api')).toBeDefined();
    expect(rects.get('group:data')).toBeDefined();
    expect(rects.get('gateway')).toBeDefined();
    expect(rects.get('external')).toBeDefined();
  });

  it('distingue grupo y nodo homónimos app_server (group:app_server vs app_server)', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Grupo y nodo con el mismo id.',
      groups: [{ id: 'app_server', label: 'App Server' }],
      nodes: [
        makeNode('app_server', 'app_server', 'App Server (componente)'),
        makeNode('api', 'app_server', 'API'),
      ],
      edges: [makeEdge('api', 'app_server', 'calls')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    const ids = nodes.map(node => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('group:app_server');
    expect(ids).toContain('app_server');

    const groups = nodes.filter(node => node.type === 'archGroup');
    const group = groups.find(node => node.id === 'group:app_server');
    expect(group?.data).toMatchObject({ label: 'App Server', groupId: 'app_server', nodeCount: 2 });

    const components = nodes.filter(node => node.type === 'archNode');
    const component = components.find(node => node.id === 'app_server');
    expect(component?.parentId).toBe('group:app_server');
    expect(component?.extent).toBe('parent');
    expect(component?.data.groupId).toBe('app_server');
    expect(component?.data.node.id).toBe('app_server');

    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      id: 'edge:api->app_server',
      source: 'api',
      target: 'app_server',
      type: 'smoothstep',
    });

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('ubica un componente con id root sin colisionar con la raíz interna del layout', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Componente homónimo de la raíz del grafo de layout.',
      groups: [{ id: 'g', label: 'G' }],
      nodes: [makeNode('root', null, 'Root'), makeNode('leaf', 'g', 'Leaf')],
      edges: [makeEdge('root', 'leaf', 'uses')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    const components = nodes.filter(node => node.type === 'archNode');
    const root = components.find(node => node.id === 'root');
    expect(root).toBeDefined();
    expect(root?.parentId).toBeUndefined();
    expect(root?.data.groupId).toBeNull();
    expect(Number.isFinite(root?.position.x)).toBe(true);
    expect(Number.isFinite(root?.position.y)).toBe(true);

    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ id: 'edge:root->leaf', source: 'root', target: 'leaf', type: 'smoothstep' });
    expect(new Set(nodes.map(node => node.id)).size).toBe(nodes.length);

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('mantiene grupos vacíos con dimensiones positivas y sin hijos colgando', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Grupos vacíos y grupos con contenido.',
      groups: [
        { id: 'empty', label: 'Empty' },
        { id: 'full', label: 'Full' },
      ],
      nodes: [makeNode('a', 'full'), makeNode('b', 'full')],
      edges: [makeEdge('a', 'b')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    const groups = nodes.filter(node => node.type === 'archGroup');
    expect(groups.map(node => node.id).sort()).toEqual(['group:empty', 'group:full']);

    const empty = groups.find(node => node.id === 'group:empty');
    expect(empty?.data).toMatchObject({ groupId: 'empty', nodeCount: 0 });
    expect(Number(empty?.style?.width)).toBeGreaterThan(0);
    expect(Number(empty?.style?.height)).toBeGreaterThan(0);
    expect(Number.isFinite(empty?.position.x)).toBe(true);
    expect(Number.isFinite(empty?.position.y)).toBe(true);

    const full = groups.find(node => node.id === 'group:full');
    expect(full?.data.nodeCount).toBe(2);

    const components = nodes.filter(node => node.type === 'archNode');
    expect(components.every(node => node.parentId !== 'group:empty')).toBe(true);

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('trata como sin grupo los nodos con groupId nulo o inexistente', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Nodos sin grupo válido.',
      groups: [{ id: 'g', label: 'G' }],
      nodes: [makeNode('free1', null), makeNode('free2', 'ghost'), makeNode('inside', 'g')],
      edges: [makeEdge('free1', 'inside'), makeEdge('free2', 'free1')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    const components = nodes.filter(node => node.type === 'archNode');
    for (const id of ['free1', 'free2']) {
      const node = components.find(candidate => candidate.id === id);
      expect(node?.parentId).toBeUndefined();
      expect(node?.extent).toBeUndefined();
      expect(node?.data.groupId).toBeNull();
      expect(node?.data.colorIndex).toBe(-1);
    }

    const inside = components.find(node => node.id === 'inside');
    expect(inside?.parentId).toBe('group:g');
    expect(inside?.data.groupId).toBe('g');
    expect(inside?.data.colorIndex).toBe(0);

    expect(edges.map(edge => edge.id).sort()).toEqual(['edge:free1->inside', 'edge:free2->free1']);

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('mantiene aristas paralelas con ids edge: únicos y etiquetas preservadas', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Aristas paralelas entre los mismos extremos.',
      groups: [{ id: 'g', label: 'G' }],
      nodes: [makeNode('a', 'g'), makeNode('b', 'g')],
      edges: [makeEdge('a', 'b', 'primera'), makeEdge('a', 'b', 'segunda'), makeEdge('a', 'b', 'tercera')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    expect(edges).toHaveLength(3);
    expect(edges[0].id).toBe('edge:a->b');
    for (const edge of edges) {
      expect(edge.id.startsWith('edge:a->b')).toBe(true);
      expect(edge.type).toBe('smoothstep');
      expect(edge.source).toBe('a');
      expect(edge.target).toBe('b');
      expect(edge.label).toBe(edge.data?.edge.label);
    }
    expect(new Set(edges.map(edge => edge.id)).size).toBe(3);
    expect(edges.map(edge => edge.label)).toEqual(['primera', 'segunda', 'tercera']);

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('mantiene aristas bidireccionales como ids edge: distintos', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Aristas en ambos sentidos.',
      groups: [],
      nodes: [makeNode('a', null), makeNode('b', null)],
      edges: [makeEdge('a', 'b', 'ida'), makeEdge('b', 'a', 'vuelta')],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    expect(edges).toHaveLength(2);
    expect(edges.map(edge => edge.id).sort()).toEqual(['edge:a->b', 'edge:b->a']);
    const ida = edges.find(edge => edge.id === 'edge:a->b');
    const vuelta = edges.find(edge => edge.id === 'edge:b->a');
    expect(ida).toMatchObject({ source: 'a', target: 'b', label: 'ida', type: 'smoothstep' });
    expect(vuelta).toMatchObject({ source: 'b', target: 'a', label: 'vuelta', type: 'smoothstep' });

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('resuelve ciclos sin NaN y con geometría absoluta válida', async () => {
    const graph: ArchitectureGraph = {
      explanation: 'Ciclos de dependencia entre componentes.',
      groups: [{ id: 'g', label: 'G' }],
      nodes: [makeNode('a', 'g'), makeNode('b', 'g'), makeNode('c', 'g'), makeNode('d', null)],
      edges: [
        makeEdge('a', 'b', 'ab'),
        makeEdge('b', 'c', 'bc'),
        makeEdge('c', 'a', 'ca'),
        makeEdge('a', 'd', 'ad'),
        makeEdge('d', 'a', 'da'),
      ],
    };

    const { nodes, edges } = await computeElkLayout(graph);

    expect(edges).toHaveLength(5);
    expect(new Set(edges.map(edge => edge.id)).size).toBe(5);
    for (const node of nodes) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(Number.isFinite(node.position.y)).toBe(true);
    }

    expectValidAbsoluteGeometry({ nodes, edges });
  });

  it('es determinista: dos corridas del mismo grafo producen el mismo layout', async () => {
    const graph = sampleGraph();

    const first = await computeElkLayout(graph);
    const second = await computeElkLayout(graph);

    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it(
    'grafo denso de 60 nodos y 100 aristas: IDs únicos, límites y no solapamiento tras adoptUserNodes',
    { timeout: 60000 },
    async () => {
      const graph = denseGraph(60, 100);
      const { nodes, edges } = await computeElkLayout(graph);

      const components = nodes.filter(node => node.type === 'archNode');
      const groups = nodes.filter(node => node.type === 'archGroup');
      expect(components).toHaveLength(60);
      expect(groups).toHaveLength(6);
      expect(edges).toHaveLength(100);

      expect(new Set(nodes.map(node => node.id)).size).toBe(nodes.length);
      expect(new Set(edges.map(edge => edge.id)).size).toBe(edges.length);

      const componentIds = new Set(components.map(node => node.id));
      for (const edge of edges) {
        expect(edge.id.startsWith('edge:')).toBe(true);
        expect(edge.type).toBe('smoothstep');
        expect(componentIds.has(edge.source)).toBe(true);
        expect(componentIds.has(edge.target)).toBe(true);
      }

      for (const node of nodes) {
        expect(Number.isFinite(node.position.x)).toBe(true);
        expect(Number.isFinite(node.position.y)).toBe(true);
      }

      expectValidAbsoluteGeometry({ nodes, edges });
    }
  );
});
