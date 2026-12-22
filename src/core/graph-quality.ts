import type { DetectedRelation } from './source-index';
import type { ArchitectureGraph } from '../types';

export interface GraphQualityReport {
  nodeCount: number;
  rawEdgeCount: number;
  validEdgeCount: number;
  droppedEdgeCount: number;
  isolatedNodeCount: number;
  isolatedRatio: number;
  connectedComponents: number;
  evidenceCoverage: number;
  errors: string[];
  warnings: string[];
}

/** Reporte de cobertura de archivos conocidos por los nodos del grafo. */
export interface GraphCoverageReport {
  /** Rutas de nodos que existen en knownPaths (sin duplicados, ordenadas). */
  coveredPaths: string[];
  /** Rutas conocidas sin nodo, agrupadas por primer segmento de directorio. */
  missingPaths: Record<string, string[]>;
  /** Proporción de rutas conocidas cubiertas (0 si no hay rutas conocidas). */
  coverageRatio: number;
  /** Cantidad total de rutas conocidas evaluadas. */
  knownCount: number;
}

/**
 * Cobertura de archivos: intersección de las rutas de los nodos con knownPaths.
 * Los nodos con path null o fuera de knownPaths no cuentan como cobertura.
 */
export function graphCoverage(graph: ArchitectureGraph, knownPaths: Set<string>): GraphCoverageReport {
  const covered = new Set<string>();
  for (const node of graph.nodes) {
    if (node.path && knownPaths.has(node.path)) covered.add(node.path);
  }
  const missingPaths: Record<string, string[]> = {};
  for (const path of [...knownPaths].sort()) {
    if (covered.has(path)) continue;
    const segment = path.split('/')[0];
    (missingPaths[segment] ??= []).push(path);
  }
  const knownCount = knownPaths.size;
  return {
    coveredPaths: [...covered].sort(),
    missingPaths,
    coverageRatio: knownCount ? covered.size / knownCount : 0,
    knownCount,
  };
}

/** Metadatos de generación persistidos dentro del graphJson cacheado. */
export interface GraphQualityMetadata {
  /** Reporte de calidad del intento que produjo el grafo persistido. */
  report: GraphQualityReport;
  /** Cobertura de archivos conocidos por los nodos del grafo. */
  coverage: GraphCoverageReport;
  /** Intento (1-based) que produjo el grafo final. */
  attempts: number;
  /** Tier de tamaño del proyecto (0: ≤50, 1: ≤150, 2: >150 rutas conocidas). */
  tier: number;
  /** Versión del generador; si difiere de la actual, el caché se trata como obsoleto. */
  generationVersion?: number;
}

/** Componentes débiles. Un bucle no conecta dos módulos distintos. */
export function graphQuality(
  graph: ArchitectureGraph,
  rawEdgeCount = graph.edges.length,
): GraphQualityReport {
  const neighbors = new Map(graph.nodes.map(n => [n.id, new Set<string>()]));
  let evidenced = 0;
  for (const edge of graph.edges) {
    if (edge.evidencePath) evidenced++;
    if (edge.from === edge.to) continue;
    neighbors.get(edge.from)?.add(edge.to);
    neighbors.get(edge.to)?.add(edge.from);
  }
  const visited = new Set<string>();
  let connectedComponents = 0;
  let isolatedNodeCount = 0;
  for (const [id, adjacent] of neighbors) {
    if (!adjacent.size) isolatedNodeCount++;
    if (visited.has(id)) continue;
    connectedComponents++;
    const stack = [id];
    while (stack.length) {
      const next = stack.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      for (const target of neighbors.get(next) ?? []) stack.push(target);
    }
  }
  const nodeCount = graph.nodes.length;
  const validEdgeCount = graph.edges.length;
  const droppedEdgeCount = rawEdgeCount - validEdgeCount;
  const isolatedRatio = nodeCount ? isolatedNodeCount / nodeCount : 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!nodeCount) errors.push('empty_graph');
  if (nodeCount > 1 && rawEdgeCount && !validEdgeCount) errors.push('all_edges_discarded');
  if (nodeCount > 1 && isolatedRatio === 1) errors.push('no_connections');
  if (nodeCount > 1 && isolatedRatio > 0.4) warnings.push('many_isolated');
  if (nodeCount > 1 && droppedEdgeCount > rawEdgeCount / 2) warnings.push('many_discarded');
  if (connectedComponents > 1) warnings.push('disconnected');
  return {
    nodeCount, rawEdgeCount, validEdgeCount, droppedEdgeCount, isolatedNodeCount,
    isolatedRatio, connectedComponents, evidenceCoverage: validEdgeCount ? evidenced / validEdgeCount : 0,
    errors, warnings,
  };
}

