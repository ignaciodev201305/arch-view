import { z } from 'zod';
import type { ArchitectureGraph, DiagramNode, DiagramEdge } from '../types';

/**
 * Esquema Zod para validación estricta del grafo arquitectónico
 */
const DiagramGroupSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, 'group id must match ^[a-z][a-z0-9_]*$'),
  label: z.string().min(1).max(96, 'group label must be <= 96 chars'),
});

const DiagramNodeSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, 'node id must match ^[a-z][a-z0-9_]*$'),
  label: z.string().min(1).max(96, 'node label must be <= 96 chars'),
  groupId: z.string().regex(/^[a-z][a-z0-9_]*$/).nullable(),
  shape: z.enum(['box', 'database', 'queue', 'document', 'circle', 'hexagon']),
  path: z.string().nullable(),
  summary: z.string().min(1, 'summary is required').max(600, 'summary must be <= 600 chars'),
});

const DiagramEdgeSchema = z.object({
  from: z.string().regex(/^[a-z][a-z0-9_]*$/, 'edge from must match ^[a-z][a-z0-9_]*$'),
  to: z.string().regex(/^[a-z][a-z0-9_]*$/, 'edge to must match ^[a-z][a-z0-9_]*$'),
  label: z.string().max(80, 'edge label must be <= 80 chars'),
  style: z.enum(['solid', 'dashed']),
  evidencePath: z.string().nullable(),
});

const ArchitectureGraphSchema = z.object({
  explanation: z.string().min(10, 'explanation must be >= 10 chars').max(2000, 'explanation must be <= 2000 chars'),
  // Los topes cubren el tier de generación más grande (60 nodos / 110 aristas / 25 grupos).
  groups: z.array(DiagramGroupSchema).max(25, 'max 25 groups'),
  nodes: z.array(DiagramNodeSchema).max(60, 'max 60 nodes'),
  edges: z.array(DiagramEdgeSchema).max(110, 'max 110 edges'),
});

/**
 * Normaliza una ruta: quita ./ inicial y / final
 */
export function normalizePath(path: string): string {
  return path.replace(/^\.\//, '').replace(/\/$/, '');
}

/**
 * Valida y limpia el grafo contra el árbol real de archivos
 */
export function validateAndCleanGraph(
  raw: unknown,
  knownPaths: Set<string>
): { ok: true; graph: ArchitectureGraph; strippedPaths: string[] } | { ok: false; errors: string[] } {
  // Validación estructural con Zod
  const parseResult = ArchitectureGraphSchema.safeParse(raw);
  if (!parseResult.success) {
    const errors = parseResult.error.issues.map(i => `${i.path.join('.')}: ${i.message}`);
    return { ok: false, errors };
  }

  const graph = parseResult.data;
  const errors: string[] = [];
  const strippedPaths: string[] = [];

  // Verificar IDs únicos en grupos
  const groupIds = new Set<string>();
  for (const group of graph.groups) {
    if (groupIds.has(group.id)) {
      errors.push(`Duplicate group id: ${group.id}`);
    }
    groupIds.add(group.id);
  }

  // Verificar IDs únicos en nodos
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      errors.push(`Duplicate node id: ${node.id}`);
    }
    nodeIds.add(node.id);
  }

  // Verificar groupId válido en nodos
  for (const node of graph.nodes) {
    if (node.groupId && !groupIds.has(node.groupId)) {
      errors.push(`Node ${node.id} references non-existent groupId: ${node.groupId}`);
    }
  }

  // Verificar from/to válidos en edges
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.from)) {
      errors.push(`Edge references non-existent from node: ${edge.from}`);
    }
    if (!nodeIds.has(edge.to)) {
      errors.push(`Edge references non-existent to node: ${edge.to}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Limpiar paths inexistentes (no fallar, solo registrar)
  const cleanedNodes: DiagramNode[] = [];
  for (const node of graph.nodes) {
    let cleanedPath = node.path;
    if (cleanedPath) {
      const normalized = normalizePath(cleanedPath);
      if (!knownPaths.has(normalized)) {
        strippedPaths.push(`node.${node.id}.path: ${cleanedPath}`);
        cleanedPath = null;
      } else {
        cleanedPath = normalized;
      }
    }
    cleanedNodes.push({ ...node, path: cleanedPath });
  }

  const cleanedEdges: DiagramEdge[] = [];
  for (const edge of graph.edges) {
    let cleanedEvidence = edge.evidencePath;
    if (cleanedEvidence) {
      const normalized = normalizePath(cleanedEvidence);
      if (!knownPaths.has(normalized)) {
        strippedPaths.push(`edge.${edge.from}->${edge.to}.evidencePath: ${cleanedEvidence}`);
        cleanedEvidence = null;
      } else {
        cleanedEvidence = normalized;
      }
    }
    cleanedEdges.push({ ...edge, evidencePath: cleanedEvidence });
  }

  return {
    ok: true,
    graph: {
      ...graph,
      nodes: cleanedNodes,
      edges: cleanedEdges,
    },
    strippedPaths,
  };
}

export { ArchitectureGraphSchema, DiagramGroupSchema, DiagramNodeSchema, DiagramEdgeSchema };