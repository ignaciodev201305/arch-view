import type { ArchitectureGraph } from '../types';
import type { Locale } from '../i18n/types';

export type HarnessRole = 'user' | 'assistant';

export interface CodeSearchHit {
  path: string;
  line: number;
  text: string;
}

export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
  durationMs: number;
  ok: boolean;
  summary: string;
}

/** Fases de una petición dentro de un turno del harness. */
export type HarnessAttemptPhase = 'investigation' | 'synthesis' | 'recovery' | 'fallback';

/**
 * Forma del `content` devuelto por el proveedor, ya normalizada.
 * `reasoning_only` significa que no hubo texto visible y sí contenido de
 * razonamiento (nunca se expone); `unknown` cubre tipos inesperados.
 */
export type HarnessContentShape =
  | 'string_text'
  | 'string_empty'
  | 'array'
  | 'reasoning_only'
  | 'unknown';

/** `finish_reason` normalizado; `unknown` cubre valores ausentes o no reconocidos. */
export type HarnessFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'unknown';

/**
 * Diagnóstico por petición enviado al proveedor. Solo metadatos seguros:
 * nunca prompts, fragmentos de código, argumentos, cuerpos HTTP ni razonamiento.
 * Los campos de tokens son `null` cuando el proveedor no los reportó (ausente ≠ cero).
 */
export interface HarnessAttemptTrace {
  phase: HarnessAttemptPhase;
  requestIndex: number;
  round: number;
  httpStatus: number | null;
  finishReason: HarnessFinishReason;
  hasText: boolean;
  toolCallsRequested: number;
  toolCallsExecuted: number;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Forma normalizada del `content` recibido. Opcional: trazas antiguas no lo tienen. */
  contentShape?: HarnessContentShape;
  /** Si el proveedor devolvió contenido de razonamiento separado. Nunca el contenido. */
  reasoningPresent?: boolean;
  /** Longitud del texto visible extraído (caracteres), nunca el texto en sí. */
  contentLength?: number;
  /** Modelo usado en este intento. Opcional por compatibilidad. */
  model?: string;
  /** Proveedor elegido en este intento; `null` = el configurado en Rust. */
  provider?: 'mistral' | 'openrouter' | null;
}

/** Resultado final clasificado del turno. */
export type HarnessTurnOutcome =
  | 'answered'
  | 'answered_partial'
  | 'recovered'
  | 'empty_response'
  | 'empty_after_recovery'
  | 'rounds_exhausted'
  | 'protocol_error'
  | 'http_error'
  | 'blocked'
  | 'cancelled'
  | 'timeout';

export interface TurnTrace {
  model: string;
  rounds: number;
  durationMs: number;
  toolCalls: ToolCallTrace[];
  filesRead: string[];
  redactedCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usedFallback: boolean;
  /** Diagnóstico por petición. Opcional: las trazas antiguas no lo tienen. */
  attempts?: HarnessAttemptTrace[];
  /** Resultado final clasificado. Opcional por compatibilidad con trazas antiguas. */
  outcome?: HarnessTurnOutcome;
  /** Causa de cierre legible. Opcional por compatibilidad. */
  closeCause?: string;
  /** Cuántas recuperaciones por vacío se ejecutaron. Opcional por compatibilidad. */
  recoveryCount?: number;
}

export interface ChatMessageRecord {
  id: number;
  projectPath: string;
  role: HarnessRole;
  content: string;
  traceJson: string | null;
  createdAt: number;
  // Generación de la conversación; los registros anteriores a la migración
  // pueden no traerla y se tratan como generación 0.
  conversationGeneration?: number;
}

export interface ChatMemoryRecord {
  projectPath: string;
  summary: string;
  summarizedUntilId: number;
  updatedAt: number;
  conversationGeneration?: number;
}

/**
 * Estado completo del chat devuelto por `chat_state_get` en una sola lectura:
 * la generación vigente y mensajes/memoria de esa misma generación.
 */
export interface ChatStateRecord {
  generation: number;
  messages: ChatMessageRecord[];
  memory: ChatMemoryRecord | null;
}

export interface HarnessHistoryItem {
  role: HarnessRole;
  content: string;
}