/** Solo se usan relaciones cuyo origen y destino ya estaban en el contexto auditado. */
export function graphEvidence(graph: ArchitectureGraph, relations: DetectedRelation[], approved: string) {
  return directLinks(graph, relations.filter(r => approved.includes(r.fromPath) && approved.includes(r.toPath)));
}

function directLinks(graph: ArchitectureGraph, relations: DetectedRelation[]) {
  const ids = new Map<string, string>();
  for (const node of graph.nodes) {
    if (node.path) ids.set(node.path, ids.has(node.path) ? '' : node.id);
  }
  const links: Array<{ from: string; to: string; kind: DetectedRelation['kind'] }> = [];
  const seen = new Set<string>();
  for (const { fromPath, toPath, kind } of relations) {
    const from = ids.get(fromPath);
    const to = ids.get(toPath);
    if (!from || !to || from === to) continue;
    const key = [from, to, kind].join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ from, to, kind });
  }
  return links;
}

/** Índice que se muestra en la auditoría y se usa para reparar el mismo envío. */
export function architectureIndex(relations: DetectedRelation[], treeText: string, excerpts: string[]) {
  const visible = new Set(treeText.split('\n').map(line => line.slice(2)));
  const selected = new Set(excerpts);
  const rank = (r: DetectedRelation) =>
    (isRuntimeLink(r) ? 10 : 0) +
    (selected.has(r.fromPath) ? 4 : 0) + (selected.has(r.toPath) ? 2 : 0) + Number(r.kind === 'call');
  const ordered = relations
    .filter(r => visible.has(r.fromPath) && visible.has(r.toPath))
    .sort((a, b) => rank(b) - rank(a) || a.fromPath.localeCompare(b.fromPath) ||
      a.toPath.localeCompare(b.toPath) || (a.line ?? 0) - (b.line ?? 0));
  const included: DetectedRelation[] = [];
  const seen = new Set<string>();
  let indexText = '';
  for (const r of ordered) {
    const key = [r.fromPath, r.toPath, r.kind].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    const location = r.line ? ':' + r.line : '';
    const row = `${r.fromPath}${location} --${r.kind}--> ${r.toPath}\n`;
    if (indexText.length + row.length > 9000) continue;
    indexText += row;
    included.push(r);
  }
  return { indexText, relations: included };
}

export function isRuntimeLink(r: DetectedRelation) {
  return ['spawn', 'ffi'].includes(r.kind);
}

/** Componentes débiles actualizables mientras se añaden conexiones. */
export function components(graph: ArchitectureGraph) {
  const parent = new Map(graph.nodes.map(n => [n.id, n.id]));
  function root(id: string): string {
    const next = parent.get(id);
    return !next || next === id ? id : root(next);
  }
  function join(a: string, b: string) {
    parent.set(root(a), root(b));
  }
  for (const e of graph.edges) join(e.from, e.to);
  return { root, join };
}

/** Primero unir islas, después completar relaciones dentro de cada componente. */
export function restoreConnections(graph: ArchitectureGraph, relations: DetectedRelation[], maxEdges: number): ArchitectureGraph {
  const edges = [...graph.edges];
  const { root, join } = components(graph);
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const links = directLinks(graph, relations);
  const labels: Record<DetectedRelation['kind'], string> = {
    import: 'import', module: 'mod', call: 'call', spawn: 'spawn', ffi: 'FFI',
  };
  for (const bridgesOnly of [true, false]) {
    for (const { from, to, kind } of links) {
      if (edges.length >= Math.min(maxEdges, 100)) break;
      if (bridgesOnly && root(from) === root(to)) continue;
      if (edges.some(e => e.from === from && e.to === to)) continue;
      edges.push({ from, to, style: 'solid', label: kind === 'spawn' && nodes.get(from)!.path?.endsWith('pyproject.toml') ? 'entry point' : labels[kind],
        evidencePath: nodes.get(from)!.path });
      join(from, to);
    }
  }
  return { ...graph, edges };
}
