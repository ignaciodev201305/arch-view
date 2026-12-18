import type { ArchitectureGraph } from '../types';

/**
 * Diagnóstico de salud estructural determinista sobre `ArchitectureGraph`.
 *
 * Misma lógica que la vista de salud del canvas: ciclos (Tarjan), módulos
 * dios por grado alto y nodos huérfanos aislados. Sin aleatoriedad ni
 * dependencias del orden de entrada: todos los listados salen ordenados.
 */

/** Umbral por defecto de grado total para considerar un módulo como god module. */
export const GOD_MODULE_DEGREE_THRESHOLD = 6;

export type ArchHealthFindingKind = 'cycle' | 'god-module' | 'orphan';

export interface ArchNodeMetrics {
  nodeId: string;
  label: string;
  fanIn: number;
  fanOut: number;
  /** Grado total: fanIn + fanOut (un auto-bucle cuenta en ambos). */
  degree: number;
}

export interface ArchCycleFinding {
  kind: 'cycle';
  id: string;
  /** Nodos del componente fuertemente conexo, ordenados por id. */
  nodeIds: string[];
}

export interface ArchGodModuleFinding {
  kind: 'god-module';
  id: string;
  nodeId: string;
  label: string;
  fanIn: number;
  fanOut: number;
  degree: number;
}

export interface ArchOrphanFinding {
  kind: 'orphan';
  id: string;
  nodeId: string;
  label: string;
}

export type ArchHealthFinding =
  | ArchCycleFinding
  | ArchGodModuleFinding
  | ArchOrphanFinding;

export interface ArchCycleEdge {
  from: string;
  to: string;
}

export interface ArchHealthReport {
  /** Todos los hallazgos: ciclos, después god modules, después huérfanos. */
  findings: ArchHealthFinding[];
  cycles: ArchCycleFinding[];
  godModules: ArchGodModuleFinding[];
  orphans: ArchOrphanFinding[];
  /** Métricas por nodo (ids únicos), ordenadas por nodeId. */
  metrics: ArchNodeMetrics[];
  /** Nodos en algún ciclo, ordenados por id. */
  cycleNodeIds: string[];
  /** Nodos god module, ordenados por id. */
  godModuleNodeIds: string[];
  /** Nodos huérfanos, ordenados por id. */
  orphanNodeIds: string[];
  /** Aristas internas a un ciclo (incluye auto-bucles), sin duplicados y ordenadas. */
  cycleEdges: ArchCycleEdge[];
  counts: { cycles: number; godModules: number; orphans: number; total: number };
  isHealthy: boolean;
}

export interface ArchHealthOptions {
  /**
   * Grado total mínimo (fanIn + fanOut) para marcar un god module.
   * Por defecto {@link GOD_MODULE_DEGREE_THRESHOLD}. Valores no finitos o
   * menores que 1 se sustituyen por el predeterminado.
   */
  godModuleDegreeThreshold?: number;
}

function resolveThreshold(value: number | undefined): number {
  if (value === undefined) return GOD_MODULE_DEGREE_THRESHOLD;
  const floored = Math.floor(value);
  return Number.isFinite(floored) && floored >= 1 ? floored : GOD_MODULE_DEGREE_THRESHOLD;
}

/**
 * Componentes fuertemente conexos (Tarjan iterativo) sobre ids ordenados.
 * La adyacencia usa vecinos distintos ordenados, así el resultado no depende
 * del orden de las aristas ni de duplicados.
 */
function stronglyConnectedComponents(
  nodeIds: string[],
  adjacency: Map<string, string[]>,
): string[][] {
  const indexOf = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  interface Frame {
    node: string;
    nextNeighbor: number;
  }

  for (const root of nodeIds) {
    if (indexOf.has(root)) continue;
    const work: Frame[] = [{ node: root, nextNeighbor: 0 }];
    indexOf.set(root, counter);
    lowlink.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);

    while (work.length > 0) {
      const frame = work[work.length - 1];
      const neighbors = adjacency.get(frame.node) ?? [];
      if (frame.nextNeighbor < neighbors.length) {
        const neighbor = neighbors[frame.nextNeighbor];
        frame.nextNeighbor += 1;
        if (!indexOf.has(neighbor)) {
          indexOf.set(neighbor, counter);
          lowlink.set(neighbor, counter);
          counter += 1;
          stack.push(neighbor);
          onStack.add(neighbor);
          work.push({ node: neighbor, nextNeighbor: 0 });
        } else if (onStack.has(neighbor)) {
          lowlink.set(
            frame.node,
            Math.min(lowlink.get(frame.node) ?? 0, indexOf.get(neighbor) ?? 0),
          );
        }
      } else {
        work.pop();
        const parent = work[work.length - 1];
        if (parent) {
          lowlink.set(
            parent.node,
            Math.min(lowlink.get(parent.node) ?? 0, lowlink.get(frame.node) ?? 0),
          );
        }
        if ((lowlink.get(frame.node) ?? 0) === (indexOf.get(frame.node) ?? 0)) {
          const component: string[] = [];
          for (;;) {
            const member = stack.pop();
            if (member === undefined) break;
            onStack.delete(member);
            component.push(member);
            if (member === frame.node) break;
          }
          component.sort();
          components.push(component);
        }
      }
    }
  }

  return components;
}

