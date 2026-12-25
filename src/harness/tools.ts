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

/** Topes para los argumentos crudos persistidos en trazas de error. */
const MAX_TRACE_ARG_STRING_CHARS = 512;
const MAX_TRACE_ARGS_TOTAL_CHARS = 2048;
const MAX_TRACE_ARGS_DEPTH = 4;

/**
 * Sanitiza los argumentos crudos suministrados por el modelo antes de persistirlos
 * en una traza de error: redacta secretos en los strings (recursivamente) y
 * trunca cada string a 512 chars con un total de 2048 chars, para que las
 * trazas de error nunca guarden secretos crudos en SQLite.
 */
function sanitizeTraceArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  let budget = MAX_TRACE_ARGS_TOTAL_CHARS;
  const sanitize = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') {
      const { text } = redactSecrets(value);
      const capped = text.slice(0, Math.min(MAX_TRACE_ARG_STRING_CHARS, Math.max(0, budget)));
      budget -= capped.length;
      return capped;
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (depth >= MAX_TRACE_ARGS_DEPTH) {
      return '[TRUNCATED]';
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitize(item, depth + 1));
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitize(item, depth + 1)])
    );
  };
  return sanitize(rawArgs, 0) as Record<string, unknown>;
}

/** Tope para strings suministrados por el modelo ecoados en mensajes de error. */
const MAX_ERROR_ECHO_CHARS = 512;

/**
 * Redacta secretos y trunca un string suministrado por el modelo antes de
 * ecoarlo en la salida de error: la salida también se persiste en el
 * historial del chat, no solo trace.args.
 */
function safeEcho(value: string): string {
  const { text } = redactSecrets(value);
  return text.length > MAX_ERROR_ECHO_CHARS ? text.slice(0, MAX_ERROR_ECHO_CHARS) : text;
}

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
            args: sanitizeTraceArgs(rawArgs),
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
            error: `Ruta no encontrada en el proyecto: "${safeEcho(path)}". Usa una ruta exacta del árbol o de search_code.`,
          }),
          trace: {
            name,
            args: sanitizeTraceArgs(rawArgs),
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
          output: JSON.stringify({ error: `No se pudo leer "${safeEcho(path)}" (binario, sensible o demasiado grande).` }),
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
      output: JSON.stringify({ error: `Herramienta desconocida: ${safeEcho(name)}` }),
      trace: {
        name: safeEcho(name),
        args: sanitizeTraceArgs(rawArgs),
        durationMs: Math.round(performance.now() - startedAt),
        ok: false,
        summary: 'herramienta desconocida',
      },
      redactedCount: 0,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      output: JSON.stringify({ error: safeEcho(message) }),
      trace: {
        name: safeEcho(name),
        args: sanitizeTraceArgs(rawArgs),
        durationMs: Math.round(performance.now() - startedAt),
        ok: false,
        summary: safeEcho(message).slice(0, 80),
      },
      redactedCount: 0,
    };
  }
}
