import { z } from 'zod';
import type {
  AiProvider,
  ArchitectureGraph,
  FileEntry,
  GenerationStage,
  SequenceDiagram,
  SequenceParticipant,
  SequenceStep,
} from '../types';
import type { Locale } from '../i18n/types';
import { normalizePath } from './graph-schema';
import { callMistralApi } from './mistral-client';
import { isNoise, isSensitive, scoreFile } from './scoring';

const PARTICIPANT_ID_REGEX = /^[a-z][a-z0-9_]*$/;

export const SequenceParticipantSchema = z.object({
  id: z.string().regex(PARTICIPANT_ID_REGEX, 'participant id must match ^[a-z][a-z0-9_]*$'),
  label: z.string().min(1, 'label is required').max(64, 'label must be <= 64 chars'),
  path: z.string().nullable(),
});

export const SequenceStepSchema = z.object({
  from: z.string().regex(PARTICIPANT_ID_REGEX, 'step from must match ^[a-z][a-z0-9_]*$'),
  to: z.string().regex(PARTICIPANT_ID_REGEX, 'step to must match ^[a-z][a-z0-9_]*$'),
  message: z.string().min(1, 'message is required').max(120, 'message must be <= 120 chars'),
  style: z.enum(['solid', 'dashed']),
  evidencePath: z.string().nullable(),
});

export const SequenceDiagramSchema = z.object({
  title: z.string().min(1, 'title is required').max(120, 'title must be <= 120 chars'),
  summary: z.string().min(1, 'summary is required').max(600, 'summary must be <= 600 chars'),
  participants: z
    .array(SequenceParticipantSchema)
    .min(2, 'at least 2 participants required')
    .max(12, 'max 12 participants'),
  steps: z
    .array(SequenceStepSchema)
    .min(1, 'at least 1 step required')
    .max(36, 'max 36 steps'),
});

/**
 * Quita acentos/diacríticos y pasa a minúsculas.
 */
function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

}

/**
 * Genera una clave estable y corta para un flujo a partir de la consulta libre.
 * lowercase, sin acentos, alfanumérico + `-`, máx. 64 caracteres.
 */
export function normalizeFlowKey(query: string): string {
  const normalized = stripAccents(query)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  if (normalized.length <= 64) {
    return normalized;
  }
  return normalized.slice(0, 64).replace(/-+$/, '');
}

const ENTRYPOINT_BASENAMES = new Set(['main', 'index', 'app', 'server', 'entry', 'start', 'run']);

function extractFlowTokens(query: string): string[] {
  const tokens = stripAccents(query)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);
  return [...new Set(tokens)];
}

/**
 * Selecciona hasta 12 rutas reales más relevantes para un flujo descrito en `query`.
 * Puntúa por coincidencia de tokens con el path y con los nodos del grafo
 * (label/summary/path), con bonus a entrypoints. Excluye ruido y sensibles.
 */
