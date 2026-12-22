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

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_MAX_TOOL_CALLS_PER_ROUND = 4;
const DEFAULT_TURN_TIMEOUT_MS = 45_000;
const MAX_HISTORY_MESSAGES = 6; // Últimos 3 turnos completos (3 user + 3 assistant)

interface ParsedChatCompletion {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: LlmToolCall[];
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
  return 'empty';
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
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const maxToolCallsPerRound = options.maxToolCallsPerRound ?? DEFAULT_MAX_TOOL_CALLS_PER_ROUND;
  const transport: HarnessChatTransport =
    options.transport ?? createDefaultTauriTransport(options.provider);
  const executors = options.executors ?? createTauriToolExecutors(options.context.projectPath);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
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
    if (timedOut) {
      throw new Error('Tiempo de espera agotado al consultar el modelo.');
    }
    if (timeoutController.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  };

  // Se carrera el transporte contra la señal interna para que el timeout actúe aunque el transporte ignore la señal.
  const callTransport = async (
    payload: Record<string, unknown>
  ): Promise<LlmChatResponse> => {
    const transportPromise = transport(payload, timeoutController.signal);
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (timeoutController.signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      timeoutController.signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true }
      );
    });
    try {
      return await Promise.race([transportPromise, abortPromise]);
    } catch (err) {
      if (timedOut) {
        throw new Error('Tiempo de espera agotado al consultar el modelo.');
      }
      throw err;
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

  // Máquina de fases: investigación (con herramientas) → síntesis (cierre sin
  // herramientas) → recuperación única (otro cierre sin herramientas).
  type TurnPhase = 'investigation' | 'synthesis' | 'recovery';
  let phase: TurnPhase = 'investigation';
  let completedRounds = 0;
  let synthesisAdded = false;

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

  while (true) {
    assertNotAborted();

    // Al agotar las rondas de investigación se pasa a síntesis.
    if (phase === 'investigation' && completedRounds >= maxRounds) {
      phase = 'synthesis';
    }

    const allowTools = phase === 'investigation' && !usedFallback;
    if (phase !== 'investigation') {
      ensureSynthesisInstruction();
    }

    const currentRound =
      phase === 'investigation' ? completedRounds + 1 : Math.max(completedRounds, 1);
    rounds = currentRound;

    const attemptPhase: HarnessAttemptPhase =
      phase === 'investigation'
        ? 'investigation'
        : phase === 'synthesis'
          ? 'synthesis'
          : 'recovery';

    const payload: Record<string, unknown> = {
      model: options.model,
      messages,
      temperature: 0.2,
      max_tokens: 2048,
    };
    if (allowTools) {
      payload.tools = getAvailableTools(options.context);
      payload.tool_choice = 'auto';
    }

    const attemptStartedAt = performance.now();
    let response = await callTransport(payload);
    let effectivePhase: HarnessAttemptPhase = attemptPhase;

    // Si el proveedor rechaza `tools` en la primera ronda, reintenta sin ellas
    // aplicando la instrucción de cierre (alternativa marcada como fallback).
    if (allowTools && completedRounds === 0 && (response.status === 400 || response.status === 422)) {
      attempts.push({
        phase: 'investigation',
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
      });
      usedFallback = true;
      ensureSynthesisInstruction();
      effectivePhase = 'fallback';
      const fallbackPayload: Record<string, unknown> = {
        model: options.model,
        messages,
        temperature: 0.2,
        max_tokens: 2048,
      };
      response = await callTransport(fallbackPayload);
    }

    // Error HTTP → fallo tipado (no se confunde con texto vacío).
    if (response.status < 200 || response.status >= 300) {
      attempts.push({
        phase: effectivePhase,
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
      });
      return buildFailure(
        'http_error',
        `Error del proveedor (HTTP ${response.status}): ${response.body.slice(0, 240)}`,
        'http_error',
        `Error HTTP ${response.status} del proveedor.`
      );
    }

    // JSON inválido → fallo tipado de protocolo, diferenciado del vacío.
    let parsed: ParsedChatCompletion;
    try {
      parsed = JSON.parse(response.body) as ParsedChatCompletion;
    } catch {
      attempts.push({
        phase: effectivePhase,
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
      });
      return buildFailure(
        'protocol_error',
        'Respuesta JSON inválida del proveedor.',
        'protocol_error',
        'JSON inválido en la respuesta del proveedor.'
      );
    }

    accumulateUsage(parsed.usage);
    const choice = parsed.choices?.[0];
    const assistantMsg = choice?.message;
    const finishReason = normalizeFinishReason(choice?.finish_reason);
    const rawText = (assistantMsg?.content ?? '').trim();
    const hasText = rawText.length > 0;
    const toolCallsRequested = assistantMsg?.tool_calls?.length ?? 0;
    const toolCalls = allowTools ? assistantMsg?.tool_calls ?? [] : [];

    const classification = classifyResponse({
      hasChoice: choice !== undefined,
      hasMessage: assistantMsg !== undefined,
      hasText,
      toolCallsRequested,
      toolsAllowed: allowTools,
      finishReason,
    });

    const attemptEntry: HarnessAttemptTrace = {
      phase: effectivePhase,
      requestIndex: ++requestIndex,
      round: currentRound,
      httpStatus: response.status,
      finishReason,
      hasText,
      toolCallsRequested,
      toolCallsExecuted: 0,
      durationMs: Math.round(performance.now() - attemptStartedAt),
      promptTokens: parsed.usage?.prompt_tokens ?? null,
      completionTokens: parsed.usage?.completion_tokens ?? null,
    };
    attempts.push(attemptEntry);

    switch (classification) {
      case 'answer':
        return buildSuccess(rawText, 'answered', 'Respuesta final del modelo.');

      case 'answer_partial':
        return buildSuccess(
          rawText,
          'answered_partial',
          'Respuesta entregada con corte por longitud (parcial).'
        );

      case 'tool_calls': {
        // Llamadas válidas durante la investigación: se ejecutan dentro del presupuesto.
        completedRounds++;
        const boundedCalls = toolCalls.slice(0, maxToolCallsPerRound);
        attemptEntry.toolCallsExecuted = boundedCalls.length;
        messages.push({
          role: 'assistant',
          content: assistantMsg?.content ?? '',
          tool_calls: boundedCalls,
        });
        for (const call of boundedCalls) {
          assertNotAborted();
          const parsedArgs = parseToolArgs(call.function.arguments);
          const outcome = await executeHarnessTool(
            call.function.name,
            parsedArgs,
            options.context,
            executors
          );
          toolCallsTrace.push(outcome.trace);
          if (outcome.fileRead) {
            filesReadSet.add(outcome.fileRead);
          }
          redactedCount += outcome.redactedCount;
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: outcome.output,
          });
        }
        continue;
      }

      case 'empty': {
        if (phase === 'recovery') {
          // Segundo vacío: el turno termina acotado, sin guardar aviso como respuesta.
          const filesMsg =
            filesReadSet.size > 0
              ? `Revisé ${filesReadSet.size} archivo${filesReadSet.size === 1 ? '' : 's'}, pero el modelo no devolvió texto tras el reintento. Puedes volver a intentar.`
              : 'El modelo no devolvió texto tras el reintento. Puedes volver a intentar.';
          return buildFailure(
            'empty_after_recovery',
            filesMsg,
            'empty_after_recovery',
            'Segundo vacío tras la recuperación única.'
          );
        }
        // Primer vacío recuperable: recuperación única sin añadir el mensaje vacío.
        recoveryCount++;
        phase = 'recovery';
        ensureSynthesisInstruction();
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
          return buildFailure(
            'tools_out_of_phase',
            'El modelo solicitó herramientas durante la recuperación y no aportó texto.',
            'empty_after_recovery',
            'Herramientas fuera de fase sin texto durante la recuperación.'
          );
        }
        recoveryCount++;
        phase = 'recovery';
        ensureSynthesisInstruction();
        continue;
      }

      case 'blocked':
        return buildFailure(
          'blocked',
          rawText || 'El proveedor bloqueó la respuesta por filtro de contenido.',
          'blocked',
          'Respuesta bloqueada por filtro de contenido del proveedor.'
        );

      case 'protocol_error':
        return buildFailure(
          'protocol_error',
          'Respuesta del proveedor sin opciones o sin mensaje.',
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
    const text = (parsed.choices?.[0]?.message?.content ?? '').trim();
    return text ? text.slice(0, MAX_MEMORY_SUMMARY_CHARS) : options.previousSummary;
  } catch {
    return options.previousSummary;
  }
}
