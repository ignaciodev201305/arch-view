import type { AiProvider, ArchitectureGraph, GenerationStage } from '../types';
import type { Locale } from '../i18n/types';
import type { DetectedRelation } from './source-index';
import { restoreConnections, graphEvidence, graphQuality, type GraphQualityReport } from './graph-quality';
import { validateAndCleanGraph } from './graph-schema';
import { effectiveCustomInstructions } from './source-excerpt';

/**
 * Instrucción de idioma de salida para el LLM. El idioma por defecto es
 * español (`'es'`) para no cambiar el comportamiento histórico; con `'en'`
 * títulos, etiquetas, descripciones y resúmenes se piden en inglés.
 */
export function outputLanguageInstruction(locale: Locale = 'es'): string {
  return locale === 'en'
    ? 'OUTPUT LANGUAGE: write "explanation", group labels, node labels, summaries and edge labels in English.'
    : 'IDIOMA DE SALIDA: escribe "explanation", los label de groups y nodes, los summary y los label de edges en español.';
}

export const MISTRAL_API_URL = 'https://api.mistral.ai/v1/chat/completions';
export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

/** Normaliza un valor cualquiera al proveedor soportado (mistral por defecto). */
export function normalizeAiProvider(value: unknown): AiProvider {
  return value === 'openrouter' ? 'openrouter' : 'mistral';
}

/** Nombre visible del proveedor para la interfaz y los mensajes. */
export function providerDisplayName(provider: AiProvider): string {
  return provider === 'openrouter' ? 'OpenRouter' : 'Mistral';
}

/** Modelo por defecto de cada proveedor (los mismos que ofrece Ajustes). */
export function defaultModelForProvider(provider: AiProvider): string {
  return provider === 'openrouter' ? 'anthropic/claude-sonnet-4' : 'mistral-large-latest';
}

/** Modelo efectivo: el configurado si no está vacío; si no, el del proveedor. */
export function resolveModelForProvider(provider: AiProvider, model?: string | null): string {
  const trimmed = model?.trim() ?? '';
  return trimmed || defaultModelForProvider(provider);
}

/**
 * Índice de tier por tamaño de proyecto según la cantidad de rutas conocidas
 * (0: ≤50, 1: ≤150, 2: >150). Los presupuestos de generación escalan con él.
 */
export function graphTierIndex(knownCount: number): number {
  return knownCount <= 50 ? 0 : knownCount <= 150 ? 1 : 2;
}

/** Presupuesto de generación de grafo para un tier de tamaño de proyecto. */
export interface GraphBudget {
  nodes: number;
  edges: number;
  groups: number;
  tokens: number;
}

/** Versión del contrato de generación; se persiste en quality del grafo cacheado. */
export const GENERATION_VERSION = 1;

/** Presupuesto base de cada tier según la cantidad de rutas conocidas. */
export function graphTierBudget(knownCount: number): GraphBudget {
  const tier = graphTierIndex(knownCount);
  if (tier === 0) return { nodes: 25, edges: 45, groups: 15, tokens: 16384 };
  if (tier === 1) return { nodes: 40, edges: 75, groups: 20, tokens: 24576 };
  return { nodes: 60, edges: 110, groups: 25, tokens: 32768 };
}

/** Presupuesto por defecto (tier pequeño) para prompts construidos sin contexto. */
const DEFAULT_GRAPH_BUDGET: GraphBudget = { nodes: 25, edges: 45, groups: 15, tokens: 16384 };

/** Porcentajes de degradación relativos de la escalera de intentos (100/70/45%). */
const TIER_RUNGS = [100, 70, 45] as const;

/**
 * Escalera de intentos sobre el tier base: 100%, 70% y 45% (redondeado) en
 * nodos, aristas y grupos. Los tokens no degradan: todos los intentos del
 * tier usan los mismos. La aritmética usa porcentajes enteros para que el
 * redondeo de mitades (p. ej. 31.5) sea determinista.
 */
export function graphBudgetLadder(base: GraphBudget): GraphBudget[] {
  return TIER_RUNGS.map((percent) => ({
    nodes: Math.max(1, Math.round((base.nodes * percent) / 100)),
    edges: Math.max(1, Math.round((base.edges * percent) / 100)),
    groups: Math.max(1, Math.round((base.groups * percent) / 100)),
    tokens: base.tokens,
  }));
}

/** Tope duro de aristas crudas antes de validar (cubre el tier más grande). */
const MAX_RAW_EDGES = 110;

/**
 * Construye el JSON Schema para response_format
 */
