import ELK from 'elkjs/lib/elk.bundled.js';
import { routeEdges } from './edge-routing';
import type { ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { Edge, Node } from '@xyflow/react';
import type { ArchitectureGraph, DiagramEdge, DiagramNode } from '../types';

/** Alias del nodo del grafo arquitectónico (compatibilidad de nombres). */
export type ArchNode = DiagramNode;
/** Alias de la arista del grafo arquitectónico (compatibilidad de nombres). */
export type ArchEdge = DiagramEdge;

export type ArchGroupNodeData = {
  label: string;
  groupId: string;
  colorIndex: number;
  nodeCount: number;
};

/** Clase de hallazgo de salud mostrada en el nodo (vista de diagnóstico). */
export type ArchNodeHealthKind = 'cycle' | 'god-module' | 'orphan';

export type ArchComponentNodeData = {
  node: ArchNode;
  groupId: string | null;
  colorIndex: number;
  /** Hallazgo de salud asignado por el canvas; ausente en el layout base. */
  healthKind?: ArchNodeHealthKind;
};

export type ArchEdgeData = {
  edge: ArchEdge;
  points?: { x: number; y: number }[];
  labelPosition?: { x: number; y: number };
};

export type ArchGroupFlowNode = Node<ArchGroupNodeData, 'archGroup'>;
export type ArchComponentFlowNode = Node<ArchComponentNodeData, 'archNode'>;
export type ArchFlowNode = ArchGroupFlowNode | ArchComponentFlowNode;
export type ArchFlowEdge = Edge<ArchEdgeData>;

export type ArchFlowLayoutResult = {
  nodes: ArchFlowNode[];
  edges: ArchFlowEdge[];
};

/** Tamaño fijo de cada nodo componente en el canvas. */
export const ARCH_NODE_WIDTH = 230;
export const ARCH_NODE_HEIGHT = 74;

/** Padding superior del grupo para dejar espacio al encabezado (label). */
const GROUP_PADDING_TOP = 56;
const GROUP_MIN_WIDTH = 300;
const GROUP_EMPTY_HEIGHT = 140;

const GROUP_INSET = 28;
const GROUP_GAP = 56;
const COLUMN_GAP = 40;
const LAYER_GAP = 72;
const groupKey = (id: string) => `group:${id}`;
const elk = new ELK();

function dimensions(node: ArchFlowNode) {
  return {
    width: Number(node.style?.width ?? node.width ?? ARCH_NODE_WIDTH),
    height: Number(node.style?.height ?? node.height ?? ARCH_NODE_HEIGHT),
  };
}

// Ordenar una copia conserva el orden de selección. Colocar cada caja contra
// las ya fijadas, incluidas las que se desplazaron al resolver otra colisión.
function separate(nodes: ArchFlowNode[], gapX: number, gapY: number) {
  const order = [...nodes].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
  const placed: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const node of order) {
    const { x } = node.position;
    let { y } = node.position;
    const { width, height } = dimensions(node);
    for (const box of placed) {
      if (x + width + gapX <= box.x || x >= box.x + box.width + gapX) continue;
      if (y + height + gapY > box.y) y = Math.max(y, box.y + box.height + gapY);
    }
    node.position = { x, y };
    placed.push({ x, y, width, height });
    placed.sort((a, b) => a.y - b.y);
  }
}