/**
 * Analiza la salud estructural de un grafo arquitectónico de forma pura y
 * determinista. Las aristas con extremos inexistentes se ignoran (igual que
 * en el layout ELK) y los ids de nodo duplicados se tratan una sola vez.
 *
 * - Ciclo: SCC con más de un nodo, o un nodo con auto-bucle.
 * - God module: grado total (fanIn + fanOut) >= umbral (defecto 6).
 * - Huérfano: fanIn === 0 && fanOut === 0.
 */
export function analyzeArchitectureHealth(
  graph: ArchitectureGraph,
  options?: ArchHealthOptions,
): ArchHealthReport {
  const threshold = resolveThreshold(options?.godModuleDegreeThreshold);

  // Nodos únicos en orden de id; ante duplicados gana la primera etiqueta.
  const labelById = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!labelById.has(node.id)) labelById.set(node.id, node.label);
  }
  const nodeIds = [...labelById.keys()].sort();
  const known = new Set(nodeIds);

  const fanInById = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  const fanOutById = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  const neighborSets = new Map<string, Set<string>>(nodeIds.map((id) => [id, new Set<string>()]));
  const selfLoopIds = new Set<string>();
  const validEdges: ArchCycleEdge[] = [];

  for (const edge of graph.edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) continue;
    validEdges.push({ from: edge.from, to: edge.to });
    fanOutById.set(edge.from, (fanOutById.get(edge.from) ?? 0) + 1);
    fanInById.set(edge.to, (fanInById.get(edge.to) ?? 0) + 1);
    neighborSets.get(edge.from)?.add(edge.to);
    if (edge.from === edge.to) selfLoopIds.add(edge.from);
  }

  const adjacency = new Map<string, string[]>(
    nodeIds.map((id) => [id, [...(neighborSets.get(id) ?? [])].sort()]),
  );

  const metrics: ArchNodeMetrics[] = nodeIds.map((id) => {
    const fanIn = fanInById.get(id) ?? 0;
    const fanOut = fanOutById.get(id) ?? 0;
    return { nodeId: id, label: labelById.get(id) ?? id, fanIn, fanOut, degree: fanIn + fanOut };
  });

  // Ciclos: SCC > 1 nodo, o SCC unitaria con auto-bucle. Orden: primer id.
  const cycles: ArchCycleFinding[] = stronglyConnectedComponents(nodeIds, adjacency)
    .filter((component) => component.length > 1 || selfLoopIds.has(component[0]))
    .map((nodeIdsIn) => ({
      kind: 'cycle' as const,
      id: `cycle:${nodeIdsIn.join(',')}`,
      nodeIds: nodeIdsIn,
    }))
    .sort((a, b) => {
      const first = a.nodeIds[0].localeCompare(b.nodeIds[0]);
      return first !== 0 ? first : a.nodeIds.join(',').localeCompare(b.nodeIds.join(','));
    });

  const cycleNodeSet = new Set(cycles.flatMap((cycle) => cycle.nodeIds));

  // Aristas internas a un ciclo: ambos extremos comparten hallazgo de ciclo.
  const cycleIndexByNode = new Map<string, number>();
  cycles.forEach((cycle, index) => {
    for (const id of cycle.nodeIds) cycleIndexByNode.set(id, index);
  });
  const cycleEdgeKeys = new Set<string>();
  const cycleEdges: ArchCycleEdge[] = [];
  for (const edge of validEdges) {
    const cycleIndex = cycleIndexByNode.get(edge.from);
    if (cycleIndex !== undefined && cycleIndex === cycleIndexByNode.get(edge.to)) {
      const key = `${edge.from}->${edge.to}`;
      if (!cycleEdgeKeys.has(key)) {
        cycleEdgeKeys.add(key);
        cycleEdges.push(edge);
      }
    }
  }
  cycleEdges.sort((a, b) => {
    const from = a.from.localeCompare(b.from);
    return from !== 0 ? from : a.to.localeCompare(b.to);
  });

  const godModules: ArchGodModuleFinding[] = metrics
    .filter((metric) => metric.degree >= threshold)
    .map((metric) => ({
      kind: 'god-module' as const,
      id: `god-module:${metric.nodeId}`,
      nodeId: metric.nodeId,
      label: metric.label,
      fanIn: metric.fanIn,
      fanOut: metric.fanOut,
      degree: metric.degree,
    }))
    .sort((a, b) => b.degree - a.degree || a.nodeId.localeCompare(b.nodeId));

  const orphans: ArchOrphanFinding[] = metrics
    .filter((metric) => metric.fanIn === 0 && metric.fanOut === 0)
    .map((metric) => ({
      kind: 'orphan' as const,
      id: `orphan:${metric.nodeId}`,
      nodeId: metric.nodeId,
      label: metric.label,
    }))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  const findings: ArchHealthFinding[] = [...cycles, ...godModules, ...orphans];
  const total = findings.length;

  return {
    findings,
    cycles,
    godModules,
    orphans,
    metrics,
    cycleNodeIds: [...cycleNodeSet].sort(),
    godModuleNodeIds: godModules.map((finding) => finding.nodeId).sort(),
    orphanNodeIds: orphans.map((finding) => finding.nodeId),
    cycleEdges,
    counts: { cycles: cycles.length, godModules: godModules.length, orphans: orphans.length, total },
    isHealthy: total === 0,
  };
}
