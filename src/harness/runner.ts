import type { Locale } from '../i18n/types';
import {
  MAX_MEMORY_SUMMARY_CHARS,
  buildCompactMemoryUserPrompt,
  buildHarnessSystemPrompt,
  buildSynthesisInstruction,
  compactMemorySystemPrompt,
} from './prompts';
import {
  createTauriToolExecutors,
  executeHarnessTool,
  getAvailableTools,
} from './tools';
import type {
  HarnessAttemptPhase,
  HarnessAttemptTrace,
  HarnessChatTransport,
  HarnessClassificationInput,
  HarnessContentShape,
  HarnessErrorKind,
  HarnessFinishReason,
  HarnessResponseClassification,
  HarnessResult,
  HarnessTurnOutcome,
  LlmChatMessage,
  LlmChatResponse,
  LlmToolCall,
  RunHarnessOptions,
  ToolCallTrace,
  TurnTrace,
} from './types';

const DEFAULT_MAX_ROUNDS = 6;
const DEFAULT_MAX_TOOL_CALLS_PER_ROUND = 4;
const DEFAULT_MAX_TOTAL_TOOL_CALLS = 12;
const DEFAULT_MAX_SENDS = 8;
const DEFAULT_TURN_TIMEOUT_MS = 45_000;
const DEFAULT_INVESTIGATION_CUTOFF_MS = 35_000;
const DEFAULT_MIN_RECOVERY_REMAINING_MS = 5_000;
const MAX_HISTORY_MESSAGES = 6; // Últimos 3 turnos completos (3 user + 3 assistant)

interface ParsedChatCompletion {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: unknown;
      refusal?: string | null;
      tool_calls?: LlmToolCall[];
      reasoning_content?: unknown;
      reasoning?: unknown;
      thinking?: unknown;
      reasoning_details?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/** Normaliza el `finish_reason` crudo del proveedor a un valor conocido. */
export function normalizeFinishReason(raw: string | null | undefined): HarnessFinishReason {
  switch (raw) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

/** Resultado de normalizar el `message` de una respuesta del proveedor. */
export interface NormalizedAssistantContent {
  /** Solo texto visible; el razonamiento nunca entra aquí ni se expone. */
  text: string;
  contentShape: HarnessContentShape;
  reasoningPresent: boolean;
  /** Caracteres de razonamiento detectados (diagnóstico; nunca el contenido). */
  reasoningLength: number;
}

const REASONING_BLOCK_TYPES = new Set([
  'reasoning',
  'thinking',
  'thought',
  'reasoning_text',
  'redacted_thinking',
]);

const REASONING_FIELDS = [
  'reasoning_content',
  'reasoning',
  'thinking',
  'thought',
  'reasoning_text',
  'reasoning_details',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Suma longitudes de cadenas dentro de un valor de razonamiento, sin conservarlas. */
function reasoningValueLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + reasoningValueLength(item), 0);
  }
  if (isRecord(value)) {
    return Object.values(value).reduce<number>(
      (sum, item) => sum + reasoningValueLength(item),
      0
    );
  }
  return 0;
}

function hasReasoningValue(value: unknown): boolean {
  return reasoningValueLength(value) > 0;
}

/**
 * Adaptador de la frontera del harness: normaliza el `message` del proveedor
 * (`content` como cadena, como arreglo de bloques o como bloque único, más
 * campos de razonamiento separados) a texto visible. El contenido de
 * razonamiento solo se detecta y se mide; jamás se devuelve ni se registra.
 */
