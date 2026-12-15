import { countRedactionMarkers, redactSecrets } from '../core/source-excerpt';
import type {
  CodeSearchHit,
  HarnessContext,
  HarnessToolExecutors,
  ToolCallTrace,
} from './types';

const MAX_READ_LINES = 150;
const MAX_READ_CHARS = 8000;
const MAX_SEARCH_RESULTS = 25;

/**
 * Esquemas OpenAI de las herramientas locales de solo lectura expuestas al modelo.
 */
export const HARNESS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_code',
      description:
        'Busca una cadena (sin distinguir mayúsculas) en los archivos de texto del proyecto actual. Úsala para encontrar definiciones de funciones, componentes, rutas o símbolos.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Texto o símbolo exacto a buscar en el código fuente.',
          },
          max_results: {
            type: 'number',
            description: 'Máximo de coincidencias a devolver (1 a 25, por defecto 15).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Lee un rango de líneas numeradas de un archivo real del proyecto. Úsala después de ubicar un archivo relevante.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Ruta relativa exacta del archivo dentro del proyecto.',
          },
          start_line: {
            type: 'number',
            description: 'Línea inicial (base 1, por defecto 1).',
          },
          end_line: {
            type: 'number',
            description: 'Línea final inclusiva (máximo 150 líneas por llamada).',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_references',
      description:
        'Devuelve los archivos que importa una ruta y los archivos que la importan, usando el índice de referencias local.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Ruta relativa del archivo a inspeccionar.',
          },
        },
        required: ['path'],
      },
    },
  },
] as const;

/**
 * Crea ejecutores por defecto respaldados por comandos IPC seguros de Tauri.
 */
export function createTauriToolExecutors(projectPath: string): HarnessToolExecutors {
  return {
    async searchCode(query: string, maxResults = 15): Promise<CodeSearchHit[]> {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke<CodeSearchHit[]>('search_project_code', {
        projectPath,
        query,
        maxResults: Math.min(Math.max(1, maxResults), MAX_SEARCH_RESULTS),
      });
    },
    async readFile(path: string): Promise<string | null> {
      const { invoke } = await import('@tauri-apps/api/core');
      const map = await invoke<Record<string, string>>('read_project_files', {
        projectPath,
        relativePaths: [path],
      });
      return typeof map[path] === 'string' ? map[path] : null;
    },
  };
}

/**
 * Devuelve las herramientas disponibles para el contexto dado; omite get_references cuando no existe índice de referencias.
 */
export function getAvailableTools(context: HarnessContext) {
  const hasReferences = Object.keys(context.referencesByFile ?? {}).length > 0;
  if (!hasReferences) {
    return HARNESS_TOOLS.filter((tool) => tool.function.name !== 'get_references');
  }
  return HARNESS_TOOLS;
}

export interface ToolExecutionOutcome {
  output: string;
  trace: ToolCallTrace;
  fileRead?: string;
  redactedCount: number;
}

/**
 * Ejecuta una herramienta solicitada por el modelo aplicando validación de rutas y redacción de secretos.
 */
