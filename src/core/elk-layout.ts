import ELK from 'elkjs/lib/elk.bundled.js';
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

const elk = new ELK();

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
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.separateConnectedComponents': 'true',
      'elk.spacing.componentComponent': '48',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
      'elk.spacing.nodeNode': '24',
      'elk.layered.spacing.nodeNodeBetweenLayers': '48',
      'elk.layered.spacing.edgeNodeBetweenLayers': '24',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '16',
    },
    children: [
      ...graph.groups.map(
        (group): ElkNode => ({
          id: group.id,
          layoutOptions: {
            'elk.padding': `[top=${GROUP_PADDING_TOP},left=20,bottom=20,right=20]`,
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
    const pos = laidOut.get(group.id);
    const nodeCount = (childrenByGroup.get(group.id) ?? []).length;
    return {
      id: group.id,
      type: 'archGroup',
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
        ? { parentId: node.groupId as string, extent: 'parent' as const }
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
    const baseId = `${edge.from}->${edge.to}`;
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

  // Garantiza que ningún par de contenedores/nodos raíz se solape tras ELK.
  const TOP_LEVEL_GAP = 36;
  const topLevelNodes: ArchFlowNode[] = [
    ...groupNodes,
    ...componentNodes.filter(node => !node.parentId),
  ];
  const getBox = (node: ArchFlowNode) => ({
    x: node.position.x,
    y: node.position.y,
    w:
      typeof node.style?.width === 'number'
        ? node.style.width
        : typeof node.width === 'number'
          ? node.width
          : ARCH_NODE_WIDTH,
    h:
      typeof node.style?.height === 'number'
        ? node.style.height
        : typeof node.height === 'number'
          ? node.height
          : ARCH_NODE_HEIGHT,
  });
  topLevelNodes.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
  for (let i = 0; i < topLevelNodes.length; i += 1) {
    for (let j = i + 1; j < topLevelNodes.length; j += 1) {
      const a = getBox(topLevelNodes[i]);
      const b = getBox(topLevelNodes[j]);
      const overlapX = a.x < b.x + b.w + TOP_LEVEL_GAP && a.x + a.w + TOP_LEVEL_GAP > b.x;
      const overlapY = a.y < b.y + b.h + TOP_LEVEL_GAP && a.y + a.h + TOP_LEVEL_GAP > b.y;
      if (overlapX && overlapY) {
        topLevelNodes[j].position = {
          x: topLevelNodes[j].position.x,
          y: a.y + a.h + TOP_LEVEL_GAP,
        };
      }
    }
  }

  // React Flow exige que el nodo padre aparezca antes que sus hijos.
  return { nodes: [...groupNodes, ...componentNodes], edges: flowEdges };
}