export function normalizeAssistantContent(message: unknown): NormalizedAssistantContent {
  const empty = (contentShape: HarnessContentShape): NormalizedAssistantContent => ({
    text: '',
    contentShape,
    reasoningPresent: false,
    reasoningLength: 0,
  });
  if (!isRecord(message)) return empty('unknown');

  let reasoningPresent = false;
  let reasoningLength = 0;
  const noteReasoning = (value: unknown) => {
    if (hasReasoningValue(value)) {
      reasoningPresent = true;
      reasoningLength += reasoningValueLength(value);
    }
  };
  for (const field of REASONING_FIELDS) {
    if (field in message) noteReasoning(message[field]);
  }

  const content = message.content;
  const visibleParts: string[] = [];
  let containerShape: HarnessContentShape = 'unknown';

  const absorbBlock = (block: unknown): void => {
    if (typeof block === 'string') {
      visibleParts.push(block);
      return;
    }
    if (!isRecord(block)) return;
    const type = typeof block.type === 'string' ? block.type.toLowerCase() : '';
    const reasoningValue =
      block.thinking ?? block.reasoning ?? block.reasoning_content ?? block.thought;
    if (
      REASONING_BLOCK_TYPES.has(type) ||
      reasoningValue !== undefined
    ) {
      // Un bloque de razonamiento puede traer su texto en `text`/`content`.
      noteReasoning(reasoningValue ?? block.text ?? block.content ?? block);
      return;
    }
    if (type === '' || type === 'text' || type === 'output_text' || type === 'input_text') {
      if (typeof block.text === 'string') visibleParts.push(block.text);
      else if (typeof block.content === 'string') visibleParts.push(block.content);
      else if (Array.isArray(block.content)) block.content.forEach(absorbBlock);
    }
  };

  if (typeof content === 'string') {
    containerShape = content.trim() ? 'string_text' : 'string_empty';
    visibleParts.push(content);
  } else if (Array.isArray(content)) {
    containerShape = 'array';
    content.forEach(absorbBlock);
  } else if (isRecord(content)) {
    containerShape = 'array';
    absorbBlock(content);
  }

  const text = visibleParts.join('').trim();
  const contentShape: HarnessContentShape = !text && reasoningPresent
    ? 'reasoning_only'
    : containerShape;
  return { text, contentShape, reasoningPresent, reasoningLength };
}

/**
 * Clasifica la señal recibida del proveedor según la tabla de decisión del plan:
 * texto útil, llamadas válidas, vacío recuperable, llamadas fuera de fase,
 * bloqueo explícito o error de protocolo diferenciado.
 */
export function classifyResponse(
  input: HarnessClassificationInput
): HarnessResponseClassification {
  if (!input.hasChoice || !input.hasMessage) return 'protocol_error';
  if (input.finishReason === 'content_filter') return 'blocked';
  if (input.toolCallsRequested > 0 && !input.toolsAllowed) return 'tools_out_of_phase';
  if (input.toolCallsRequested > 0) return 'tool_calls';
  if (input.hasText) {
    return input.finishReason === 'length' ? 'answer_partial' : 'answer';
  }
  return input.reasoningPresent ? 'reasoning_only' : 'provider_empty';
}

/**
 * Crea un transporte Tauri que envía el payload al proxy seguro de Rust (mistral_chat)
 * con soporte opcional para elegir proveedor (mistral u openrouter).
 */
function createDefaultTauriTransport(
  provider?: 'mistral' | 'openrouter'
): HarnessChatTransport {
  return async (
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<LlmChatResponse> => {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    signal?.throwIfAborted();
    return new Promise<LlmChatResponse>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      invoke<LlmChatResponse>('mistral_chat', {
        body: payload,
        provider: provider ?? null,
      })
        .then((res) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        })
        .catch((err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
    });
  };
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Filtra turnos huérfanos y garantiza alternancia user/assistant válida antes del nuevo mensaje user.
 */
function sanitizeHistory(history: RunHarnessOptions['history']): LlmChatMessage[] {
  const cleaned: LlmChatMessage[] = [];
  for (const item of history.slice(-MAX_HISTORY_MESSAGES)) {
    const text = item.content.trim();
    if (!text) continue;
    const prev = cleaned[cleaned.length - 1];
    if (!prev) {
      if (item.role === 'user') {
        cleaned.push({ role: 'user', content: text });
      }
      continue;
    }
    if (prev.role === item.role) {
      cleaned[cleaned.length - 1] = { role: item.role, content: text };
    } else {
      cleaned.push({ role: item.role, content: text });
    }
  }
  // Evita terminar el historial en 'user' porque a continuación se añade el nuevo prompt 'user'.
  if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === 'user') {
    cleaned.pop();
  }
  return cleaned;
}

