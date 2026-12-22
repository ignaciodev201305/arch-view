import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ArchitectureGraph } from "../types";
import {
  compactConversationMemory,
  runHarnessTurn,
  type ChatFailureRecord,
  type ChatMemoryRecord,
  type ChatMessageRecord,
  type ChatStateRecord,
  type TurnTrace,
} from "../harness";
import {
  isMessageInSession,
  memoryForSession,
  messagesForSession,
  persistedHistoryForTurn,
  sameChatSession,
  type ChatSession,
} from "./chat-session";
import { useContextLocale, type Locale } from "../i18n";

const WINDOW_MESSAGES = 6; // Últimos 3 turnos (3 mensajes del usuario + 3 respuestas)

interface UseProjectChatParams {
  projectPath: string | null;
  projectName: string;
  defaultProvider: "mistral" | "openrouter";
  defaultModel: string;
  graph: ArchitectureGraph | null;
  explanation: string | null;
  customInstructions: string;
  knownPaths: string[];
  /** Idioma de respuesta del chat; si falta, se usa el del `I18nProvider` o `'es'`. */
  locale?: Locale;
}

export interface UseProjectChatResult {
  messages: ChatMessageRecord[];
  memorySummary: string;
  chatProvider: "mistral" | "openrouter";
  chatModel: string;
  setChatModelConfig: (provider: "mistral" | "openrouter", model: string) => void;
  loading: boolean;
  error: string | null;
  /** Traza temporal del último fallo tipado para la UI; no entra al historial. Un registro sanitizado del fallo sí se persiste aparte. */
  failureTrace: TurnTrace | null;
  failedQuestion: string | null;
  sendMessage: (question: string) => Promise<void>;
  cancel: () => void;
  clear: () => Promise<void>;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

export function useProjectChat({
  projectPath,
  projectName,
  defaultProvider,
  defaultModel,
  graph,
  explanation,
  customInstructions,
  knownPaths,
  locale: localeParam,
}: UseProjectChatParams): UseProjectChatResult {
  const contextLocale = useContextLocale();
  const locale: Locale = localeParam ?? contextLocale ?? "es";
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [memory, setMemory] = useState<ChatMemoryRecord | null>(null);
  const [customConfig, setCustomConfig] = useState<{
    provider: "mistral" | "openrouter";
    model: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    question: string;
    trace: TurnTrace | null;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const compactionAbortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<ChatMessageRecord[]>([]);
  const memoryRef = useRef<ChatMemoryRecord | null>(null);
  // Sesión activa (proyecto + generación + época). generación -1 = aún sin
  // adoptar: ninguna lectura de refs ni publicación es válida en ese estado.
  const sessionRef = useRef<ChatSession>({ projectPath: "", generation: -1, epoch: 0 });
  const readyRef = useRef<{
    epoch: number;
    promise: Promise<void>;
    resolve: () => void;
  } | null>(null);

  const chatProvider = customConfig?.provider ?? defaultProvider;
  const chatModel = customConfig?.model || defaultModel || "mistral-large-latest";

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    memoryRef.current = memory;
  }, [memory]);

  // Lee generación + historial + memoria en una sola llamada atómica
  // (`chat_state_get` toma el lock de la conexión una sola vez). Los errores
  // se propagan: el llamante decide si la sesión sigue vigente y publica el
  // error en vez de adoptar valores inventados (0 / [] / null).
  const fetchProjectChatState = useCallback(async (path: string) => {
    const state = await invoke<ChatStateRecord>("chat_state_get", {
      projectPath: path,
    });
    return { generation: state.generation, list: state.messages, mem: state.memory };
  }, []);

  // Adopta recargando el estado persistido dentro de la misma época local. La
  // generación adoptada puede diferir de la capturada (p. ej. otro hueco
  // borró la conversación): en ese caso la sesión capturada deja de ser la
  // activa y el llamante no debe publicar nada más con ella.
  const resyncCurrentSession = useCallback(
    async (session: ChatSession): Promise<boolean> => {
      const { generation, list, mem } = await fetchProjectChatState(
        session.projectPath,
      );
      if (!sameChatSession(sessionRef.current, session)) return false;
      const adopted: ChatSession = {
        projectPath: session.projectPath,
        generation,
        epoch: session.epoch,
      };
      sessionRef.current = adopted;
      const visible = messagesForSession(list, adopted);
      const visibleMemory = memoryForSession(mem, adopted);
      messagesRef.current = visible;
      memoryRef.current = visibleMemory;
      setMessages(visible);
      setMemory(visibleMemory);
      return true;
    },
    [fetchProjectChatState],
  );

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    compactionAbortRef.current?.abort();
    compactionAbortRef.current = null;
    setLoading(false);
    setError(null);
    setFailure(null);

