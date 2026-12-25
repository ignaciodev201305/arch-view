import type { FileEntry } from '../types';
import { architectureIndex } from './graph-quality';
import { buildSourceIndex } from './source-index';
import { buildExcerpts } from './source-excerpt';
import { isNoise, isSensitive, selectFilesForContext } from './scoring';

/**
 * Alcance por prefijo de ruta para el detalle LLM bajo demanda (drill-down
 * de carpetas). Módulo puro salvo la lectura de archivos, que se inyecta
 * como callback (mismo patrón que enrichLocalGraph).
 */

/** Tope de archivos focales enviados al prompt, igual que el flujo de grupo. */
const MAX_FOCUS_FILES = 16;

/** Normaliza un prefijo de carpeta: sin barras finales. */
export function normalizePathPrefix(prefix: string): string {
  return prefix.replace(/\/+$/, '');
}

/**
 * ¿La ruta queda bajo el prefijo de carpeta? Coincidencia por segmento
 * completo: "src/core" no incluye "src/corex".
 */
export function isPathUnderPrefix(path: string, prefix: string): boolean {
  const normalized = normalizePathPrefix(prefix);
  if (!normalized) return false;
  return path === normalized || path.startsWith(normalized + '/');
}

/** Directorio de una ruta de archivo; null si está en la raíz del proyecto. */
export function directoryOfPath(path: string): string | null {
  const index = path.lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : null;
}

/** Clave de persistencia de la wiki de carpeta en los comandos subsystem_wiki_*. */
export function pathWikiGroupId(prefix: string): string {
  return `path:${normalizePathPrefix(prefix)}`;
}

/** Archivos (no directorios) del proyecto que quedan bajo el prefijo. */
export function selectFilesUnderPrefix(files: FileEntry[], prefix: string): FileEntry[] {
  return files.filter((f) => !f.isDir && isPathUnderPrefix(f.path, prefix));
}

export interface PathScopeContext {
  /** Etiqueta legible del alcance (el prefijo normalizado). */
  groupLabel: string;
  /** Rutas focales enviadas al prompt (tope MAX_FOCUS_FILES). */
  focusPaths: string[];
  /** Árbol de archivos solo del alcance. */
  treeText: string;
  /** Excerpts e índice solo del alcance. */
  sourceFilesText: string;
  /** Universo de rutas válidas: solo las del alcance (fuerza subgrafo ⊆ prefijo). */
  knownPaths: Set<string>;
}

/**
 * Construye las entradas del prompt de la mini-wiki para un prefijo de ruta.
 * Devuelve null si no hay archivos bajo el prefijo. Todo el contenido
 * (focales, árbol, índice y excerpts) queda limitado al alcance.
 */
export async function buildPathScopeContext(params: {
  files: FileEntry[];
  prefix: string;
  read: (paths: string[]) => Promise<Record<string, string>>;
}): Promise<PathScopeContext | null> {
  const prefix = normalizePathPrefix(params.prefix);
  const scoped = selectFilesUnderPrefix(params.files, prefix);
  if (!prefix || scoped.length === 0) return null;

  const scopedPaths = scoped.map((f) => f.path).sort();
  // Los archivos sensibles (p. ej. config/prod.env, secrets/settings.ini,
  // certs/server.crt) y el ruido nunca entran en focusPaths ni, por tanto, en
  // sourceFilesText: mismo filtro que selectFilesForContext.
  const focusPaths = scopedPaths
    .filter((p) => !isNoise(p) && !isSensitive(p))
    .slice(0, MAX_FOCUS_FILES);
  const contents = await params.read(focusPaths);
  const files = Object.fromEntries(
    focusPaths.filter((p) => typeof contents[p] === 'string').map((p) => [p, contents[p]]),
  );

  // Árbol solo del alcance, reutilizando el constructor del flujo principal.
  const selection = selectFilesForContext(scoped);
  // Índice filtrado por las rutas visibles del árbol del alcance.
  const index = buildSourceIndex(files, scopedPaths);
  const evidence = architectureIndex(index.relations, selection.treeText, focusPaths);
  const excerpts = buildExcerpts(files, focusPaths, evidence.indexText);

  return {
    groupLabel: prefix,
    focusPaths,
    treeText: selection.treeText,
    sourceFilesText: excerpts.sourceFilesText,
    // knownPaths también excluye sensibles: el modelo no debe poder
    // referenciarlas como rutas válidas del subgrafo.
    knownPaths: new Set(scopedPaths.filter((p) => !isSensitive(p))),
  };
}
