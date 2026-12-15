import type {
  ChatMemoryRecord,
  ChatMessageRecord,
  HarnessHistoryItem,
} from "../harness";

/**
 * Identidad de la conversación activa: proyecto + generación + época local.
 * `generation` es -1 mientras la sesión aún no adoptó la generación persistida
 * (carga en curso o limpieza en curso); en ese estado nada puede publicarse.
 * `epoch` cambia en cada carga y en cada limpieza, así que una tarea antigua
 * deja de ser "actual" aunque luego vuelva a coincidir proyecto y generación.
 */
export interface ChatSession {
  projectPath: string;
  generation: number;
  epoch: number;
}

export function sameChatSession(a: ChatSession, b: ChatSession): boolean {
  return (
    a.projectPath === b.projectPath &&
    a.generation === b.generation &&
    a.epoch === b.epoch
  );
}

export function isMessageInSession(
  message: ChatMessageRecord,
  session: ChatSession,
): boolean {
  return (
    message.projectPath === session.projectPath &&
    (message.conversationGeneration ?? 0) === session.generation
  );
}

export function messagesForSession(
  messages: ChatMessageRecord[],
  session: ChatSession,
): ChatMessageRecord[] {
  return messages.filter((m) => isMessageInSession(m, session));
}

/** Memoria solo si pertenece exactamente a la sesión activa. */
export function memoryForSession(
  memory: ChatMemoryRecord | null,
  session: ChatSession,
): ChatMemoryRecord | null {
  if (!memory) return null;
  if (memory.projectPath !== session.projectPath) return null;
  if ((memory.conversationGeneration ?? 0) !== session.generation) return null;
  return memory;
}

/**
 * Historial persistido (id > 0) de la sesión activa, recortado a la ventana.
 * Nunca lee mensajes de otro proyecto ni de una generación anterior.
 */
export function persistedHistoryForTurn(
  messages: ChatMessageRecord[],
  session: ChatSession,
  windowMessages: number,
): HarnessHistoryItem[] {
  return messages
    .filter((m) => m.id > 0 && isMessageInSession(m, session))
    .slice(-windowMessages)
    .map((m) => ({ role: m.role, content: m.content }));
}
