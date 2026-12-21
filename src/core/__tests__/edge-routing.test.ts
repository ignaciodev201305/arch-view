import { describe, expect, it } from 'vitest';
import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk.bundled.js';
import { routeEdges } from '../edge-routing';
import { ARCH_NODE_HEIGHT, ARCH_NODE_WIDTH } from '../elk-layout';
import type { ArchFlowEdge, ArchFlowNode } from '../elk-layout';
import type { DiagramEdge, DiagramNode } from '../../types';

type Pt = { x: number; y: number };

function diagramNode(id: string, groupId: string | null): DiagramNode {
  return { id, label: id, groupId, shape: 'box', path: null, summary: '' };
}

function groupFlowNode(
  id: string,
  x: number,
  y: number,
  width = 400,
  height = 320
): ArchFlowNode {
  return {
    id,
    type: 'archGroup',
    position: { x, y },
    style: { width, height },
    data: { label: id, groupId: id, colorIndex: 0, nodeCount: 0 },
  };
}

function leafFlowNode(
  id: string,
  x: number,
  y: number,
  parentId?: string
): ArchFlowNode {
  return {
    id,
    type: 'archNode',
    position: { x, y },
    ...(parentId ? { parentId, extent: 'parent' as const } : {}),
    width: ARCH_NODE_WIDTH,
    height: ARCH_NODE_HEIGHT,
    data: {
      node: diagramNode(id, parentId ?? null),
      groupId: parentId ?? null,
      colorIndex: 0,
    },
  };
}

function flowEdge(from: string, to: string): ArchFlowEdge {
  const edge: DiagramEdge = {
    from,
    to,
    label: 'e',
    style: 'solid',
    evidencePath: null,
  };
  return {
    id: `${from}->${to}`,
    source: from,
    target: to,
    label: 'e',
    type: 'smoothstep',
    data: { edge },
  };
}

function absPos(nodes: ArchFlowNode[], id: string): Pt {
  const byId = new Map(nodes.map(n => [n.id, n]));
  let total = { x: 0, y: 0 };
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    total = {
      x: total.x + current.position.x,
      y: total.y + current.position.y,
    };
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return total;
}

function segmentCrossesBox(a: Pt, b: Pt, box: { x: number; y: number }): boolean {
  // Solo segmentos ortogonales: intersección con el interior abierto.
  if (a.y === b.y) {
    if (a.y <= box.y || a.y >= box.y + ARCH_NODE_HEIGHT) return false;
    const overlap =
      Math.min(Math.max(a.x, b.x), box.x + ARCH_NODE_WIDTH) -
      Math.max(Math.min(a.x, b.x), box.x);
    return overlap > 0;
  }
  if (a.x === b.x) {
    if (a.x <= box.x || a.x >= box.x + ARCH_NODE_WIDTH) return false;
    const overlap =
      Math.min(Math.max(a.y, b.y), box.y + ARCH_NODE_HEIGHT) -
      Math.max(Math.min(a.y, b.y), box.y);
    return overlap > 0;
  }
  return true;
}

/** Exige handles exactos, ortogonalidad y ausencia de cruces con tarjetas. */
function expectValidRoute(
  points: Pt[] | undefined,
  nodes: ArchFlowNode[],
  sourceId: string,
  targetId: string
): Pt[] {
  expect(points).toBeDefined();
  const pts = points as Pt[];
  const src = absPos(nodes, sourceId);
  const tgt = absPos(nodes, targetId);
  expect(pts[0]).toEqual({ x: src.x + ARCH_NODE_WIDTH / 2, y: src.y + ARCH_NODE_HEIGHT });
  expect(pts[pts.length - 1]).toEqual({ x: tgt.x + ARCH_NODE_WIDTH / 2, y: tgt.y });
  const boxes = nodes
    .filter(n => n.type === 'archNode')
    .map(n => absPos(nodes, n.id));
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
    expect(a.x === b.x || a.y === b.y).toBe(true);
    expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeGreaterThan(0);
    for (const box of boxes) {
      expect(segmentCrossesBox(a, b, box)).toBe(false);
    }
  }
  expect(pts[1].x).toBe(pts[0].x);
  expect(pts[1].y).toBeGreaterThan(pts[0].y);
  expect(pts[pts.length - 1].x).toBe(pts[pts.length - 2].x);
  expect(pts[pts.length - 1].y).toBeGreaterThan(pts[pts.length - 2].y);
  return pts;
}