function buildJsonSchema(budget?: GraphBudget) {
  return {
    name: 'architecture_graph',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        explanation: { type: 'string', ...(budget && { maxLength: 2000 }) },
        groups: {
          type: 'array',
          ...(budget && { maxItems: budget.groups }),
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string', ...(budget && { maxLength: 96 }) },
            },
            required: ['id', 'label'],
            additionalProperties: false,
          },
        },
        nodes: {
          type: 'array',
          ...(budget && { maxItems: budget.nodes }),
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string', ...(budget && { maxLength: 96 }) },
              groupId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              shape: { type: 'string', enum: ['box', 'database', 'queue', 'document', 'circle', 'hexagon'] },
              path: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              summary: { type: 'string', ...(budget && { maxLength: 600 }) },
            },
            required: ['id', 'label', 'groupId', 'shape', 'path', 'summary'],
            additionalProperties: false,
          },
        },
        edges: {
          type: 'array',
          ...(budget && { maxItems: budget.edges }),
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              label: { type: 'string', ...(budget && { maxLength: 80 }) },
              style: { type: 'string', enum: ['solid', 'dashed'] },
              evidencePath: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['from', 'to', 'label', 'style', 'evidencePath'],
            additionalProperties: false,
          },
        },
      },
      required: ['explanation', 'groups', 'nodes', 'edges'],
      additionalProperties: false,
    },
  };
}

/**
 * Construye el prompt del sistema de la solicitud de arquitectura.
 * El texto objetivo ("apunta a X-Y nodos") escala con el tier: ~55-80% del
 * máximo de nodos. Con `isRetry`, usa las instrucciones compactas de reintento.
 */
export function buildArchitectureSystemPrompt(
  locale: Locale = 'es',
  budget: GraphBudget = DEFAULT_GRAPH_BUDGET,
  isRetry = false,
): string {
  const isEn = locale === 'en';
  const aimLow = Math.max(1, Math.round(budget.nodes * 0.55));
  const aimHigh = Math.max(aimLow, Math.round(budget.nodes * 0.8));
  const nodeBudgetRule = isRetry ? retryInstructions(budget, locale) : isEn
    ? `Aim for ${aimLow} to ${aimHigh} nodes (maximum ${budget.nodes}). Group related components by subsystem. Use one short sentence per summary.`
    : `Apunta a ${aimLow}-${aimHigh} nodos (máximo ${budget.nodes}). Agrupa componentes por subsistema. Usa una frase breve por resumen.`;
  const docsRule = isEn
    ? 'Do NOT include documentation example files (docs_src/, docs/, examples/, example/, samples/, benchmarks/, demo/, demos/, tutorials/) or test directories (__tests__/, tests/, test/) as nodes in the main architecture map; they must not consume the node budget.'
    : 'NO incluyas archivos de ejemplos de documentación (docs_src/, docs/, examples/, example/, samples/, benchmarks/, demo/, demos/, tutorials/) ni directorios de pruebas (__tests__/, tests/, test/) como nodos en el mapa de arquitectura principal; no deben consumir el presupuesto de nodos.';
  const barrelRule = isEn
    ? 'Do NOT draw individual "re-export" edges from barrel files (__init__.py, index.ts, mod.rs) to each internal module. Connect only the real entry point when there is a real flow (imports/calls), not mere re-exports.'
    : 'NO dibujes aristas individuales de "re-export" desde archivos barrel (__init__.py, index.ts, mod.rs) hacia cada módulo interno. Conecta solo el punto de entrada real cuando haya flujo real (imports/llamadas), no meros re-exports.';
  return `Eres un arquitecto de software experto. Tu tarea es analizar el código fuente de un proyecto y generar un grafo arquitectónico en JSON estricto.

REGLAS CRÍTICAS:
1. SOLO usa rutas de archivo EXACTAS del árbol proporcionado (<file_tree>). NO inventes rutas.
2. Cada nodo DEBE tener un "summary" de una frase breve explicando qué hace el componente.
3. Los "groups" son subsistemas lógicos (máx ${budget.groups}). Los "nodes" son componentes/procesos. ${nodeBudgetRule}
4. Incluye las relaciones verificables entre los componentes. Usa exactamente los id de nodes en from y to. Una importación no demuestra una llamada. Los "edges" representan flujos de datos/control (máx ${budget.edges}). Usa "style": "solid" para llamadas directas, "dashed" para async/eventos.
5. "evidencePath" debe ser un archivo real donde ocurre la conexión.
6. IDs: solo minúsculas, números, underscore. Empiezan con letra. Ej: "api_gateway", "user_service".
7. Shapes: "box" (servicio/componente), "database" (BD), "queue" (cola/mensajería), "document" (archivo/config), "circle" (actor externo), "hexagon" (pipeline/motor).
8. El "explanation" (60-120 palabras) resume la arquitectura general.
9. Prioriza la lógica de negocio y arquitectura interna (controllers/routes, services, repositories/models, integraciones externas). NO crees nodos para herramientas de build, wrappers o lockfiles (Maven/mvnw, Gradle, npm/lockfiles).
10. ${outputLanguageInstruction(locale)}
11. ${docsRule}
12. ${barrelRule}

FORMATO DE SALIDA: JSON compacto, sin Markdown. Campos obligatorios: explanation, groups [{id,label}], nodes [{id,label,groupId,shape,path,summary}], edges [{from,to,label,style,evidencePath}]. Usa null para groupId, path o evidencePath si no corresponden.`;
}

