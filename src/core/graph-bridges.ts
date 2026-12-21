import type { ArchitectureGraph, FileEntry } from '../types';
import { components, graphQuality, isRuntimeLink, restoreConnections } from './graph-quality';
import { buildSourceIndex, type DetectedRelation } from './source-index';
import { runtimeLinks } from './runtime-links';
import { isNoise, isSensitive } from './scoring';

// Estos archivos son candidatos de lectura, nunca evidencia por su nombre.
export function runtimeCandidates(paths: string[]) {
  const boundary = /(?:^|\/)(?:pyproject\.toml|Cargo\.toml|(?:python_binding|lib|child|process|spawn|session)\.rs|(?:runtime|stdio|_native|bindings)\.py)$/;
  const candidates = paths.filter(p => boundary.test(p));
  const packages = new Set(candidates.filter(p => p.endsWith('/runtime.py')).map(p => p.slice(0, -'runtime.py'.length) + '__init__.py'));
  return [...candidates, ...paths.filter(p => packages.has(p))].slice(0, 20);
}

/** Buscar el camino débil más corto entre componentes. Cada tramo conserva
 * su sentido original. Nunca convertir A → B → C en A → C. */
export function addBridges(graph: ArchitectureGraph, relations: DetectedRelation[], allowed: Set<string>) {
  // Compartir un manifiesto no implica que dos comandos se comuniquen.
  relations = relations.filter(r => allowed.has(r.fromPath) && allowed.has(r.toPath) &&
    !(r.kind === 'spawn' && r.fromPath.endsWith('pyproject.toml')));
  const adjacent = new Map<string, Set<string>>();
  for (const r of [...relations].sort((a, b) => Number(isRuntimeLink(b)) - Number(isRuntimeLink(a)))) {
    for (const [a, b] of [[r.fromPath, r.toPath], [r.toPath, r.fromPath]]) {
      if (!adjacent.has(a)) adjacent.set(a, new Set());
      adjacent.get(a)!.add(b);
    }
  }
  let result = restoreConnections(graph, relations, 100);
  const limit = Math.min(60, graph.nodes.length + 8);
  while (result.nodes.length < limit && result.edges.length < 100) {
    const { root } = components(result);
    const owners = new Map<string, string>();
    for (const n of result.nodes) {
      if (n.path) owners.set(n.path, owners.has(n.path) ? '' : root(n.id));
    }
    let best: string[] | undefined;
    for (const [start, owner] of owners) {
      if (!owner) continue;
      const seen = new Set([start]);
      const queue = [[start]];
      for (let i = 0; i < queue.length; i++) {
        const path = queue[i];
        if (path.length >= (best ? best.length - 1 : 6)) break;
        for (const next of adjacent.get(path.at(-1)!) ?? []) {
          if (seen.has(next)) continue;
          seen.add(next);
          if (owners.has(next)) {
            if (owners.get(next) && owners.get(next) !== owner && path.length > 1) {
              best = [...path, next];
            }
          } else queue.push([...path, next]);
        }
      }
    }
    if (!best || result.nodes.length + best.length - 2 > limit || result.edges.length + best.length - 1 > 100) break;
    const nodes = [...result.nodes];
    for (const path of best.slice(1, -1)) {
      let id = 'bridge_' + nodes.length;
      while (nodes.some(n => n.id === id)) id += '_';
      const groupId = result.nodes.filter(n => n.path && n.groupId)
        .map(n => ({ groupId: n.groupId, depth: commonDirectory(n.path!, path) }))
        .sort((a, b) => b.depth - a.depth)[0];
      nodes.push({
        id, path, groupId: groupId?.depth ? groupId.groupId : null, shape: 'box',
        label: path.split('/').slice(-2).join('/').slice(-96), summary: path.slice(0, 600),
      });
    }
    result = restoreConnections({ ...result, nodes }, relations, 100);
  }
  return result;
}

function commonDirectory(a: string, b: string) {
  const left = a.split('/'), right = b.split('/');
  let depth = 0;
  while (depth < Math.min(left.length, right.length) - 1 && left[depth] === right[depth]) depth++;
  return depth;
}

/** Análisis local acotado. Ningún contenido de esta lectura se envía al modelo. */
export async function enrichLocalGraph(graph: ArchitectureGraph, entries: FileEntry[],
  read: (paths: string[]) => Promise<Record<string, string>>) {
  if (graphQuality(graph).connectedComponents < 2) return graph;
  const paths = entries.filter(f => !f.isDir && f.size <= 512 * 1024 && !isNoise(f.path) && !isSensitive(f.path))
    .map(f => f.path);
  const allowed = new Set(paths);
  const selected = graph.nodes.flatMap(n => n.path && allowed.has(n.path) ? [n.path] : []);
  if (!selected.length) return graph;
  const dirs = new Set(selected.map(p => p.slice(0, p.lastIndexOf('/') + 1)));
  const nearby = paths.filter(p => /(?:^|\/)(mod\.rs|__init__\.py|index\.tsx?|[\w]+_server\.py)$/.test(p)
    && dirs.has(p.slice(0, p.lastIndexOf('/') + 1)));
  const requested = [...new Set([...selected, ...runtimeCandidates(paths), ...nearby])].slice(0, 80);
  const contents = await read(requested);
  // El HashMap del backend no garantiza el orden de sus claves.
  const files = Object.fromEntries(requested.filter(p => typeof contents[p] === 'string').map(p => [p, contents[p]]));
  const { relations } = buildSourceIndex(files, paths);
  return addBridges(graph, [...runtimeLinks(files, paths, relations), ...relations], new Set(Object.keys(files)));
}