/** Layout ELK real (ORTHOGONAL + INCLUDE_CHILDREN) con grupos anidados. */
async function standardElkLayout(pairs: Array<[string, string]>): Promise<{
  layout: ElkNode;
  nodes: ArchFlowNode[];
  edges: ArchFlowEdge[];
}> {
  const elk = new ELK();
  const leaf = (id: string): ElkNode => ({
    id,
    width: ARCH_NODE_WIDTH,
    height: ARCH_NODE_HEIGHT,
  });
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    },
    children: [
      {
        id: 'group:api',
        layoutOptions: { 'elk.padding': '[top=56,left=20,bottom=20,right=20]' },
        children: [leaf('a'), leaf('b')],
      },
      {
        id: 'group:data',
        layoutOptions: { 'elk.padding': '[top=56,left=20,bottom=20,right=20]' },
        children: [leaf('c')],
      },
      leaf('ext'),
    ],
    edges: pairs.map(([from, to], i) => ({
      id: `elk-edge-${i}`,
      sources: [from],
      targets: [to],
    })),
  };
  const layout = await elk.layout(graph);

  const nodes: ArchFlowNode[] = [];
  for (const child of layout.children ?? []) {
    if (child.children) {
      nodes.push(
        groupFlowNode(
          child.id,
          child.x ?? 0,
          child.y ?? 0,
          child.width ?? 400,
          child.height ?? 320
        )
      );
      for (const leafNode of child.children) {
        nodes.push(
          leafFlowNode(leafNode.id, leafNode.x ?? 0, leafNode.y ?? 0, child.id)
        );
      }
    } else {
      nodes.push(leafFlowNode(child.id, child.x ?? 0, child.y ?? 0));
    }
  }
  return { layout, nodes, edges: pairs.map(([from, to]) => flowEdge(from, to)) };
}

function syntheticEdge(
  index: number,
  from: string,
  to: string,
  start: Pt,
  end: Pt,
  bends?: Pt[]
): ElkExtendedEdge {
  return {
    id: `elk-edge-${index}`,
    sources: [from],
    targets: [to],
    sections: [
      {
        id: `elk-edge-${index}_s0`,
        startPoint: start,
        endPoint: end,
        ...(bends ? { bendPoints: bends } : {}),
      },
    ],
  };
}