function fitGroups(groups: ArchGroupFlowNode[], components: ArchComponentFlowNode[]) {
  for (const group of groups) {
    const children = components.filter(node => node.parentId === group.id);
    for (const child of children) {
      child.position.x = Math.max(GROUP_INSET, child.position.x);
      child.position.y = Math.max(GROUP_PADDING_TOP, child.position.y);
    }
    separate(children, COLUMN_GAP, LAYER_GAP);
    const size = dimensions(group);
    group.style = {
      width: Math.max(size.width, GROUP_MIN_WIDTH, ...children.map(c => c.position.x + ARCH_NODE_WIDTH + GROUP_INSET)),
      height: Math.max(size.height, GROUP_EMPTY_HEIGHT, ...children.map(c => c.position.y + ARCH_NODE_HEIGHT + GROUP_INSET)),
    };
  }
  separate([...groups, ...components.filter(node => !node.parentId)], GROUP_GAP, GROUP_GAP);
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Calcula el layout ELK (layered, DOWN) del grafo arquitectónico y devuelve
 * nodos/aristas compatibles con @xyflow/react. Los grupos son nodos padre;
 * los componentes cuelgan de su grupo con posiciones relativas (extent parent).
 * Las aristas con extremos inexistentes se ignoran.
 */
export async function computeElkLayout(graph: ArchitectureGraph): Promise<ArchFlowLayoutResult> {
  if (graph.nodes.length === 0 && graph.groups.length === 0) {
    return { nodes: [], edges: [] };
  }

  const groupIds = new Set(graph.groups.map(group => group.id));
  const nodeIds = new Set(graph.nodes.map(node => node.id));
  const colorIndexByGroup = new Map(graph.groups.map((group, index) => [group.id, index]));

  const childrenByGroup = new Map<string, DiagramNode[]>();
  const ungrouped: DiagramNode[] = [];
  for (const node of graph.nodes) {
    if (node.groupId && groupIds.has(node.groupId)) {
      const siblings = childrenByGroup.get(node.groupId) ?? [];
      siblings.push(node);
      childrenByGroup.set(node.groupId, siblings);
    } else {
      ungrouped.push(node);
    }
  }

  const validEdges = graph.edges.filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to));

  const toElkLeaf = (node: DiagramNode): ElkNode => ({
    id: node.id,
    width: ARCH_NODE_WIDTH,
    height: ARCH_NODE_HEIGHT,
  });

  const elkGraph: ElkNode = {
    id: 'layout:root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.separateConnectedComponents': 'true',
      'elk.spacing.componentComponent': String(GROUP_GAP),
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
      'elk.spacing.nodeNode': String(COLUMN_GAP),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_GAP),
      'elk.layered.spacing.edgeNodeBetweenLayers': '24',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '16',
    },
    children: [
      ...graph.groups.map(
        (group): ElkNode => ({
          id: groupKey(group.id),
          layoutOptions: {
            'elk.padding': `[top=${GROUP_PADDING_TOP},left=${GROUP_INSET},bottom=${GROUP_INSET},right=${GROUP_INSET}]`,
            'elk.spacing.nodeNode': String(COLUMN_GAP),
            'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_GAP),
          },
          children: (childrenByGroup.get(group.id) ?? []).map(toElkLeaf),
        })
      ),
      ...ungrouped.map(toElkLeaf),
    ],
    edges: validEdges.map((edge, index) => ({
      id: `elk-edge-${index}`,
      sources: [edge.from],
      targets: [edge.to],
    })),
  };

  const layout = await elk.layout(elkGraph);

  type LaidOut = { x: number; y: number; width?: number; height?: number };
  const laidOut = new Map<string, LaidOut>();
  const collect = (nodes: ElkNode[] | undefined): void => {
    for (const node of nodes ?? []) {
      laidOut.set(node.id, {
        x: finiteOr(node.x, 0),
        y: finiteOr(node.y, 0),
        width: node.width,
        height: node.height,
      });
      collect(node.children);
    }
  };
  collect(layout.children);

  const groupNodes: ArchGroupFlowNode[] = graph.groups.map(group => {
    const pos = laidOut.get(groupKey(group.id));
    const nodeCount = (childrenByGroup.get(group.id) ?? []).length;
    return {
      id: groupKey(group.id),
      type: 'archGroup',
      selectable: false,
      focusable: false,
      position: { x: pos?.x ?? 0, y: pos?.y ?? 0 },
      style: {
        width: positiveOr(pos?.width, GROUP_MIN_WIDTH),
        height: positiveOr(
          pos?.height,
          nodeCount > 0 ? GROUP_PADDING_TOP + ARCH_NODE_HEIGHT + 40 : GROUP_EMPTY_HEIGHT
        ),
      },
      data: {
        label: group.label,
        groupId: group.id,
        colorIndex: colorIndexByGroup.get(group.id) ?? 0,
        nodeCount,
      },
    };
  });

  const componentNodes: ArchComponentFlowNode[] = graph.nodes.map(node => {
    const grouped = node.groupId !== null && groupIds.has(node.groupId);
    const pos = laidOut.get(node.id);
    return {
      id: node.id,
      type: 'archNode',
      position: { x: pos?.x ?? 0, y: pos?.y ?? 0 },
      ...(grouped
        ? { parentId: groupKey(node.groupId as string), extent: 'parent' as const }
        : {}),
      width: ARCH_NODE_WIDTH,
      height: ARCH_NODE_HEIGHT,
      data: {
        node,
        groupId: grouped ? node.groupId : null,
        colorIndex: grouped ? (colorIndexByGroup.get(node.groupId as string) ?? -1) : -1,
      },
    };
  });

  const usedEdgeIds = new Set<string>();
  const flowEdges: ArchFlowEdge[] = validEdges.map((edge: DiagramEdge) => {
    const baseId = `edge:${edge.from}->${edge.to}`;
    let id = baseId;
    let suffix = 2;
    while (usedEdgeIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedEdgeIds.add(id);
    return {
      id,
      source: edge.from,
      target: edge.to,
      label: edge.label,
      type: 'smoothstep',
      data: { edge },
    };
  });

  fitGroups(groupNodes, componentNodes);

  // React Flow exige que el nodo padre aparezca antes que sus hijos.
  const nodes = [...groupNodes, ...componentNodes];
  const routes = routeEdges(layout, nodes, flowEdges);
  flowEdges.forEach((edge, index) => {
    if (edge.data && routes[index]) edge.data.points = routes[index];
  });
  return { nodes, edges: flowEdges };
}