export async function executeHarnessTool(
  name: string,
  rawArgs: Record<string, unknown>,
  context: HarnessContext,
  executors: HarnessToolExecutors
): Promise<ToolExecutionOutcome> {
  const startedAt = performance.now();
  const knownSet = new Set(context.knownPaths);

  try {
    if (name === 'search_code') {
      const query = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';
      if (!query) {
        return {
          output: JSON.stringify({ error: 'El parámetro query es obligatorio.' }),
          trace: {
            name,
            args: rawArgs,
            durationMs: Math.round(performance.now() - startedAt),
            ok: false,
            summary: 'query vacío',
          },
          redactedCount: 0,
        };
      }
      const maxResults =
        typeof rawArgs.max_results === 'number' && Number.isFinite(rawArgs.max_results)
          ? Math.min(Math.max(1, Math.floor(rawArgs.max_results)), MAX_SEARCH_RESULTS)
          : 15;

      const hits = await executors.searchCode(query, maxResults);
      // La búsqueda en Rust ya sustituye los fragmentos de bloques multilínea
      // por el marcador; aquí se cubren los patrones de una sola línea. El
      // conteo incluye ambos tipos de marcador presentes en la salida.
      let redactedCount = 0;
      const safeHits = hits.map((hit) => {
        const { text } = redactSecrets(hit.text);
        redactedCount += countRedactionMarkers(text);
        return { path: hit.path, line: hit.line, text };
      });

      const durationMs = Math.round(performance.now() - startedAt);
      return {
        output: JSON.stringify({ count: safeHits.length, hits: safeHits }),
        trace: {
          name,
          args: { query, max_results: maxResults },
          durationMs,
          ok: true,
          summary: `${safeHits.length} coincidencia(s)`,
        },
        redactedCount,
      };
    }

    if (name === 'read_file') {
      const path = typeof rawArgs.path === 'string' ? rawArgs.path.trim() : '';
      if (!path || !knownSet.has(path)) {
        return {
          output: JSON.stringify({
            error: `Ruta no encontrada en el proyecto: "${path}". Usa una ruta exacta del árbol o de search_code.`,
          }),
          trace: {
            name,
            args: rawArgs,
            durationMs: Math.round(performance.now() - startedAt),
            ok: false,
            summary: 'ruta fuera del proyecto',
          },
          redactedCount: 0,
        };
      }

      const content = await executors.readFile(path);
      if (content === null) {
        return {
          output: JSON.stringify({ error: `No se pudo leer "${path}" (binario, sensible o demasiado grande).` }),
          trace: {
            name,
            args: { path },
            durationMs: Math.round(performance.now() - startedAt),
            ok: false,
            summary: 'archivo ilegible o bloqueado',
          },
          redactedCount: 0,
        };
      }

      // Redactar el archivo completo antes de recortar el rango: un corte
      // dentro de un bloque multilínea perdería sus delimitadores. La
      // redacción conserva las líneas, así que la numeración no cambia.
      const { text: redactedContent } = redactSecrets(content);
      const lines = redactedContent.split('\n');
      const startLine =
        typeof rawArgs.start_line === 'number' && Number.isFinite(rawArgs.start_line)
          ? Math.max(1, Math.floor(rawArgs.start_line))
          : 1;
      const requestedEnd =
        typeof rawArgs.end_line === 'number' && Number.isFinite(rawArgs.end_line)
          ? Math.max(startLine, Math.floor(rawArgs.end_line))
          : startLine + MAX_READ_LINES - 1;
      const endLine = Math.min(lines.length, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1));

      const slice = lines
        .slice(startLine - 1, endLine)
        .map((line, i) => `${startLine + i}: ${line}`)
        .join('\n');

      const safeSlice = slice;
      const redactedCount = countRedactionMarkers(safeSlice);
      // Limita el contenido devuelto para no saturar el contexto del modelo.
      const truncated = safeSlice.length > MAX_READ_CHARS;
      const safeContent = truncated ? safeSlice.slice(0, MAX_READ_CHARS) : safeSlice;
      const durationMs = Math.round(performance.now() - startedAt);
      return {
        output: JSON.stringify({
          path,
          start_line: startLine,
          end_line: endLine,
          total_lines: lines.length,
          content: safeContent,
          ...(truncated ? { truncated: true } : {}),
        }),
        trace: {
          name,
          args: { path, start_line: startLine, end_line: endLine },
          durationMs,
          ok: true,
          summary: `L${startLine}-L${endLine} de ${lines.length}${truncated ? ' (truncado)' : ''}`,
        },
        fileRead: path,
        redactedCount,
      };
    }

    if (name === 'get_references') {
      const path = typeof rawArgs.path === 'string' ? rawArgs.path.trim() : '';
      const refsMap = context.referencesByFile ?? {};
      const imports = refsMap[path] ?? [];
      const importedBy: string[] = [];
      for (const [src, targets] of Object.entries(refsMap)) {
        if (targets.includes(path)) {
          importedBy.push(src);
        }
      }
      const durationMs = Math.round(performance.now() - startedAt);
      return {
        output: JSON.stringify({ path, imports, imported_by: importedBy }),
        trace: {
          name,
          args: { path },
          durationMs,
          ok: true,
          summary: `${imports.length} salientes, ${importedBy.length} entrantes`,
        },
        redactedCount: 0,
      };
    }

    return {
      output: JSON.stringify({ error: `Herramienta desconocida: ${name}` }),
      trace: {
        name,
        args: rawArgs,
        durationMs: Math.round(performance.now() - startedAt),
        ok: false,
        summary: 'herramienta desconocida',
      },
      redactedCount: 0,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      output: JSON.stringify({ error: message }),
      trace: {
        name,
        args: rawArgs,
        durationMs: Math.round(performance.now() - startedAt),
        ok: false,
        summary: message.slice(0, 80),
      },
      redactedCount: 0,
    };
  }
}
