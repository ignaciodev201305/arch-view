import type { ArchitectureGraph, DiagramEdge } from '../types';
import type { Locale } from '../i18n/types';

/**
 * Derivación determinista de subgrafos desde el grafo cacheado.
 * Módulo puro: sin llamadas al proveedor, sin efectos y sin mutar el original.
 */

/** Selección de la vista derivada. */
export type SubgraphSelection =
  | { groupId: string }
  | { pathPrefix: string }
  | { nodeId: string; hops: 1 | 2 };

/** Arista que cruza el límite de la selección, colapsada por par (from, to). */
export interface BoundaryEdge {
  from: string;
  to: string;
  count: number;
}

export interface DerivedSubgraph {
  graph: ArchitectureGraph;
  boundaryEdges: BoundaryEdge[];
}

/** Vecindad no dirigida por saltos; null si el nodo no existe en el grafo. */
function neighborhoodIds(graph: ArchitectureGraph, nodeId: string, hops: number): Set<string> | null {
  if (!graph.nodes.some((n) => n.id === nodeId)) return null;
  const adjacency = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
    adjacency.get(edge.from)!.add(edge.to);
    adjacency.get(edge.to)!.add(edge.from);
  }
  const selected = new Set([nodeId]);
  let frontier = [nodeId];
  for (let depth = 0; depth < hops; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of adjacency.get(id) ?? []) {
        if (!selected.has(neighbor)) {
          selected.add(neighbor);
          next.push(neighbor);
        }
      }
    }
    frontier = next;
  }
  return selected;
}

/**
 * Deriva un subgrafo del grafo dado según la selección.
 * - Conserva la explanation original con una nota de vista derivada.
 * - Filtra los grupos a los presentes, los nodos al subconjunto y solo
 *   aristas internas; las aristas externas se colapsan en boundaryEdges
 *   con conteo, sin inventar nodos.
 * - Selección inválida o vacía → grafo vacío con explanation explicativa
 *   (no es un error).
 * - Nunca muta el grafo original.
 */
export function deriveSubgraph(
  graph: ArchitectureGraph,
  selection: SubgraphSelection,
  locale: Locale = 'es',
): DerivedSubgraph {
  const en = locale === 'en';
  let selectedIds: Set<string> | null;
  let detail: string;

  if ('groupId' in selection) {
    const group = graph.groups.find((g) => g.id === selection.groupId);
    selectedIds = new Set(
      graph.nodes.filter((n) => n.groupId === selection.groupId).map((n) => n.id),
    );
    const label = group?.label ?? selection.groupId;
    detail = en ? `group "${label}"` : `grupo "${label}"`;
  } else if ('pathPrefix' in selection) {
    const prefix = selection.pathPrefix.replace(/\/+$/, '');
    // Coincidencia por segmento completo: "src/core" no incluye "src/corex".
    selectedIds = prefix
      ? new Set(
          graph.nodes
            .filter((n) => n.path && (n.path === prefix || n.path.startsWith(prefix + '/')))
            .map((n) => n.id),
        )
      : new Set();
    detail = en ? `folder "${prefix}"` : `carpeta "${prefix}"`;
  } else {
    selectedIds = neighborhoodIds(graph, selection.nodeId, selection.hops);
    detail = en
      ? `neighborhood of "${selection.nodeId}" (${selection.hops} hops)`
      : `vecindad de "${selection.nodeId}" (${selection.hops} saltos)`;
  }

  if (!selectedIds || selectedIds.size === 0) {
    return {
      graph: {
        explanation: en
          ? `Could not derive the view: the selection (${detail}) has no nodes in this graph.`
          : `No se pudo derivar la vista: la selección (${detail}) no tiene nodos en este grafo.`,
        groups: [],
        nodes: [],
        edges: [],
      },
      boundaryEdges: [],
    };
  }

  const nodes = graph.nodes.filter((n) => selectedIds.has(n.id)).map((n) => ({ ...n }));
  const presentGroupIds = new Set(
    nodes.map((n) => n.groupId).filter((g): g is string => g !== null),
  );
  const groups = graph.groups.filter((g) => presentGroupIds.has(g.id)).map((g) => ({ ...g }));

  const internalEdges: DiagramEdge[] = [];
  const boundary = new Map<string, BoundaryEdge>();
  for (const edge of graph.edges) {
    const fromIn = selectedIds.has(edge.from);
    const toIn = selectedIds.has(edge.to);
    if (fromIn && toIn) {
      internalEdges.push({ ...edge });
    } else if (fromIn !== toIn) {
      const key = `${edge.from}\0${edge.to}`;
      const existing = boundary.get(key);
      if (existing) existing.count++;
      else boundary.set(key, { from: edge.from, to: edge.to, count: 1 });
    }
  }

  const note = en ? `Derived view: ${detail}` : `Vista derivada: ${detail}`;
  return {
    graph: {
      explanation: `${graph.explanation}\n\n[${note}]`,
      groups,
      nodes,
      edges: internalEdges,
    },
    boundaryEdges: [...boundary.values()],
  };
}