export interface HarnessContext {
  projectPath: string;
  projectName: string;
  knownPaths: string[];
  graph: ArchitectureGraph | null;
  explanation?: string;
  customInstructions?: string;
  conversationSummary?: string;
  referencesByFile?: Record<string, string[]>;
  /** Idioma de respuesta del asistente. Por defecto `'es'`. */
  locale?: Locale;
}

export interface HarnessToolExecutors {
  searchCode: (query: string, maxResults?: number) => Promise<CodeSearchHit[]>;
  readFile: (path: string) => Promise<string | null>;
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmChatResponse {
  status: number;
  body: string;
}

export type HarnessChatTransport = (
  payload: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<LlmChatResponse>;

export interface RunHarnessOptions {
  question: string;
  model: string;
  provider?: 'mistral' | 'openrouter';
  /** Idioma del prompt de sistema; si falta, se usa `context.locale` o `'es'`. */
  locale?: Locale;
  history: HarnessHistoryItem[];
  context: HarnessContext;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Máximo de rondas de investigación con herramientas. Tope: 6. Defecto: 6. */
  maxRounds?: number;
  maxToolCallsPerRound?: number;
  /** Techo global de herramientas ejecutadas por turno. Defecto: 12. */
  maxTotalToolCalls?: number;
  /** Techo global de envíos al proveedor por turno (incluye fallback). Defecto: 8. */
  maxSends?: number;
  /** Desde este tiempo transcurrido se cierra la investigación y se pasa a síntesis. Defecto: 35000 ms. */
  investigationCutoffMs?: number;
  /** Tiempo mínimo restante exigido para admitir la recuperación única. Defecto: 5000 ms. */
  minRecoveryRemainingMs?: number;
  executors?: HarnessToolExecutors;
  transport?: HarnessChatTransport;
}

/** Causa tipada de un fallo de turno. */
export type HarnessErrorKind =
  | 'budget_exhausted'
  | 'protocol_error'
  | 'http_error'
  | 'blocked'
  | 'empty_after_recovery'
  | 'tools_out_of_phase';

export interface HarnessErrorInfo {
  kind: HarnessErrorKind;
  message: string;
}

export interface HarnessSuccess {
  ok: true;
  answer: string;
  trace: TurnTrace;
}

export interface HarnessFailure {
  ok: false;
  error: HarnessErrorInfo;
  trace: TurnTrace;
}

/**
 * Resultado de un turno: una respuesta utilizable o un fallo tipado con su
 * traza. La cancelación y el timeout se propagan como excepciones (flujo de
 * control), no como resultados.
 */
export type HarnessResult = HarnessSuccess | HarnessFailure;

/**
 * Clasificación de la señal recibida del proveedor en una petición.
 * `provider_empty` = sin texto visible ni razonamiento detectable;
 * `reasoning_only` = sin texto visible pero con razonamiento presente.
 * `empty` se conserva por compatibilidad y ya no lo produce el clasificador.
 */
export type HarnessResponseClassification =
  | 'answer'
  | 'answer_partial'
  | 'tool_calls'
  | 'provider_empty'
  | 'reasoning_only'
  | 'empty'
  | 'tools_out_of_phase'
  | 'blocked'
  | 'protocol_error';

/** Entrada del clasificador de respuestas del proveedor. */
export interface HarnessClassificationInput {
  hasChoice: boolean;
  hasMessage: boolean;
  hasText: boolean;
  toolCallsRequested: number;
  toolsAllowed: boolean;
  finishReason: HarnessFinishReason;
  /** Hubo contenido de razonamiento (sin exponerlo). Defecto: `false`. */
  reasoningPresent?: boolean;
  /** Forma normalizada del `content`. Solo diagnóstico; no decide la clase. */
  contentShape?: HarnessContentShape;
}

/**
 * Registro sanitizado de un fallo tipado de turno, persistible en SQLite.
 * Por diseño no tiene campos para prompts, contenido del proveedor ni secretos:
 * solo metadatos (clase, forma, longitudes vía traza, rutas leídas y conteos).
 */
export interface ChatFailureRecord {
  id?: number;
  projectPath: string;
  kind: HarnessErrorKind;
  outcome: HarnessTurnOutcome | null;
  model: string;
  provider: 'mistral' | 'openrouter' | null;
  contentShape: HarnessContentShape | null;
  reasoningPresent: boolean;
  finishReason: HarnessFinishReason | null;
  attemptsCount: number;
  filesRead: string[];
  totalTokens: number;
  createdAt: number;
}