/**
 * Construye el prompt del usuario
 */
export function buildUserPrompt(params: {
  projectName: string;
  treeText: string;
  readme: string | null;
  sourceFilesText: string;
  customInstructions?: string;
  locale?: Locale;
}): string {
  const { projectName, treeText, readme, sourceFilesText, customInstructions } = params;
  const locale = params.locale ?? 'es';
  const isEn = locale === 'en';

  let prompt = isEn ? `Project: ${projectName}\n\n` : `Proyecto: ${projectName}\n\n`;
  prompt += isEn
    ? `=== FILE TREE ===\n${treeText}\n\n`
    : `=== ÁRBOL DE ARCHIVOS ===\n${treeText}\n\n`;

  if (readme) {
    const trimmedReadme = readme.length > 8500 ? readme.slice(0, 8500) + '\n... (truncated)' : readme;
    prompt += `=== README ===\n${trimmedReadme}\n\n`;
  }

  prompt += isEn
    ? `=== SOURCE FILES (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`
    : `=== ARCHIVOS FUENTE (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`;

  const includedCustomInstructions = effectiveCustomInstructions(customInstructions);
  if (includedCustomInstructions) {
    prompt += isEn
      ? `=== USER CUSTOM INSTRUCTIONS ===\n${includedCustomInstructions}\n\n`
      : `=== INSTRUCCIONES PERSONALIZADAS DEL USUARIO ===\n${includedCustomInstructions}\n\n`;
    prompt += isEn
      ? `Note: always follow the schema rules and use only real paths from the provided tree.\n\n`
      : `Nota: respeta siempre las reglas del schema y usa solo rutas reales del árbol proporcionado.\n\n`;
  }

  prompt += isEn
    ? `Generate the architecture graph JSON now, with titles, labels, descriptions/summaries and explanation in English.`
    : `Genera el grafo arquitectónico JSON ahora.`;

  return prompt;
}

/**
 * Extrae el objeto JSON principal aunque el modelo incluya texto extra,
 * bloques markdown con prosa alrededor o comas colgantes.
 */
function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  // No alterar Markdown ni secuencias como ",]" dentro de strings JSON válidos.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    if (!trimmed.includes('```') && !/,\s*[}\]]/.test(trimmed)) return trimmed;
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      // Intentar recuperar el formato defectuoso de abajo.
    }
  }
  // 1. Bloque ```json ... ``` en cualquier parte del texto
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  let candidate = fenced ? fenced[1].trim() : trimmed;

  // 2. Si aún hay prosa antes/después, recorta del primer '{' al último '}'
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }

  // 3. Limpia comas colgantes antes de '}' o ']'
  return candidate.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Llama a la API del proveedor (usa json_schema y cae a json_object si el
 * modelo rechaza strict schema). Con el proxy de Tauri el proveedor se pasa
 * siempre explícito a Rust; sin proveedor (`undefined`) Rust aplica el de la
 * configuración guardada, solo por compatibilidad con llamantes internos.
 */
export async function callMistralApi(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  jsonSchema: object,
  signal?: AbortSignal,
  provider?: AiProvider
): Promise<string> {
  const response = await requestCompletion(apiKey, model, systemPrompt, userPrompt, jsonSchema, signal, provider);
  return response.text;
}

async function requestCompletion(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  jsonSchema: object,
  signal?: AbortSignal,
  provider?: AiProvider,
  jsonObjectOnly = false,
  maxTokens = 16384
) {
  const buildBody = (responseFormat: object) => ({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    response_format: responseFormat,
    temperature: 0.1,
    max_tokens: maxTokens,
  });

  const doRequest = async (
    responseFormat: object
  ): Promise<{ ok: boolean; status: number; data?: { choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }> }; errorText?: string }> => {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const payload = buildBody(responseFormat);
    if (apiKey === '__TAURI_PROXY__') {
      const { invoke } = await import('@tauri-apps/api/core');
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        invoke<{ status: number; body: string }>('mistral_chat', {
          body: payload,
          provider: provider ?? null,
        })
          .then((v) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(v);
          })
          .catch((err) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          });
      });
      const ok = res.status >= 200 && res.status < 300;
      return ok
        ? { ok: true, status: res.status, data: JSON.parse(res.body) }
        : { ok: false, status: res.status, errorText: res.body };
    }
    const response = await fetch(
      provider === 'openrouter' ? OPENROUTER_API_URL : MISTRAL_API_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      }
    );
    if (response.ok) {
      return { ok: true, status: response.status, data: await response.json() };
    }
    return { ok: false, status: response.status, errorText: await response.text() };
  };

  let res = await doRequest(jsonObjectOnly
    ? { type: 'json_object' }
    : { type: 'json_schema', json_schema: jsonSchema });

  // Recordar el rechazo solo durante esta generación, sin afectar otros modelos.
  if (!jsonObjectOnly && (res.status === 400 || res.status === 422)) {
    jsonObjectOnly = true;
    res = await doRequest({ type: 'json_object' });
  }

  if (!res.ok) {
    throw new Error(
      `${providerDisplayName(normalizeAiProvider(provider))} API error (${res.status}): ${res.errorText ?? ''}`
    );
  }

  const choice = res.data?.choices?.[0];
  const content = choice?.message?.content;
  const text = Array.isArray(content)
    ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
    : typeof content === 'string' ? content : '';
  return { text: stripJsonFences(text), finishReason: choice?.finish_reason, jsonObjectOnly };
}