    // Nueva época y refs vacíos de inmediato: una lectura concurrente jamás
    // ve el historial o la memoria del proyecto anterior.
    const epoch = sessionRef.current.epoch + 1;
    sessionRef.current = { projectPath: projectPath ?? "", generation: -1, epoch };
    messagesRef.current = [];
    memoryRef.current = null;
    setMessages([]);
    setMemory(null);
    readyRef.current = null;

    if (!projectPath) {
      return;
    }

    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    readyRef.current = { epoch, promise: ready, resolve: resolveReady };
    const loadingSession = sessionRef.current;

    void fetchProjectChatState(projectPath)
      .then(({ generation, list, mem }) => {
        if (!sameChatSession(sessionRef.current, loadingSession)) return;
        const adopted: ChatSession = { projectPath, generation, epoch };
        sessionRef.current = adopted;
        const visible = messagesForSession(list, adopted);
        const visibleMemory = memoryForSession(mem, adopted);
        messagesRef.current = visible;
        memoryRef.current = visibleMemory;
        setMessages(visible);
        setMemory(visibleMemory);
      })
      .catch((err) => {
        // Error visible si la época sigue vigente. La generación queda en
        // -1 (sin adoptar): ningún envío leerá estado inventado.
        if (sameChatSession(sessionRef.current, loadingSession)) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        // Siempre: quien esperan en sendMessage jamás queda colgado, ni en
        // éxito, ni en error, ni si esta carga ya era obsoleta.
        resolveReady();
      });
  }, [projectPath, fetchProjectChatState]);

  const setChatModelConfig = useCallback(
    (provider: "mistral" | "openrouter", model: string) => {
      setCustomConfig({ provider, model });
    },
    [],
  );

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setFailure(null);
  }, []);

  const clear = useCallback(async () => {
    if (!projectPath || sessionRef.current.projectPath !== projectPath) return;

    // Nueva época ya: todo turno o compactación en vuelo queda obsoleto antes
    // de que SQLite confirme el borrado, y la interfaz se vacía al instante.
    const epoch = sessionRef.current.epoch + 1;
    sessionRef.current = { projectPath, generation: -1, epoch };
    abortRef.current?.abort();
    abortRef.current = null;
    compactionAbortRef.current?.abort();
    compactionAbortRef.current = null;
    setLoading(false);
    setError(null);
    setFailure(null);
    messagesRef.current = [];
    memoryRef.current = null;
    setMessages([]);
    setMemory(null);

    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    readyRef.current = { epoch, promise: ready, resolve: resolveReady };

    try {
      const generation = await invoke<number>("chat_clear", { projectPath });
      if (sessionRef.current.epoch !== epoch) {
        resolveReady();
        return;
      }
      // Adoptar la generación que devolvió el borrado transaccional en SQLite.
      sessionRef.current = { projectPath, generation, epoch };
      resolveReady();
    } catch (err) {
      if (sessionRef.current.epoch !== epoch) {
        resolveReady();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      try {
        // Resincronizar con lo que realmente quedó persistido.
        const { generation, list, mem } = await fetchProjectChatState(projectPath);
        if (sessionRef.current.epoch !== epoch) return;
        const adopted: ChatSession = { projectPath, generation, epoch };
        sessionRef.current = adopted;
        const visible = messagesForSession(list, adopted);
        const visibleMemory = memoryForSession(mem, adopted);
        messagesRef.current = visible;
        memoryRef.current = visibleMemory;
        setMessages(visible);
        setMemory(visibleMemory);
      } catch (resyncErr) {
        // La resincronización también falló: la generación queda en -1 y el
        // error más reciente es el visible. `ready` se resuelve igualmente.
        if (sessionRef.current.epoch === epoch) {
          setError(
            resyncErr instanceof Error ? resyncErr.message : String(resyncErr),
          );
        }
      } finally {
        resolveReady();
      }
    }
  }, [projectPath, fetchProjectChatState]);

  const sendMessage = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (!projectPath || !trimmed) return;

      // Esperar a que la sesión activa adopte su generación: hasta entonces
      // las refs están vacías precisamente para no leer otro proyecto.
      const ready = readyRef.current;
      if (ready) await ready.promise;
      // Validar la época después de esperar: si hubo un cambio A→B→A, una
      // carga vieja de A puede despertar tarde con el mismo proyecto y la
      // misma generación, pero su época ya no es la activa.
      if (ready && ready.epoch !== sessionRef.current.epoch) return;
      const session = sessionRef.current;
      if (session.projectPath !== projectPath || session.generation < 0) return;
      const isCurrent = () => sameChatSession(sessionRef.current, session);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);
      setFailure(null);

      let writingHistory = false;
      try {
        // Lecturas vinculadas a esta sesión: proyecto y generación exactos.
        const persistedBefore = messagesRef.current.filter(
          (m) => m.id > 0 && isMessageInSession(m, session),
        );
        const historyBefore = persistedHistoryForTurn(
          messagesRef.current,
          session,
          WINDOW_MESSAGES,
        );
        const memoryBefore = memoryForSession(memoryRef.current, session);
        const optimisticId = -Date.now();
        const optimisticUser: ChatMessageRecord = {
          id: optimisticId,
          projectPath,
          role: "user",
          content: trimmed,
          traceJson: null,
          createdAt: Date.now(),
          conversationGeneration: session.generation,
        };
        setMessages((prev) => [...prev, optimisticUser]);

        const result = await runHarnessTurn({
          question: trimmed,
          model: chatModel,
          provider: chatProvider,
          locale,
          history: historyBefore,
          context: {
            projectPath,
            projectName,
            knownPaths,
            graph,
            explanation: explanation ?? undefined,
            customInstructions,
            conversationSummary: memoryBefore?.summary,
            locale,
          },
          signal: controller.signal,
        });

        if (controller.signal.aborted || !isCurrent()) {
          if (isCurrent()) {
            setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
          }
          return;
        }

        // Fallo tipado del turno: se gestiona ANTES de la primera escritura.
        // La pregunta no se persiste, el fallo no entra al historial ni a la
        // compactación; solo se muestra el motivo y la traza temporal. Sí se
        // persiste un registro sanitizado del fallo (sin pregunta ni
        // contenido del proveedor) para poder diagnosticarlo después.
        if (!result.ok) {
          const lastAttempt = result.trace.attempts?.[result.trace.attempts.length - 1];
          const failureRecord: ChatFailureRecord = {
            projectPath,
            kind: result.error.kind,
            outcome: result.trace.outcome ?? null,
            model: result.trace.model,
            provider: chatProvider,
            contentShape: lastAttempt?.contentShape ?? null,
            reasoningPresent: lastAttempt?.reasoningPresent ?? false,
            finishReason: lastAttempt?.finishReason ?? null,
            attemptsCount: result.trace.attempts?.length ?? 0,
            filesRead: result.trace.filesRead,
            totalTokens: result.trace.totalTokens,
            createdAt: Date.now(),
          };
          let errorMessage = result.error.message;
          try {
            await invoke("chat_failure_append", { item: failureRecord });
          } catch {
            // El error del turno sigue visible; se avisa también que el
            // registro de diagnóstico no se pudo guardar.
            errorMessage += locale === "en"
              ? " (The failure record could not be saved.)"
              : " (Tampoco se pudo guardar el registro del fallo.)";
          }
          if (isCurrent()) {
            setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
            setError(errorMessage);
            setFailure({ question: trimmed, trace: result.trace });
          }
          return;
        }

        // Escrituras vinculadas a la generación capturada: si SQLite ya no
        // está en esa generación (borrado posterior), descarta sin publicar.
        writingHistory = true;
        const userRecord = await invoke<ChatMessageRecord | null>("chat_append", {
          projectPath,
          role: "user",
          content: trimmed,
          traceJson: null,
          createdAt: optimisticUser.createdAt,
          conversationGeneration: session.generation,
        });
        if (!userRecord) {
          if (isCurrent()) {
            // SQLite descartó la escritura pero la sesión local aún se cree
            // vigente: retirar el optimista, mostrar el error y resincronizar
            // en vez de dejar la UI mintiendo sobre lo persistido.
            setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
            setError(
              "El mensaje no se pudo guardar porque la conversación cambió. Se resincronizó el historial.",
            );
            try {
              await resyncCurrentSession(session);
            } catch {
              // El error ya es visible; la próxima carga lo reemplazará.
            }
            if (sessionRef.current.epoch === session.epoch) setLoading(false);
          }
          return;
        }
        if (!isCurrent()) return;
        const assistantRecord = await invoke<ChatMessageRecord | null>("chat_append", {
          projectPath,
          role: "assistant",
          content: result.answer,
          traceJson: JSON.stringify(result.trace),
          createdAt: Date.now(),
          conversationGeneration: session.generation,
        });
        if (!assistantRecord) {
          if (isCurrent()) {
            // La respuesta no se persistió aunque el turno siga vigente en
            // local: no dejar el optimista huérfano ni callar el descarte.
            setError(
              "La respuesta no se pudo guardar porque la conversación cambió. Se resincronizó el historial.",
            );
            try {
              await resyncCurrentSession(session);
            } catch {
              // El error ya es visible; la próxima carga lo reemplazará.
            }
            if (sessionRef.current.epoch === session.epoch) setLoading(false);
          }
          return;
        }
        if (!isCurrent()) return;

        const updatedList = [...persistedBefore, userRecord, assistantRecord];
        setMessages(updatedList);

        // Compacta en segundo plano cualquier turno que salga de la ventana de 3 turnos.
        if (updatedList.length > WINDOW_MESSAGES && isCurrent()) {
          const olderSlice = updatedList.slice(0, updatedList.length - WINDOW_MESSAGES);
          const memoryNow = memoryForSession(memoryRef.current, session);
          const lastSummarizedId = memoryNow?.summarizedUntilId ?? 0;
          const pendingToCompact = olderSlice.filter((m) => m.id > lastSummarizedId);
          if (pendingToCompact.length > 0) {
            const nextUntilId = pendingToCompact[pendingToCompact.length - 1].id;
            const compactionController = new AbortController();
            compactionAbortRef.current = compactionController;
            void compactConversationMemory({
              previousSummary: memoryNow?.summary ?? "",
              messagesToCompact: pendingToCompact.map((m) => ({
                role: m.role,
                content: m.content,
              })),
              model: chatModel,
              provider: chatProvider,
              locale,
              signal: compactionController.signal,
            })
              .then(async (summary) => {
                // Ni escribir ni publicar si la sesión ya no es la activa.
                if (!summary.trim() || !isCurrent()) return;
                const record: ChatMemoryRecord = {
                  projectPath,
                  summary,
                  summarizedUntilId: nextUntilId,
                  updatedAt: Date.now(),
                  conversationGeneration: session.generation,
                };
                const stored = await invoke<boolean>("chat_memory_set", { item: record });
                if (stored && isCurrent()) {
                  setMemory(record);
                }
              })
              .catch(() => {
                // La compactación es best-effort y no debe romper el chat.
              });
          }
        }
      } catch (err) {
        if (isCurrent()) {
          setMessages((prev) => prev.filter((m) => m.id > 0));
          if (!controller.signal.aborted && !isAbortError(err)) {
            if (!writingHistory) setFailure({ question: trimmed, trace: null });
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          if (isCurrent()) setLoading(false);
        }
      }
    },
    [
      projectPath,
      projectName,
      chatModel,
      chatProvider,
      graph,
      explanation,
      customInstructions,
      knownPaths,
      locale,
      resyncCurrentSession,
    ],
  );

  // Publicación hacia la UI filtrada por la sesión completa (proyecto +
  // generación + época en curso), nunca solo por el proyecto: un mensaje de
  // una generación anterior del mismo proyecto no se renderiza aunque su
  // estado aún no se haya purgado. Con generación -1 (cargando o en error)
  // el filtro deja la lista vacía, que es el estado honesto.
  const currentSession = sessionRef.current;
  const visibleMessages =
    projectPath && currentSession.projectPath === projectPath
      ? messagesForSession(messages, currentSession)
      : [];
  const visibleMemory =
    projectPath && currentSession.projectPath === projectPath
      ? memoryForSession(memory, currentSession)
      : null;

  return {
    messages: visibleMessages,
    memorySummary: visibleMemory?.summary ?? "",
    chatProvider,
    chatModel,
    setChatModelConfig,
    loading,
    error,
    failureTrace: failure?.trace ?? null,
    failedQuestion: failure?.question ?? null,
    sendMessage,
    cancel,
    clear,
  };
}