describe('routeEdges', () => {
  it('convierte secciones ELK anidadas a absolutas y ancla los extremos a los handles', async () => {
    const { layout, nodes, edges } = await standardElkLayout([
      ['a', 'b'],
      ['b', 'c'],
      ['ext', 'a'],
    ]);

    const routes = routeEdges(layout, nodes, edges);

    expect(routes).toHaveLength(3);
    expectValidRoute(routes[0], nodes, 'a', 'b');
    expectValidRoute(routes[1], nodes, 'b', 'c');
    expectValidRoute(routes[2], nodes, 'ext', 'a');
  });

  it('distingue paralelas y bidireccionales con polilíneas distintas', async () => {
    const { layout, nodes, edges } = await standardElkLayout([
      ['a', 'b'],
      ['a', 'b'],
      ['b', 'a'],
    ]);

    const routes = routeEdges(layout, nodes, edges);

    expect(routes).toHaveLength(3);
    const first = expectValidRoute(routes[0], nodes, 'a', 'b');
    const second = expectValidRoute(routes[1], nodes, 'a', 'b');
    const reverse = expectValidRoute(routes[2], nodes, 'b', 'a');
    expect(JSON.stringify(second)).not.toBe(JSON.stringify(first));
    expect(JSON.stringify(reverse)).not.toBe(JSON.stringify(first));
    expect(JSON.stringify(reverse)).not.toBe(JSON.stringify(second));
  });

  it('sigue las posiciones ya corregidas al desplazar un grupo', async () => {
    const { layout, nodes, edges } = await standardElkLayout([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const corrected = nodes.map(node =>
      node.id === 'group:data'
        ? { ...node, position: { x: node.position.x + 40, y: node.position.y + 160 } }
        : node
    ) as ArchFlowNode[];

    const routes = routeEdges(layout, corrected, edges);

    expectValidRoute(routes[0], corrected, 'a', 'b');
    expectValidRoute(routes[1], corrected, 'b', 'c');
  });

  it('si la sección ELK cruza una tarjeta, enruta evitando obstáculos', () => {
    const nodes = [
      leafFlowNode('src', 0, 0),
      leafFlowNode('blocker', 0, 140),
      leafFlowNode('tgt', 0, 280),
    ];
    const layout: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      children: [
        { id: 'src', x: 0, y: 0, width: ARCH_NODE_WIDTH, height: ARCH_NODE_HEIGHT },
        { id: 'blocker', x: 0, y: 140, width: ARCH_NODE_WIDTH, height: ARCH_NODE_HEIGHT },
        { id: 'tgt', x: 0, y: 280, width: ARCH_NODE_WIDTH, height: ARCH_NODE_HEIGHT },
      ],
      edges: [
        syntheticEdge(0, 'src', 'tgt', { x: 115, y: 74 }, { x: 115, y: 280 }),
      ],
    };

    const routes = routeEdges(layout, nodes, [flowEdge('src', 'tgt')]);

    const pts = expectValidRoute(routes[0], nodes, 'src', 'tgt');
    expect(JSON.stringify(pts)).not.toBe(
      JSON.stringify([
        { x: 115, y: 74 },
        { x: 115, y: 280 },
      ])
    );
  });

  it('con layout inválido o ausente usa el fallback ortogonal', () => {
    const nodes = [
      leafFlowNode('src', 0, 0),
      leafFlowNode('blocker', 0, 140),
      leafFlowNode('tgt', 0, 280),
    ];
    const edges = [flowEdge('src', 'tgt')];

    const emptyLayout = routeEdges({ id: 'root' }, nodes, edges);
    expectValidRoute(emptyLayout[0], nodes, 'src', 'tgt');

    const noLayout = routeEdges(undefined as unknown as ElkNode, nodes, edges);
    expectValidRoute(noLayout[0], nodes, 'src', 'tgt');
  });

  it('enruta bucles saliendo por abajo y entrando por arriba sin cruzar tarjetas', () => {
    const nodes = [
      leafFlowNode('a', 0, 0),
      leafFlowNode('b', 300, 0),
      leafFlowNode('c', 600, 0),
    ];

    const routes = routeEdges({ id: 'root' }, nodes, [flowEdge('a', 'a')]);

    const pts = expectValidRoute(routes[0], nodes, 'a', 'a');
    expect(pts.length).toBeGreaterThanOrEqual(4);
  });

  it('rechaza secciones ELK diagonales y cae al fallback', () => {
    const nodes = [leafFlowNode('src', 0, 0), leafFlowNode('tgt', 0, 280)];
    const layout: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      children: [
        { id: 'src', x: 0, y: 0, width: ARCH_NODE_WIDTH, height: ARCH_NODE_HEIGHT },
        { id: 'tgt', x: 0, y: 280, width: ARCH_NODE_WIDTH, height: ARCH_NODE_HEIGHT },
      ],
      edges: [
        syntheticEdge(0, 'src', 'tgt', { x: 115, y: 74 }, { x: 115, y: 280 }, [
          { x: 320, y: 180 },
        ]),
      ],
    };

    const routes = routeEdges(layout, nodes, [flowEdge('src', 'tgt')]);

    expectValidRoute(routes[0], nodes, 'src', 'tgt');
  });

  it('devuelve undefined alineado por índice si un extremo no es una tarjeta', () => {
    const nodes = [
      groupFlowNode('group:g', 0, 0),
      leafFlowNode('a', 20, 60, 'group:g'),
      leafFlowNode('b', 20, 200, 'group:g'),
    ];
    const edges = [
      flowEdge('a', 'b'),
      flowEdge('ghost', 'b'),
      flowEdge('a', 'group:g'),
      flowEdge('b', 'a'),
    ];

    const routes = routeEdges({ id: 'root' }, nodes, edges);

    expect(routes).toHaveLength(4);
    expectValidRoute(routes[0], nodes, 'a', 'b');
    expect(routes[1]).toBeUndefined();
    expect(routes[2]).toBeUndefined();
    expectValidRoute(routes[3], nodes, 'b', 'a');
  });

  it('conserva los escalones ortogonales de menos de medio píxel', () => {
    const nodes = [leafFlowNode('a', 200, 0), leafFlowNode('b', 200.2, 200)];
    const [route] = routeEdges({ id: 'root' }, nodes, [flowEdge('a', 'b')]);
    expect(route).toBeDefined();
    expect(route!.some((p, i) => i && p.y === route![i - 1].y && p.x !== route![i - 1].x)).toBe(true);
  });

  it('acepta centros de tarjeta que solo difieren por redondeo', () => {
    const nodes = [
      leafFlowNode('source', 200.000000000001, 0),
      leafFlowNode('target', 200, 200),
    ];
    const [route] = routeEdges({ id: 'root' }, nodes, [flowEdge('source', 'target')]);
    expect(route).toEqual([
      { x: nodes[0].position.x + ARCH_NODE_WIDTH / 2, y: ARCH_NODE_HEIGHT },
      { x: nodes[1].position.x + ARCH_NODE_WIDTH / 2, y: 200 },
    ]);
  });

  it('devuelve [] sin aristas', () => {
    expect(routeEdges({ id: 'root' }, [], [])).toEqual([]);
  });

  it('60 nodos y 100 aristas: resultado alineado, válido y rápido', () => {
    const cols = 10;
    const rows = 6;
    const nodes: ArchFlowNode[] = [];
    const children: ElkNode[] = [];
    for (let i = 0; i < cols * rows; i += 1) {
      const x = (i % cols) * 280;
      const y = Math.floor(i / cols) * 150;
      nodes.push(leafFlowNode(`n${i}`, x, y));
      children.push({
        id: `n${i}`,
        x,
        y,
        width: ARCH_NODE_WIDTH,
        height: ARCH_NODE_HEIGHT,
      });
    }
    const centerX = (i: number) => (i % cols) * 280 + ARCH_NODE_WIDTH / 2;
    const bottomY = (i: number) => Math.floor(i / cols) * 150 + ARCH_NODE_HEIGHT;
    const topY = (i: number) => Math.floor(i / cols) * 150;

    const pairs: Array<[number, number]> = [];
    const elkEdges: ElkExtendedEdge[] = [];
    let index = 0;
    for (let i = 0; i < 50; i += 1) {
      pairs.push([i, i + cols]);
      elkEdges.push(
        syntheticEdge(
          index,
          `n${i}`,
          `n${i + cols}`,
          { x: centerX(i), y: bottomY(i) },
          { x: centerX(i + cols), y: topY(i + cols) }
        )
      );
      index += 1;
    }
    for (let i = 0; i < 49; i += 1) {
      const midY = bottomY(i) + 38;
      pairs.push([i, i + 1]);
      elkEdges.push(
        syntheticEdge(
          index,
          `n${i}`,
          `n${i + 1}`,
          { x: centerX(i), y: bottomY(i) },
          { x: centerX(i + 1), y: topY(i + 1) },
          [
            { x: centerX(i), y: midY },
            { x: centerX(i + 1), y: midY },
          ]
        )
      );
      index += 1;
    }
    pairs.push([0, 0]);
    const layout: ElkNode = { id: 'root', x: 0, y: 0, children, edges: elkEdges };
    const edges = pairs.map(([from, to]) => flowEdge(`n${from}`, `n${to}`));

    const started = Date.now();
    const routes = routeEdges(layout, nodes, edges);
    const elapsed = Date.now() - started;

    expect(routes).toHaveLength(100);
    expect(elapsed).toBeLessThan(3000);
    routes.forEach((route, i) => {
      expectValidRoute(route, nodes, `n${pairs[i][0]}`, `n${pairs[i][1]}`);
    });
  });
});