function retryInstructions(budget: GraphBudget, locale: Locale): string {
  return locale === 'en'
    ? `Return a complete compact JSON graph with at most ${budget.nodes} nodes and ${budget.edges} edges. Merge related components into essential subsystems. Use short summaries, unique IDs and only references to declared IDs.`
    : `Devuelve un grafo JSON completo y compacto de máximo ${budget.nodes} nodos y ${budget.edges} conexiones. Agrupa componentes en subsistemas esenciales. Usa resúmenes breves, IDs únicos y referencias solo a IDs declarados.`;
}

interface EdgeRepair {
  graph: ArchitectureGraph;
  links: ReturnType<typeof graphEvidence>;
  allowIndependent: boolean;
}

function repairRequest(repair: EdgeRepair, budget: GraphBudget, en: boolean, approved: string) {
  const nodes = repair.graph.nodes.map(({ id, path }) => ({
    id, path: path && approved.includes(path) ? path : null,
  }));
  const endpoint = { type: 'string', enum: nodes.map(node => node.id) };
  const edges = buildJsonSchema(budget).schema.properties.edges;
  const schema = {
    name: 'architecture_connections', strict: true,
    schema: {
      type: 'object', additionalProperties: false, required: ['edges', 'independent'],
      properties: {
        independent: { type: 'boolean' },
        edges: {
          ...edges,
          items: {
            ...edges.items,
            properties: { ...edges.items.properties, from: endpoint, to: endpoint },
          },
        },
      },
    },
  };
  const instructions = en
    ? 'Return only JSON {edges, independent}. Keep the supplied IDs. Add only missing, evidenced relationships. A static reference does not prove a call. Set independent=true only for genuinely unrelated components. Never invent links.'
    : 'Devuelve solo JSON {edges, independent}. Conserva los IDs indicados. Añade solo relaciones faltantes con evidencia. Una referencia estática no demuestra una llamada. Usa independent=true solo para componentes realmente independientes. No inventes conexiones.';
  const context = {
    nodes, references: repair.links,
    existing: repair.graph.edges.map(({ from, to }) => ({ from, to })),
    maxEdges: budget.edges,
    edgeFields: ['from', 'to', 'label', 'style (solid|dashed)', 'evidencePath'],
  };
  return { schema, instructions: instructions + '\n' + JSON.stringify(context) };
}

export interface GraphAttempt extends GraphQualityReport {
  attempt: number;
  repair: boolean;
  finishReason?: string;
  invalidEndpoints: number;
}

/**
 * Genera el grafo arquitectónico con reintentos y auto-reparación
 */