/**
 * Ejecuta un turno completo del mini-agente con loop acotado de herramientas,
 * fallback automático sin tools si el modelo los rechaza, y traza de observabilidad.
 */
export async function runHarnessTurn(options: RunHarnessOptions): Promise<HarnessResult> {
  const startedAt = performance.now();
  const limit = (requested: number | undefined, ceiling: number) =>
    requested !== undefined && Number.isFinite(requested)
      ? Math.max(0, Math.min(Math.floor(requested), ceiling))
      : ceiling;
  // Las seis rondas son un máximo: se respetan valores menores de configuración.
  const maxRounds = limit(options.maxRounds, DEFAULT_MAX_ROUNDS);
  const maxToolCallsPerRound = limit(options.maxToolCallsPerRound, DEFAULT_MAX_TOOL_CALLS_PER_ROUND);
  const maxTotalToolCalls = limit(options.maxTotalToolCalls, DEFAULT_MAX_TOTAL_TOOL_CALLS);
  const maxSends = limit(options.maxSends, DEFAULT_MAX_SENDS);
  const investigationCutoffMs = limit(options.investigationCutoffMs, DEFAULT_INVESTIGATION_CUTOFF_MS);
  const minRecoveryRemainingMs = options.minRecoveryRemainingMs ?? DEFAULT_MIN_RECOVERY_REMAINING_MS;
  const transport: HarnessChatTransport =
    options.transport ?? createDefaultTauriTransport(options.provider);
  const executors = options.executors ?? createTauriToolExecutors(options.context.projectPath);

  const timeoutMs = limit(options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const onExternalAbort = () => timeoutController.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (options.signal?.aborted) {
    timeoutController.abort();
  }

  const assertNotAborted = () => {
    if (timedOut || performance.now() - startedAt >= timeoutMs) {
      throw new Error('Tiempo de espera agotado al consultar el modelo.');
    }
    if (timeoutController.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };

  // El transporte y las herramientas nativas pueden seguir trabajando tras cancelar.
  // Dejar de esperar en ambos casos y descartar el resultado tardío.
  const withinTurn = async <T>(start: () => Promise<T>): Promise<T> => {
    assertNotAborted();
    const { signal } = timeoutController;
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const value = await Promise.race([start(), aborted]);
      assertNotAborted();
      return value;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    const effectiveLocale: Locale =
      options.locale ?? options.context.locale ?? 'es';
    const messages: LlmChatMessage[] = [
      {
        role: 'system',
        content: buildHarnessSystemPrompt(options.context, effectiveLocale),
      },
      ...sanitizeHistory(options.history),
      { role: 'user', content: options.question.trim() },
    ];

    const toolCallsTrace: ToolCallTrace[] = [];
    const filesReadSet = new Set<string>();
    const attempts: HarnessAttemptTrace[] = [];
    let requestIndex = 0;
    let recoveryCount = 0;
    let redactedCount = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let rounds = 0;
    let usedFallback = false;
    let totalToolCallsExecuted = 0;

    // Máquina de fases: investigación (con herramientas) → síntesis (cierre sin
    // herramientas) → recuperación única (otro cierre sin herramientas).
    let phase: HarnessAttemptPhase = 'investigation';
    let completedRounds = 0;
    let synthesisAdded = false;
    let incompleteBatch = false;
    let recoveryContextBuilt = false;

    const ensureSynthesisInstruction = () => {
      if (synthesisAdded) return;
      const instruction = buildSynthesisInstruction(effectiveLocale);
      messages[0] = {
        role: 'system',
        content: `${messages[0].content ?? ''}\n\n${instruction}`,
      };
      synthesisAdded = true;
    };

    const accumulateUsage = (usage?: ParsedChatCompletion['usage']) => {
      if (!usage) return;
      promptTokens += usage.prompt_tokens ?? 0;
      completionTokens += usage.completion_tokens ?? 0;
      totalTokens += usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
    };

    const buildTrace = (outcome: HarnessTurnOutcome, closeCause: string): TurnTrace => ({
      model: options.model,
      rounds,
      durationMs: Math.round(performance.now() - startedAt),
      toolCalls: toolCallsTrace,
      filesRead: Array.from(filesReadSet),
      redactedCount,
      promptTokens,
      completionTokens,
      totalTokens,
      usedFallback,
      attempts,
      outcome,
      closeCause,
      recoveryCount,
    });

    const buildSuccess = (
      answer: string,
      outcome: HarnessTurnOutcome,
      closeCause: string
    ): HarnessResult => ({
      ok: true,
      answer,
      trace: buildTrace(outcome, closeCause),
    });

    const buildFailure = (
      kind: HarnessErrorKind,
      message: string,
      outcome: HarnessTurnOutcome,
      closeCause: string
    ): HarnessResult => ({
      ok: false,
      error: { kind, message },
      trace: buildTrace(outcome, closeCause),
    });

    const countToolOperations = (): string => {
      const counts = new Map<string, number>();
      for (const call of toolCallsTrace) {
        counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
      }
      return Array.from(counts.entries())
        .map(([name, count]) => `${name} ×${count}`)
        .join(', ');
    };

    /**
     * Fallback local determinista: evidencia útil construida solo desde la
     * traza (rutas leídas y operaciones por nombre). No inventa conclusiones,
     * no cita líneas no verificadas y nunca incluye argumentos ni salidas.
     */
    const buildFallbackMessage = (headline: string, limitation?: string): string => {
      const en = effectiveLocale === 'en';
      const parts = [headline];
      if (filesReadSet.size > 0) {
        parts.push(
          en
            ? `Files reviewed: ${Array.from(filesReadSet).join(', ')}.`
            : `Archivos revisados: ${Array.from(filesReadSet).join(', ')}.`
        );
      }
      if (toolCallsTrace.length > 0) {
        parts.push(
          en
            ? `Operations performed: ${countToolOperations()}.`
            : `Operaciones realizadas: ${countToolOperations()}.`
        );
      }
      if (limitation) {
        parts.push(en ? `Limitation: ${limitation}.` : `Limitación: ${limitation}.`);
      }
      return parts.join('\n');
    };

    /** Limitation line from the last attempt's sanitized shape metadata. */
    const lastAttemptLimitation = (context: 'retry' | 'recovery' | 'no_time'): string => {
      const last = attempts[attempts.length - 1];
      const shape = last?.contentShape ?? 'unknown';
      const finish = last?.finishReason ?? 'unknown';
      if (effectiveLocale === 'en') {
        return context === 'retry'
          ? `the provider returned no visible text (shape: ${shape}, finish_reason: ${finish}) after the retry`
          : context === 'recovery'
            ? `the provider returned no visible text (shape: ${shape}, finish_reason: ${finish}) during recovery`
            : `the provider returned no visible text (shape: ${shape}, finish_reason: ${finish}) and no time remained to retry`;
      }
      return context === 'retry'
        ? `el proveedor respondió sin texto visible (forma: ${shape}, finish_reason: ${finish}) tras el reintento`
        : context === 'recovery'
          ? `el proveedor respondió sin texto visible (forma: ${shape}, finish_reason: ${finish}) durante la recuperación`
          : `el proveedor respondió sin texto visible (forma: ${shape}, finish_reason: ${finish}) y no quedó tiempo para reintentar`;
    };

    /**
     * Contexto reducido de recuperación: sistema original (con la instrucción
     * de síntesis ya añadida) + contrato de texto final explícito, y un único
     * mensaje de usuario con la pregunta y el resumen de evidencia. Es un
     * contrato distinto al del intento fallido, no una repetición.
     */
    const buildRecoveryMessages = (): void => {
      const en = effectiveLocale === 'en';
      const systemContent = `${messages[0].content ?? ''}\n\n${
        en
          ? 'RECOVERY CONTRACT: tools are disabled. Reply with the final visible text only, briefly and based solely on the following evidence. Do not include internal reasoning. If the evidence is insufficient, state the concrete limitation in the final text.'
          : 'CONTRATO DE RECUPERACIÓN: las herramientas están deshabilitadas. Responde solo con el texto final visible, breve y basado únicamente en la evidencia siguiente. No incluyas razonamiento interno. Si la evidencia no alcanza, indica la limitación concreta en el texto final.'
      }`;

      const evidenceLines: string[] = [];
      let evidenceChars = 0;
      for (const message of messages) {
        if (message.role !== 'tool') continue;
        const output = (message.content ?? '').slice(0, 700);
        const line = `- ${message.name ?? 'tool'}: ${output}`;
        if (evidenceChars + line.length > 6000) break;
        evidenceChars += line.length;
        evidenceLines.push(line);
      }
      const evidence = evidenceLines.length > 0
        ? evidenceLines.join('\n')
        : en
          ? 'No tool operations were performed in this turn.'
          : 'Sin operaciones con herramientas en este turno.';

      const userContent = en
        ? [
            `Original question: ${options.question.trim()}`,
            '',
            'Available evidence:',
            evidence,
            '',
            `Files reviewed: ${filesReadSet.size > 0 ? Array.from(filesReadSet).join(', ') : '(none)'}`,
            `Operations performed: ${toolCallsTrace.length > 0 ? countToolOperations() : '(none)'}`,
          ].join('\n')
        : [
            `Pregunta original: ${options.question.trim()}`,
            '',
            'Evidencia disponible:',
            evidence,
            '',
            `Archivos revisados: ${filesReadSet.size > 0 ? Array.from(filesReadSet).join(', ') : '(ninguno)'}`,
            `Operaciones realizadas: ${toolCallsTrace.length > 0 ? countToolOperations() : '(ninguna)'}`,
          ].join('\n');

      messages.splice(
        0,
        messages.length,
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent }
      );
    };

    // Reservar la ventana de síntesis incluso si una lectura nativa queda pendiente.
    const runTool = async (call: LlmToolCall) => {
      const remaining = investigationCutoffMs - (performance.now() - startedAt);
      if (remaining <= 0) return null;
      let cutoff: ReturnType<typeof setTimeout> | undefined;
      try {
        return await withinTurn(() => Promise.race([
          executeHarnessTool(call.function.name, parseToolArgs(call.function.arguments), options.context, executors),
          new Promise<null>(resolve => { cutoff = setTimeout(() => resolve(null), remaining); }),
        ]));
      } finally {
        clearTimeout(cutoff);
      }
    };

    while (true) {
      assertNotAborted();

      const elapsedMs = performance.now() - startedAt;
      const remainingMs = timeoutMs - elapsedMs;

      // Presupuesto global de envíos: tope absoluto del turno.
      if (requestIndex >= maxSends) {
        const headline = effectiveLocale === 'en'
          ? 'The global request budget for the provider was exhausted.'
          : 'Se agotó el presupuesto global de envíos al proveedor.';
        return buildFailure(
          'budget_exhausted',
          buildFallbackMessage(headline),
          'rounds_exhausted',
          `Presupuesto de ${maxSends} envíos agotado.`
        );
      }

      // Cierre de investigación por tiempo: desde el corte, solo síntesis/recuperación.
      if (phase === 'investigation' && elapsedMs >= investigationCutoffMs) {
        phase = 'synthesis';
      }

      // Al agotar las rondas o el presupuesto de herramientas se pasa a síntesis.
      if (
        phase === 'investigation' &&
        (maxToolCallsPerRound === 0 || completedRounds >= maxRounds || totalToolCallsExecuted >= maxTotalToolCalls)
      ) {
        phase = 'synthesis';
      }

      // Reserva de cierre + recuperación: al menos dos envíos quedan para
      // síntesis y recuperación aunque la investigación aún tenga rondas.
      if (
        phase === 'investigation' &&
        requestIndex > 0 &&
        maxSends >= 3 &&
        requestIndex >= maxSends - 2
      ) {
        phase = 'synthesis';
      }

      // Ventana mínima para la recuperación única: si no queda tiempo, se detiene.
      if (phase === 'recovery' && remainingMs < minRecoveryRemainingMs) {
        const en = effectiveLocale === 'en';
        const headline = en
          ? filesReadSet.size > 0
            ? `I reviewed ${filesReadSet.size} file${filesReadSet.size === 1 ? '' : 's'}, but there is no time left to retry. You can try again.`
            : 'There is no time left to retry. You can try again.'
          : filesReadSet.size > 0
            ? `Revisé ${filesReadSet.size} archivo${filesReadSet.size === 1 ? '' : 's'}, pero no queda tiempo para reintentar. Puedes volver a intentar.`
            : 'No queda tiempo para reintentar. Puedes volver a intentar.';
        return buildFailure(
          'budget_exhausted',
          buildFallbackMessage(headline, lastAttemptLimitation('no_time')),
          'empty_response',
          'Tiempo insuficiente para la recuperación única.'
        );
      }

      const allowTools = phase === 'investigation';
      if (phase !== 'investigation') {
        ensureSynthesisInstruction();
      }

      if (allowTools) rounds = completedRounds + 1;
      const currentRound = Math.max(rounds, 1);

      if (phase === 'recovery' && !recoveryContextBuilt) {
        recoveryCount++;
        buildRecoveryMessages();
        recoveryContextBuilt = true;
      }

      const payload: Record<string, unknown> = {
        model: options.model,
        messages: [...messages],
        temperature: 0.2,
        max_tokens: 2048,
      };
      if (allowTools) {
        payload.tools = getAvailableTools(options.context);
        payload.tool_choice = 'auto';
      }

      const attemptStartedAt = performance.now();
      const response = await withinTurn(() => transport(payload, timeoutController.signal));
      const attemptEntry: HarnessAttemptTrace = {
        phase,
        requestIndex: ++requestIndex,
        round: currentRound,
        httpStatus: response.status,
        finishReason: 'unknown',
        hasText: false,
        toolCallsRequested: 0,
        toolCallsExecuted: 0,
        durationMs: Math.round(performance.now() - attemptStartedAt),
        promptTokens: null,
        completionTokens: null,
        contentShape: 'unknown',
        reasoningPresent: false,
        contentLength: 0,
        model: options.model,
        provider: options.provider ?? null,
      };
      attempts.push(attemptEntry);

      // El fallback vuelve al mismo control de presupuesto y ya no admite herramientas.
      if (allowTools && requestIndex === 1 && (response.status === 400 || response.status === 422)) {
        usedFallback = true;
        phase = 'fallback';
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        return buildFailure(
          'http_error',
          `Error del proveedor (HTTP ${response.status}).`,
          'http_error',
          `Error HTTP ${response.status} del proveedor.`
        );
      }

      let parsed: ParsedChatCompletion;
      try {
        parsed = JSON.parse(response.body);
      } catch {
        return buildFailure('protocol_error', 'Respuesta JSON inválida del proveedor.',
          'protocol_error', 'JSON inválido en la respuesta del proveedor.');
      }

      const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined;
      const assistantMsg = choice?.message;
      const finishReason = normalizeFinishReason(choice?.finish_reason);
      const content = assistantMsg?.content;
      const normalized = normalizeAssistantContent(assistantMsg);
      const rawText = normalized.text;
      const hasText = rawText.length > 0;
      const calls = assistantMsg?.tool_calls ?? [];
      const toolCalls = Array.isArray(calls) ? calls : [];
      const validMessage = !!assistantMsg && typeof assistantMsg === 'object'
        && !Array.isArray(assistantMsg)
        && (content == null || typeof content === 'string' || Array.isArray(content) || isRecord(content))
        && Array.isArray(calls) && calls.every(call =>
          typeof call?.id === 'string' && call.id.length > 0
          && typeof call.function?.name === 'string'
          && typeof call.function.arguments === 'string');
      const usage = parsed?.usage;
      const tokenCount = (n?: number) => n != null && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
      const counts = {
        prompt_tokens: tokenCount(usage?.prompt_tokens),
        completion_tokens: tokenCount(usage?.completion_tokens),
        total_tokens: tokenCount(usage?.total_tokens),
      };
      accumulateUsage(counts);
      attemptEntry.finishReason = finishReason;
      attemptEntry.hasText = hasText;
      attemptEntry.toolCallsRequested = toolCalls.length;
      attemptEntry.promptTokens = counts.prompt_tokens ?? null;
      attemptEntry.completionTokens = counts.completion_tokens ?? null;
      attemptEntry.contentShape = normalized.contentShape;
      attemptEntry.reasoningPresent = normalized.reasoningPresent;
      attemptEntry.contentLength = rawText.length;

      const refusal = assistantMsg?.refusal;
      const classification = finishReason === 'content_filter' ||
        (typeof refusal === 'string' && refusal.trim()) || choice?.finish_reason === 'refusal'
        ? 'blocked'
        : classifyResponse({
            hasChoice: !!choice,
            hasMessage: validMessage,
            hasText,
            toolCallsRequested: toolCalls.length,
            toolsAllowed: allowTools,
            finishReason,
            reasoningPresent: normalized.reasoningPresent,
            contentShape: normalized.contentShape,
          });

      switch (classification) {
        case 'answer':
          if (incompleteBatch) {
            return buildSuccess(rawText, 'answered_partial', 'Cobertura parcial por límite de herramientas o tiempo.');
          }
          return buildSuccess(rawText, phase === 'recovery' ? 'recovered' : 'answered', 'Respuesta final del modelo.');

        case 'answer_partial':
          return buildSuccess(
            rawText,
            'answered_partial',
            'Respuesta entregada con corte por longitud (parcial).'
          );

        case 'tool_calls': {
          // Llamadas válidas durante la investigación: se ejecutan dentro del presupuesto.
          completedRounds++;
          const remainingToolBudget = maxTotalToolCalls - totalToolCallsExecuted;
          const boundedCalls = toolCalls.slice(
            0,
            Math.min(maxToolCallsPerRound, Math.max(0, remainingToolBudget))
          );
          const executed: LlmToolCall[] = [];
          const results: LlmChatMessage[] = [];
          for (const call of boundedCalls) {
            const outcome = await runTool(call);
            if (!outcome) break;
            executed.push(call);
            totalToolCallsExecuted++;
            attemptEntry.toolCallsExecuted++;
            toolCallsTrace.push(outcome.trace);
            if (outcome.fileRead) {
              filesReadSet.add(outcome.fileRead);
            }
            redactedCount += outcome.redactedCount;
            results.push({
              role: 'tool',
              tool_call_id: call.id,
              name: call.function.name,
              content: outcome.output,
            });
          }
          if (executed.length) {
            messages.push({ role: 'assistant', content: rawText, tool_calls: executed }, ...results);
          }
          if (executed.length < toolCalls.length) {
            incompleteBatch = true;
            phase = 'synthesis';
          }
          continue;
        }

        case 'provider_empty':
        case 'reasoning_only':
        case 'empty': {
          if (phase === 'recovery') {
            // Segundo vacío: fallback determinista con evidencia de la traza.
            // El turno sigue siendo un fallo tipado: el aviso no se guarda
            // como respuesta del asistente en el historial.
            const en = effectiveLocale === 'en';
            const headline = en
              ? filesReadSet.size > 0
                ? `I reviewed ${filesReadSet.size} file${filesReadSet.size === 1 ? '' : 's'}, but the model returned no text after the retry. You can try again.`
                : 'The model returned no text after the retry. You can try again.'
              : filesReadSet.size > 0
                ? `Revisé ${filesReadSet.size} archivo${filesReadSet.size === 1 ? '' : 's'}, pero el modelo no devolvió texto tras el reintento. Puedes volver a intentar.`
                : 'El modelo no devolvió texto tras el reintento. Puedes volver a intentar.';
            return buildFailure(
              'empty_after_recovery',
              buildFallbackMessage(headline, lastAttemptLimitation('retry')),
              'empty_after_recovery',
              'Segundo vacío tras la recuperación única.'
            );
          }
          // Primer vacío recuperable: recuperación única con contexto
          // reducido y contrato distinto, sin añadir el mensaje vacío.
          phase = 'recovery';
          continue;
        }

        case 'tools_out_of_phase': {
          // Llamadas durante el cierre: no se ejecutan; se registra el incumplimiento.
          if (hasText) {
            return buildSuccess(
              rawText,
              'answered_partial',
              'El modelo solicitó herramientas durante el cierre; se entrega el texto sin ejecutarlas.'
            );
          }
          if (phase === 'recovery') {
            const en = effectiveLocale === 'en';
            const headline = en
              ? 'The model requested tools during recovery and provided no text.'
              : 'El modelo solicitó herramientas durante la recuperación y no aportó texto.';
            const limitation = en
              ? 'the model requested tools during recovery without visible text'
              : 'el modelo solicitó herramientas durante la recuperación sin texto visible';
            return buildFailure(
              'tools_out_of_phase',
              buildFallbackMessage(headline, limitation),
              'empty_after_recovery',
              'Herramientas fuera de fase sin texto durante la recuperación.'
            );
          }
          phase = 'recovery';
          continue;
        }

        case 'blocked':
          return buildFailure(
            'blocked',
            rawText || (typeof refusal === 'string' && refusal.trim()) || 'El proveedor bloqueó la respuesta por filtro de contenido.',
            'blocked',
            'Respuesta bloqueada por filtro de contenido del proveedor.'
          );

        case 'protocol_error':
          return buildFailure(
            'protocol_error',
            'Respuesta del proveedor sin opciones o sin mensaje válido.',
            'protocol_error',
            'Estructura de respuesta inválida (sin choices o sin message).'
          );
      }
    }
  } catch (err) {
    if (timedOut) {
      throw new Error('Tiempo de espera agotado al consultar el modelo.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export interface CompactMemoryOptions {
  previousSummary: string;
  messagesToCompact: RunHarnessOptions['history'];
  model: string;
  provider?: 'mistral' | 'openrouter';
  /** Idioma del resumen compacto. Por defecto `'es'`. */
  locale?: Locale;
  signal?: AbortSignal;
  transport?: HarnessChatTransport;
}

/**
 * Fusiona turnos antiguos que salen de la ventana de 3 mensajes en un resumen muy compacto (<= 700 chars).
 */
export async function compactConversationMemory(
  options: CompactMemoryOptions
): Promise<string> {
  if (options.messagesToCompact.length === 0) {
    return options.previousSummary;
  }
  const transport = options.transport ?? createDefaultTauriTransport(options.provider);
  const locale = options.locale ?? 'es';
  const userPrompt = buildCompactMemoryUserPrompt(
    options.previousSummary,
    options.messagesToCompact,
    locale
  );

  const payload: Record<string, unknown> = {
    model: options.model,
    messages: [
      { role: 'system', content: compactMemorySystemPrompt(locale) },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.1,
    max_tokens: 260,
  };

  const res = await transport(payload, options.signal);
  if (res.status < 200 || res.status >= 300) {
    return options.previousSummary;
  }
  try {
    const parsed = JSON.parse(res.body) as ParsedChatCompletion;
    const text = normalizeAssistantContent(parsed.choices?.[0]?.message).text;
    return text ? text.slice(0, MAX_MEMORY_SUMMARY_CHARS) : options.previousSummary;
  } catch {
    return options.previousSummary;
  }
}