export function selectFilesForFlow(
  query: string,
  files: FileEntry[],
  graph: ArchitectureGraph | null
): string[] {
  const tokens = extractFlowTokens(query);

  const nodesByPath = new Map<string, ArchitectureGraph['nodes']>();
  if (graph) {
    for (const node of graph.nodes) {
      if (!node.path) continue;
      const key = normalizePath(node.path);
      const arr = nodesByPath.get(key) || [];
      arr.push(node);
      nodesByPath.set(key, arr);
    }
  }

  const scored: Array<{ path: string; score: number; fileScore: number }> = [];

  for (const file of files) {
    if (file.isDir) continue;
    if (isNoise(file.path) || isSensitive(file.path)) continue;

    const normalizedFilePath = normalizePath(file.path);
    const pathText = stripAccents(normalizedFilePath).toLowerCase();
    const pathSegments = pathText.split(/[^a-z0-9]+/).filter(Boolean);
    const basename = pathText.split('/').pop() || '';
    const basenameStem = basename.replace(/\.[^.]+$/, '');
    const compactPath = pathText.replace(/[^a-z0-9]/g, '');

    let score = 0;

    for (const token of tokens) {
      if (pathText.includes(token)) {
        score += 10;
      }
      if (pathSegments.includes(token) || basenameStem === token) {
        score += 10;
      } else if (compactPath.includes(token)) {
        score += 5;
      }
    }

    const nodes = nodesByPath.get(normalizedFilePath);
    if (nodes) {
      score += 5;
      for (const node of nodes) {
        const nodeText = stripAccents(`${node.label} ${node.summary} ${node.path ?? ''}`).toLowerCase();
        for (const token of tokens) {
          if (nodeText.includes(token)) {
            score += 8;
          }
        }
      }
    }

    if (ENTRYPOINT_BASENAMES.has(basenameStem)) {
      score += 3;
    }

    if (score > 0) {
      scored.push({ path: file.path, score, fileScore: scoreFile(file) });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.fileScore !== a.fileScore) return b.fileScore - a.fileScore;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  return scored.slice(0, 12).map((entry) => entry.path);
}

/**
 * Valida y limpia un diagrama de secuencia contra el árbol real de archivos.
 * Falla si hay IDs duplicados o steps que referencian participantes inexistentes;
 * limpia a `null` (sin fallar) cualquier path/evidencePath inexistente.
 */
export function validateAndCleanSequence(
  raw: unknown,
  knownPaths: Set<string>
): { ok: true; sequence: SequenceDiagram; strippedPaths: string[] } | { ok: false; errors: string[] } {
  const parseResult = SequenceDiagramSchema.safeParse(raw);
  if (!parseResult.success) {
    const errors = parseResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    return { ok: false, errors };
  }

  const sequence = parseResult.data;
  const errors: string[] = [];
  const strippedPaths: string[] = [];

  const participantIds = new Set<string>();
  for (const participant of sequence.participants) {
    if (participantIds.has(participant.id)) {
      errors.push(`Duplicate participant id: ${participant.id}`);
    }
    participantIds.add(participant.id);
  }

  for (const step of sequence.steps) {
    if (!participantIds.has(step.from)) {
      errors.push(`Step references non-existent from participant: ${step.from}`);
    }
    if (!participantIds.has(step.to)) {
      errors.push(`Step references non-existent to participant: ${step.to}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const cleanedParticipants: SequenceParticipant[] = [];
  for (const participant of sequence.participants) {
    let cleanedPath = participant.path;
    if (cleanedPath) {
      const normalized = normalizePath(cleanedPath);
      if (!knownPaths.has(normalized)) {
        strippedPaths.push(`participant.${participant.id}.path: ${cleanedPath}`);
        cleanedPath = null;
      } else {
        cleanedPath = normalized;
      }
    }
    cleanedParticipants.push({ ...participant, path: cleanedPath });
  }

  const cleanedSteps: SequenceStep[] = [];
  for (const step of sequence.steps) {
    let cleanedEvidence = step.evidencePath;
    if (cleanedEvidence) {
      const normalized = normalizePath(cleanedEvidence);
      if (!knownPaths.has(normalized)) {
        strippedPaths.push(`step.${step.from}->${step.to}.evidencePath: ${cleanedEvidence}`);
        cleanedEvidence = null;
      } else {
        cleanedEvidence = normalized;
      }
    }
    cleanedSteps.push({ ...step, evidencePath: cleanedEvidence });
  }

  return {
    ok: true,
    sequence: {
      ...sequence,
      participants: cleanedParticipants,
      steps: cleanedSteps,
    },
    strippedPaths,
  };
}

/**
 * Sanitiza texto libre para labels/mensajes de un sequenceDiagram de Mermaid:
 * elimina `:`, `;`, `#`, comillas y saltos de línea que romperían el lexer.
 */
function sanitizeSequenceText(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/[:;#"`']/g, ' ')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeParticipantId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_]/g, '_');
  return /^[a-zA-Z]/.test(sanitized) ? sanitized : `p_${sanitized}`;
}

/**
 * Compila determinísticamente un diagrama de secuencia a Mermaid.
 */
export function compileSequenceToMermaid(seq: SequenceDiagram): string {
  const lines: string[] = [];
  lines.push('sequenceDiagram');
  lines.push('  autonumber');

  const idMap = new Map<string, string>();
  for (const participant of seq.participants) {
    const safeId = sanitizeParticipantId(participant.id);
    idMap.set(participant.id, safeId);
    const label = sanitizeSequenceText(participant.label) || safeId;
    lines.push(`  participant ${safeId} as ${label}`);
  }

  for (const step of seq.steps) {
    const from = idMap.get(step.from) || sanitizeParticipantId(step.from);
    const to = idMap.get(step.to) || sanitizeParticipantId(step.to);
    const arrow = step.style === 'dashed' ? '-->>' : '->>';
    const message = sanitizeSequenceText(step.message) || 'message';
    lines.push(`  ${from}${arrow}${to}: ${message}`);
  }

  return lines.join('\n');
}

/**
 * Construye el JSON Schema para response_format del diagrama de secuencia.
 */
export function buildSequenceJsonSchema(): object {
  return {
    name: 'sequence_diagram',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        participants: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              path: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['id', 'label', 'path'],
            additionalProperties: false,
          },
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              message: { type: 'string' },
              style: { type: 'string', enum: ['solid', 'dashed'] },
              evidencePath: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['from', 'to', 'message', 'style', 'evidencePath'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'summary', 'participants', 'steps'],
      additionalProperties: false,
    },
  };
}

export function buildSequenceSystemPrompt(locale: Locale = 'es'): string {
  if (locale === 'en') {
    return `You are an expert software architect. Your task is to trace ONE specific flow of a project as a sequence diagram and return strict JSON.

CRITICAL RULES:
1. Use ONLY EXACT file paths from the provided tree. Do not invent paths; if a participant does not correspond to a real file, use "path": null.
2. "participants" (2 to 12): actors/components involved in the flow. IDs: lowercase letters, numbers and underscore only, starting with a letter (e.g. "user", "api_gateway", "auth_service").
3. "steps" (1 to 36): messages in chronological order of the flow. "from"/"to" must be IDs of defined participants. Short, concrete messages (verb + object).
4. "style": "solid" for direct/synchronous calls, "dashed" for responses, async events or returns.
5. "evidencePath" must be a real file where the interaction occurs, or null if unknown.
6. "title": short flow title (1-120 characters). "summary": a 1-600 character summary explaining the flow.
7. Focus ONLY on the requested flow; do not describe the whole architecture.
8. OUTPUT LANGUAGE: write "title", participant labels, step messages and "summary" in English.

OUTPUT FORMAT: valid JSON per the provided schema.`;
  }
  return `Eres un arquitecto de software experto. Tu tarea es trazar UN flujo concreto de un proyecto como diagrama de secuencia y devolver un JSON estricto.

REGLAS CRÍTICAS:
1. SOLO usa rutas de archivo EXACTAS del árbol proporcionado. NO inventes rutas; si un participante no corresponde a un archivo real, usa "path": null.
2. "participants" (2 a 12): actores/componentes que intervienen en el flujo. IDs: solo minúsculas, números y underscore, empezando con letra (ej. "usuario", "api_gateway", "auth_service").
3. "steps" (1 a 36): mensajes en orden cronológico del flujo. "from"/"to" deben ser IDs de participants definidos. Mensajes cortos y concretos (verbos + objeto).
4. "style": "solid" para llamadas directas/síncronas, "dashed" para respuestas, eventos asíncronos o retornos.
5. "evidencePath" debe ser un archivo real donde ocurre la interacción, o null si no se sabe.
6. "title": título corto del flujo (1-120 caracteres). "summary": resumen de 1 a 600 caracteres que explique el flujo.
7. Enfócate ÚNICAMENTE en el flujo solicitado; no describas toda la arquitectura.
8. IDIOMA DE SALIDA: escribe "title", los label de participants, los mensajes de steps y el "summary" en español.

FORMATO DE SALIDA: JSON válido conforme al schema proporcionado.`;
}

export function buildSequenceUserPrompt(params: {
  projectName: string;
  query: string;
  graphSummary: string;
  treeText: string;
  sourceFilesText: string;
  locale?: Locale;
}): string {
  const { projectName, query, graphSummary, treeText, sourceFilesText } = params;
  const locale = params.locale ?? 'es';

  if (locale === 'en') {
    let prompt = `Project: ${projectName}\n\n`;
    prompt += `=== REQUESTED FLOW ===\n${query}\n\n`;
    if (graphSummary.trim()) {
      prompt += `=== ARCHITECTURE GRAPH SUMMARY ===\n${graphSummary}\n\n`;
    }
    prompt += `=== FILE TREE ===\n${treeText}\n\n`;
    prompt += `=== SOURCE FILES (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`;
    prompt += `Generate the sequence diagram JSON for the requested flow now, using only real paths from the tree, with title, participant labels, step messages and summary in English.`;
    return prompt;
  }

  let prompt = `Proyecto: ${projectName}\n\n`;
  prompt += `=== FLUJO SOLICITADO ===\n${query}\n\n`;
  if (graphSummary.trim()) {
    prompt += `=== RESUMEN DEL GRAFO ARQUITECTÓNICO ===\n${graphSummary}\n\n`;
  }
  prompt += `=== ÁRBOL DE ARCHIVOS ===\n${treeText}\n\n`;
  prompt += `=== ARCHIVOS FUENTE (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`;
  prompt += `Genera ahora el diagrama de secuencia JSON del flujo solicitado, usando solo rutas reales del árbol.`;

  return prompt;
}

/**
 * Genera el diagrama de secuencia de un flujo con reintentos y auto-reparación,
 * reutilizando callMistralApi (json_schema con fallback a json_object).
 */
export async function generateSequenceDiagram(params: {
  apiKey: string;
  model: string;
  projectName: string;
  query: string;
  graphSummary: string;
  treeText: string;
  sourceFilesText: string;
  knownPaths: Set<string>;
  /** Proveedor explícito para el proxy de Tauri (sin él, Rust usa el configurado). */
  provider?: AiProvider;
  /** Idioma de salida del flujo (título/labels/mensajes/resumen). Por defecto `'es'`. */
  locale?: Locale;
  onStage?: (stage: GenerationStage, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<SequenceDiagram> {
  const {
    apiKey,
    model,
    projectName,
    query,
    graphSummary,
    treeText,
    sourceFilesText,
    knownPaths,
    provider,
    onStage,
    signal,
  } = params;

  const locale = params.locale ?? 'es';
  const systemPrompt = buildSequenceSystemPrompt(locale);
  const userPrompt = buildSequenceUserPrompt({
    projectName,
    query,
    graphSummary,
    treeText,
    sourceFilesText,
    locale,
  });
  const jsonSchema = buildSequenceJsonSchema();

  let lastSequence: unknown = null;
  let lastErrors: string[] = [];

  for (let attempt = 1; attempt <= 3; attempt++) {
    onStage?.('generating', `Attempt ${attempt}/3`);

    try {
      const responseText = await callMistralApi(apiKey, model, systemPrompt, userPrompt, jsonSchema, signal, provider);

      onStage?.('validating');

      let parsed: unknown;
      try {
        parsed = JSON.parse(responseText);
      } catch {
        throw new Error('Invalid JSON response from model');
      }

      const result = validateAndCleanSequence(parsed, knownPaths);

      if (result.ok) {
        onStage?.('compiling');
        return result.sequence;
      }

      lastSequence = parsed;
      lastErrors = result.errors;
      onStage?.('repairing', `Validation errors: ${result.errors.join('; ')}`);

      const repairPrompt =
        locale === 'en'
          ? `${userPrompt}\n\n=== PREVIOUS FAILED ATTEMPT ===\n${JSON.stringify(lastSequence, null, 2)}\n\n=== VALIDATION ERRORS ===\n${lastErrors.map((e) => `- ${e}`).join('\n')}\n\nFix the errors and return ONLY the valid JSON, with title, labels, messages and summary in English.`
          : `${userPrompt}\n\n=== INTENTO ANTERIOR FALLIDO ===\n${JSON.stringify(lastSequence, null, 2)}\n\n=== ERRORES DE VALIDACIÓN ===\n${lastErrors.map((e) => `- ${e}`).join('\n')}\n\nCorrige los errores y devuelve SOLO el JSON válido.`;

      const repairResponse = await callMistralApi(apiKey, model, systemPrompt, repairPrompt, jsonSchema, signal, provider);

      let repaired: unknown;
      try {
        repaired = JSON.parse(repairResponse);
      } catch {
        throw new Error('Invalid JSON in repair response');
      }

      const retryResult = validateAndCleanSequence(repaired, knownPaths);
      if (retryResult.ok) {
        onStage?.('compiling');
        return retryResult.sequence;
      }

      lastErrors = retryResult.errors;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      lastErrors = [`Attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`];
      onStage?.('repairing', lastErrors[0]);
    }
  }

  throw new Error(`Failed to generate valid sequence diagram after 3 attempts. Last errors: ${lastErrors.join('; ')}`);
}