export async function generateArchitectureGraph(params: {
  apiKey: string;
  model: string;
  projectName: string;
  treeText: string;
  readme: string | null;
  sourceFilesText: string;
  customInstructions?: string;
  /** Proveedor explícito para el proxy de Tauri (sin él, Rust usa el configurado). */
  provider?: AiProvider;
  /** Prompt de sistema exacto ya aprobado; si falta, se construye el habitual. */
  systemPrompt?: string;
  /** Prompt de usuario exacto ya aprobado; si falta, se construye desde los campos. */
  userPrompt?: string;
  /** Idioma de salida del grafo (títulos/etiquetas/resúmenes). Por defecto `'es'`. */
  locale?: Locale;
  knownPaths: Set<string>;
  relations?: DetectedRelation[];
  onQuality?: (report: GraphAttempt) => void;
  onStage?: (stage: GenerationStage, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<ArchitectureGraph> {
  const {
    apiKey,
    model,
    projectName,
    treeText,
    readme,
    sourceFilesText,
    customInstructions,
    provider,
    knownPaths,
    onStage,
    signal,
  } = params;

  const locale = params.locale ?? 'es';
  // Tier por tamaño de proyecto y escalera de degradación relativa sobre él.
  const baseBudget = graphTierBudget(knownPaths.size);
  const ladder = graphBudgetLadder(baseBudget);
  const defaultPrompt = buildArchitectureSystemPrompt(locale, baseBudget);
  const systemPrompt = params.systemPrompt ?? defaultPrompt;
  const userPrompt =
    params.userPrompt ??
    buildUserPrompt({ projectName, treeText, readme, sourceFilesText, customInstructions, locale });
  const en = locale === 'en';
  let jsonObjectOnly = false;
  const failures: string[] = [];
  let repair: EdgeRepair | undefined;

  for (const [index, budget] of ladder.entries()) {
    const attempt = `${index + 1}/${ladder.length}`;
    const edgeRequest = repair && repairRequest(repair, budget, en, userPrompt);
    if (edgeRequest) {
      onStage?.('repairing', en ? `Repairing connections (${attempt})` : `Reparando conexiones (${attempt})`);
    } else {
      onStage?.('generating', en
        ? `Attempt ${attempt} · up to ${budget.nodes} nodes and ${budget.edges} edges`
        : `Intento ${attempt} · máximo ${budget.nodes} nodos y ${budget.edges} conexiones`);
    }

    // La reparación conserva los archivos aprobados y no reenvía el grafo completo.
    let instructions = systemPrompt;
    if (index > 0) {
      instructions = systemPrompt === defaultPrompt
        ? buildArchitectureSystemPrompt(locale, budget, true)
        : `${systemPrompt}\n\n${retryInstructions(budget, locale)}`;
    }
    try {
      const response = await requestCompletion(
        apiKey, model, edgeRequest?.instructions ?? instructions, userPrompt,
        edgeRequest?.schema ?? buildJsonSchema(budget), signal, provider, jsonObjectOnly,
        budget.tokens
      );
      jsonObjectOnly = response.jsonObjectOnly;
      if (response.finishReason === 'length') {
        throw new Error(en ? 'Output token limit reached' : 'Respuesta truncada por el límite de tokens');
      }
      onStage?.('validating');
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.text);
      } catch {
        throw new Error(en ? 'Invalid JSON from model' : 'El modelo devolvió JSON inválido');
      }

      // json_object no impone maxItems. Reagrupar antes que cortar nodos o conexiones.
      const raw = parsed as (Partial<ArchitectureGraph> & { independent?: boolean }) | null;
      if ((!repair && Array.isArray(raw?.nodes) && raw.nodes.length > budget.nodes) ||
          (Array.isArray(raw?.edges) && raw.edges.length > budget.edges)) {
        throw new Error(en ? 'Graph exceeds the current size limit' : 'El grafo supera el límite de tamaño del intento');
      }
      const candidate = repair ? { ...repair.graph, edges: raw?.edges } : parsed;
      const result = validateAndCleanGraph(sanitizeRawGraphEdges(candidate), knownPaths);
      if (!result.ok) {
        throw new Error(result.errors.slice(0, 3).join('; ').slice(0, 300));
      }
      const rawCount = raw?.edges?.length ?? 0;
      const graph = result.graph;
      if (repair) {
        // Conservar relaciones válidas y exigir una ruta real para cada adición.
        const additions = graph.edges.filter(e => e.evidencePath && userPrompt.includes(e.evidencePath));
        const combined = { ...graph, edges: [...repair.graph.edges, ...additions] };
        graph.edges = (sanitizeRawGraphEdges(combined) as ArchitectureGraph).edges;
      }
      const approved = (params.relations ?? []).filter(r => userPrompt.includes(r.fromPath) && userPrompt.includes(r.toPath));
      const restored = restoreConnections(graph, approved, baseBudget.edges);
      const rawQuality = graphQuality(graph, rawCount + (repair?.graph.edges.length ?? 0));
      const quality = graphQuality(restored, rawQuality.rawEdgeCount + restored.edges.length - graph.edges.length);
      const ids = new Set(graph.nodes.map(node => node.id));
      const invalidEndpoints = raw?.edges?.filter(edge => !ids.has(edge?.from) || !ids.has(edge?.to)).length ?? 0;
      params.onQuality?.({
        ...quality, attempt: index + 1, repair: !!repair, invalidEndpoints,
        finishReason: response.finishReason,
      });
      if (!graph.nodes.length) throw new Error(en ? 'Empty graph' : 'Grafo sin componentes');
      const links = repair?.links ?? graphEvidence(graph, params.relations ?? [], userPrompt);
      const independent = repair?.allowIndependent && raw?.independent === true && !rawCount && !links.length;
      // Resolver primero con evidencia local. Solo insistir al modelo ante una
      // respuesta muy incompleta, sin exigir enlaces entre proyectos independientes.
      const needsRepair = quality.errors.length > 0 || rawQuality.warnings.includes('many_discarded') ||
        (quality.warnings.includes('many_isolated') && restored.edges.length > graph.edges.length);
      if (needsRepair && !independent) {
        repair = { graph, links, allowIndependent: repair?.allowIndependent ?? (!rawCount && !links.length) };
        throw new Error(en
          ? `Insufficient connections: ${quality.isolatedNodeCount} isolated, ${quality.droppedEdgeCount} discarded`
          : `Conexiones insuficientes. ${quality.isolatedNodeCount} nodos aislados, ${quality.droppedEdgeCount} conexiones descartadas`);
      }
      onStage?.('compiling');
      return restored;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${attempt}: ${detail}`);
      if (index + 1 < ladder.length) onStage?.('repairing', detail);
    }
  }
  const message = en ? 'Could not generate a valid architecture graph' : 'No se pudo generar un grafo de arquitectura válido';
  throw new Error(`${message}. ${failures.join(' · ')}`);
}

/** Tope de caracteres del markdown de la mini-wiki (schema y validación local). */
export const MAX_WIKI_MARKDOWN_CHARS = 100_000;

/** Tope de la respuesta fallida embebida en el prompt de reparación. */
const MAX_WIKI_REPAIR_RESPONSE_CHARS = 16_000;

/**
 * Construye el JSON Schema para la mini-wiki de un subsistema ({ markdown, graph })
 */
export function buildSubsystemWikiJsonSchema(): object {
  const graphSchema = buildJsonSchema().schema;
  return {
    name: 'subsystem_wiki',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', maxLength: MAX_WIKI_MARKDOWN_CHARS },
        graph: graphSchema,
      },
      required: ['markdown', 'graph'],
      additionalProperties: false,
    },
  };
}

/**
 * Construye el prompt del sistema para la mini-wiki de subsistema
 */
export function buildSubsystemWikiSystemPrompt(locale: Locale = 'es'): string {
  if (locale === 'en') {
    return `You are an expert software architect. Your task is to document ONE specific subsystem of a project (drill-down) and return strict JSON with two fields: "markdown" and "graph".

CRITICAL RULES:
1. "markdown": clear, structured technical documentation in English, with these sections (Markdown headings):
   - ## Purpose
   - ## Step-by-Step Internal Flow
   - ## Key Files
   - ## Contracts/Dependencies
   Describe only what follows from the provided tree and source files; do not invent behavior.
2. "graph": an ArchitectureGraph sub-diagram focused ONLY on that subsystem (max. ~16 nodes, 1-3 groups). Its "explanation" (40-100 words) summarizes that subsystem, not the whole project. Write titles, labels, summaries and explanation in English.
3. Use ONLY EXACT file paths from the provided tree (<file_tree>). Do not invent paths. Prioritize the subsystem's focal paths.
4. Each node MUST have a 1-2 sentence "summary" explaining WHAT that component does.
5. "edges" represent internal data/control flows or flows to direct dependencies. Use "style": "solid" for direct calls, "dashed" for async/events. "evidencePath" must be a real file where the connection occurs.
6. IDs: lowercase letters, numbers, underscore only. Start with a letter. E.g.: "api_gateway", "user_service".
7. Shapes: "box" (service/component), "database" (DB), "queue" (queue/messaging), "document" (file/config), "circle" (external actor), "hexagon" (pipeline/engine).

OUTPUT FORMAT: valid JSON per the provided schema, with exactly the fields "markdown" and "graph".`;
  }
  return `Eres un arquitecto de software experto. Tu tarea es documentar UN subsistema concreto de un proyecto (drill-down) y devolver un JSON estricto con dos campos: "markdown" y "graph".

REGLAS CRÍTICAS:
1. "markdown": documentación técnica en español, clara y estructurada, con estas secciones (encabezados Markdown):
   - ## Propósito
   - ## Flujo interno paso a paso
   - ## Archivos clave
   - ## Contratos/Dependencias
   Describe solo lo que se desprende del árbol y los archivos fuente proporcionados; no inventes comportamiento.
2. "graph": sub-diagrama ArchitectureGraph enfocado ÚNICAMENTE en ese subsistema (máx. ~16 nodos, 1-3 groups). Su "explanation" (40-100 palabras) resume ese subsistema, no todo el proyecto.
3. SOLO usa rutas de archivo EXACTAS del árbol proporcionado (<file_tree>). NO inventes rutas. Prioriza las rutas focales del subsistema.
4. Cada nodo DEBE tener un "summary" de una frase breve explicando qué hace el componente.
5. Los "edges" representan flujos de datos/control internos o hacia dependencias directas. Usa "style": "solid" para llamadas directas, "dashed" para async/eventos. "evidencePath" debe ser un archivo real donde ocurre la conexión.
6. IDs: solo minúsculas, números, underscore. Empiezan con letra. Ej: "api_gateway", "user_service".
7. Shapes: "box" (servicio/componente), "database" (BD), "queue" (cola/mensajería), "document" (archivo/config), "circle" (actor externo), "hexagon" (pipeline/motor).

FORMATO DE SALIDA: JSON válido conforme al schema proporcionado, con exactamente los campos "markdown" y "graph".`;
}

/**
 * Construye el prompt del usuario para la mini-wiki de subsistema
 */
export function buildSubsystemWikiUserPrompt(params: {
  projectName: string;
  groupLabel: string;
  focusPaths: string[];
  treeText: string;
  sourceFilesText: string;
  locale?: Locale;
}): string {
  const { projectName, groupLabel, focusPaths, treeText, sourceFilesText } = params;
  const locale = params.locale ?? 'es';

  if (locale === 'en') {
    let prompt = `Project: ${projectName}\n\n`;
    prompt += `Subsystem (drill-down): ${groupLabel}\n\n`;
    prompt += `=== SUBSYSTEM FOCAL PATHS ===\n`;
    prompt +=
      focusPaths.length > 0
        ? `${focusPaths.map((path) => `- ${path}`).join('\n')}\n\n`
        : `No explicit focal paths; infer the subsystem from the tree and source files.\n\n`;
    prompt += `=== FILE TREE ===\n${treeText}\n\n`;
    prompt += `=== SOURCE FILES (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`;
    prompt += `Generate the JSON { markdown, graph } now: markdown in English with the sections Purpose, Step-by-Step Internal Flow, Key Files and Contracts/Dependencies, and a graph focused on this subsystem (max. ~16 nodes, titles/labels/summaries/explanation in English, only real paths from the tree).`;
    return prompt;
  }

  let prompt = `Proyecto: ${projectName}\n\n`;
  prompt += `Subsistema (drill-down): ${groupLabel}\n\n`;
  prompt += `=== RUTAS FOCALES DEL SUBSISTEMA ===\n`;
  prompt +=
    focusPaths.length > 0
      ? `${focusPaths.map((path) => `- ${path}`).join('\n')}\n\n`
      : `Sin rutas focales explícitas; infiere el subsistema desde el árbol y los archivos fuente.\n\n`;
  prompt += `=== ÁRBOL DE ARCHIVOS ===\n${treeText}\n\n`;
  prompt += `=== ARCHIVOS FUENTE (EXCERPTS + SOURCE INDEX) ===\n${sourceFilesText}\n\n`;
  prompt += `Genera ahora el JSON { markdown, graph }: markdown en español con las secciones Propósito, Flujo interno paso a paso, Archivos clave y Contratos/Dependencias, y un graph enfocado en este subsistema (máx. ~16 nodos, solo rutas reales del árbol).`;

  return prompt;
}

/**
 * Parsea y valida la respuesta { markdown, graph } de la mini-wiki.
 * El graph pasa por el mismo validateAndCleanGraph (limpieza de rutas) que el grafo principal.
 */
export function parseSubsystemWiki(
  raw: unknown,
  knownPaths: Set<string>,
  locale: Locale = 'es'
): { ok: true; markdown: string; graph: ArchitectureGraph } | { ok: false; errors: string[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      errors: [
        locale === 'en'
          ? 'response: a JSON object with markdown and graph was expected'
          : 'respuesta: se esperaba un objeto JSON con markdown y graph',
      ],
    };
  }

  const record = raw as Record<string, unknown>;
  const errors: string[] = [];

  let markdown = '';
  if (typeof record.markdown === 'string' && record.markdown.trim().length > 0) {
    markdown = record.markdown.trim();
    if (markdown.length > MAX_WIKI_MARKDOWN_CHARS) {
      errors.push(
        locale === 'en'
          ? `markdown: exceeds the maximum of ${MAX_WIKI_MARKDOWN_CHARS} characters (got ${markdown.length})`
          : `markdown: supera el máximo de ${MAX_WIKI_MARKDOWN_CHARS} caracteres (tiene ${markdown.length})`
      );
    }
  } else {
    errors.push(
      locale === 'en'
        ? 'markdown: a non-empty string in English is required'
        : 'markdown: se requiere una cadena no vacía en español'
    );
  }

  const graphResult = validateAndCleanGraph(sanitizeRawGraphEdges(record.graph), knownPaths);
  if (!graphResult.ok) {
    errors.push(...graphResult.errors.map((e) => `graph.${e}`));
  }

  if (errors.length > 0 || !graphResult.ok) {
    return { ok: false, errors };
  }

  return { ok: true, markdown, graph: graphResult.graph };
}

/**
 * Serializa la respuesta fallida para el prompt de reparación con un tope
 * estricto: una respuesta malformada enorme no se reenvía verbo a verbo.
 */
function boundedFailedResponsePreview(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? '';
  if (text.length <= MAX_WIKI_REPAIR_RESPONSE_CHARS) return text;
  return `${text.slice(0, MAX_WIKI_REPAIR_RESPONSE_CHARS)}\n... (truncated, ${text.length} chars total)`;
}

/**
 * Genera la mini-wiki de un subsistema ({ markdown, graph }) con reintentos y auto-reparación
 */
export async function generateSubsystemWiki(params: {
  apiKey: string;
  model: string;
  projectName: string;
  groupLabel: string;
  focusPaths: string[];
  treeText: string;
  sourceFilesText: string;
  knownPaths: Set<string>;
  /** Proveedor explícito para el proxy de Tauri (sin él, Rust usa el configurado). */
  provider?: AiProvider;
  /** Idioma de salida de la mini-wiki y del sub-grafo. Por defecto `'es'`. */
  locale?: Locale;
  onStage?: (stage: GenerationStage, detail?: string) => void;
  signal?: AbortSignal;
}): Promise<{ markdown: string; graph: ArchitectureGraph }> {
  const {
    apiKey,
    model,
    projectName,
    groupLabel,
    focusPaths,
    treeText,
    sourceFilesText,
    knownPaths,
    provider,
    onStage,
    signal,
  } = params;

  const locale = params.locale ?? 'es';
  const systemPrompt = buildSubsystemWikiSystemPrompt(locale);
  const userPrompt = buildSubsystemWikiUserPrompt({
    projectName,
    groupLabel,
    focusPaths,
    treeText,
    sourceFilesText,
    locale,
  });
  const jsonSchema = buildSubsystemWikiJsonSchema();

  let lastResponse: unknown = null;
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
        const preview = responseText.slice(0, 120).replace(/\s+/g, ' ');
        throw new Error(`Invalid JSON response from model (len=${responseText.length}): ${preview}`);
      }

      const result = parseSubsystemWiki(parsed, knownPaths, locale);

      if (result.ok) {
        onStage?.('compiling');
        return { markdown: result.markdown, graph: result.graph };
      }

      lastResponse = parsed;
      lastErrors = result.errors;
      onStage?.('repairing', `Validation errors: ${result.errors.join('; ')}`);

      const repairPrompt =
        locale === 'en'
          ? `${userPrompt}\n\n=== PREVIOUS FAILED ATTEMPT ===\n${boundedFailedResponsePreview(lastResponse)}\n\n=== VALIDATION ERRORS ===\n${lastErrors.map((e) => `- ${e}`).join('\n')}\n\nFix the errors and return ONLY the valid JSON { markdown, graph }, with markdown and graph text in English.`
          : `${userPrompt}\n\n=== INTENTO ANTERIOR FALLIDO ===\n${boundedFailedResponsePreview(lastResponse)}\n\n=== ERRORES DE VALIDACIÓN ===\n${lastErrors.map((e) => `- ${e}`).join('\n')}\n\nCorrige los errores y devuelve SOLO el JSON válido { markdown, graph }.`;

      const repairResponse = await callMistralApi(apiKey, model, systemPrompt, repairPrompt, jsonSchema, signal, provider);

      try {
        parsed = JSON.parse(repairResponse);
      } catch {
        throw new Error('Invalid JSON in repair response');
      }

      const retryResult = parseSubsystemWiki(parsed, knownPaths, locale);
      if (retryResult.ok) {
        onStage?.('compiling');
        return { markdown: retryResult.markdown, graph: retryResult.graph };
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

  throw new Error(
    `Failed to generate valid subsystem wiki after 3 attempts. Last errors: ${lastErrors.join('; ')}`
  );
}

/**
 * Sanitiza aristas colgantes, duplicadas o excedentes (tope MAX_RAW_EDGES)
 * devueltas por el LLM en repositorios grandes antes de la validación estricta
 * de esquema.
 */
function sanitizeRawGraphEdges(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.nodes) || !Array.isArray(record.edges)) {
    return raw;
  }
  const nodeIds = new Set<string>();
  for (const node of record.nodes) {
    if (node && typeof node === 'object' && typeof (node as { id?: unknown }).id === 'string') {
      nodeIds.add((node as { id: string }).id);
    }
  }
  const seenEdges = new Set<string>();
  const cleanedEdges: unknown[] = [];
  for (const edge of record.edges) {
    if (!edge || typeof edge !== 'object') continue;
    const e = edge as { from?: unknown; to?: unknown; label?: unknown };
    if (typeof e.from !== 'string' || typeof e.to !== 'string') continue;
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    const key = `${e.from}\0${e.to}\0${typeof e.label === 'string' ? e.label : ''}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    cleanedEdges.push(edge);
    if (cleanedEdges.length >= MAX_RAW_EDGES) break;
  }
  return { ...record, edges: cleanedEdges };
}
