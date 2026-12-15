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
  maxRounds?: number;
  maxToolCallsPerRound?: number;
  executors?: HarnessToolExecutors;
  transport?: HarnessChatTransport;
}

export interface HarnessResult {
  answer: string;
  trace: TurnTrace;
}
