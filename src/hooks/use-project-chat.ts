import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ArchitectureGraph } from "../types";
import {
  compactConversationMemory,
  runHarnessTurn,
  type ChatMemoryRecord,
  type ChatMessageRecord,
} from "../harness";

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
}

export interface UseProjectChatResult {
  messages: ChatMessageRecord[];
  memorySummary: string;
  chatProvider: "mistral" | "openrouter";
  chatModel: string;
  setChatModelConfig: (provider: "mistral" | "openrouter", model: string) => void;
  loading: boolean;
  error: string | null;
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
}: UseProjectChatParams): UseProjectChatResult {
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [memory, setMemory] = useState<ChatMemoryRecord | null>(null);
  const [customConfig, setCustomConfig] = useState<{
    provider: "mistral" | "openrouter";
    model: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<ChatMessageRecord[]>([]);
  const memoryRef = useRef<ChatMemoryRecord | null>(null);

  const chatProvider = customConfig?.provider ?? defaultProvider;
  const chatModel = customConfig?.model || defaultModel || "mistral-large-latest";

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    memoryRef.current = memory;
  }, [memory]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setError(null);

    if (!projectPath) {
      setMessages([]);
      setMemory(null);
      return;
    }

    let cancelled = false;
    Promise.all([
      invoke<ChatMessageRecord[]>("chat_list", { projectPath }).catch(() => []),
      invoke<ChatMemoryRecord | null>("chat_memory_get", { projectPath }).catch(() => null),
    ]).then(([list, mem]) => {
      if (!cancelled) {
        setMessages(list);
        setMemory(mem);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [projectPath]);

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
  }, []);

  const clear = useCallback(async () => {
    if (!projectPath) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setError(null);
    await invoke("chat_clear", { projectPath });
    setMessages([]);
    setMemory(null);
  }, [projectPath]);

  const sendMessage = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (!projectPath || !trimmed) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);

      try {
        const persistedBefore = messagesRef.current.filter((m) => m.id > 0);
        const historyBefore = persistedBefore.slice(-WINDOW_MESSAGES).map((m) => ({
          role: m.role,
          content: m.content,
        }));
        const optimisticId = -Date.now();
        const optimisticUser: ChatMessageRecord = {
          id: optimisticId,
          projectPath,
          role: "user",
          content: trimmed,
          traceJson: null,
          createdAt: Date.now(),
        };
        setMessages((prev) => [...prev, optimisticUser]);

        const result = await runHarnessTurn({
          question: trimmed,
          model: chatModel,
          provider: chatProvider,
          history: historyBefore,
          context: {
            projectPath,
            projectName,
            knownPaths,
            graph,
            explanation: explanation ?? undefined,
            customInstructions,
            conversationSummary: memoryRef.current?.summary,
          },
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
          return;
        }

        const userRecord = await invoke<ChatMessageRecord>("chat_append", {
          projectPath,
          role: "user",
          content: trimmed,
          traceJson: null,
          createdAt: optimisticUser.createdAt,
        });
        const assistantRecord = await invoke<ChatMessageRecord>("chat_append", {
          projectPath,
          role: "assistant",
          content: result.answer,
          traceJson: JSON.stringify(result.trace),
          createdAt: Date.now(),
        });

        const updatedList = [...persistedBefore, userRecord, assistantRecord];
        setMessages(updatedList);

        // Compacta en segundo plano cualquier turno que salga de la ventana de 3 turnos.
        if (updatedList.length > WINDOW_MESSAGES) {
          const olderSlice = updatedList.slice(0, updatedList.length - WINDOW_MESSAGES);
          const lastSummarizedId = memoryRef.current?.summarizedUntilId ?? 0;
          const pendingToCompact = olderSlice.filter((m) => m.id > lastSummarizedId);
          if (pendingToCompact.length > 0) {
            const nextUntilId = pendingToCompact[pendingToCompact.length - 1].id;
            void compactConversationMemory({
              previousSummary: memoryRef.current?.summary ?? "",
              messagesToCompact: pendingToCompact.map((m) => ({
                role: m.role,
                content: m.content,
              })),
              model: chatModel,
              provider: chatProvider,
            })
              .then(async (summary) => {
                if (!summary.trim()) return;
                const record: ChatMemoryRecord = {
                  projectPath,
                  summary,
                  summarizedUntilId: nextUntilId,
                  updatedAt: Date.now(),
                };
                await invoke("chat_memory_set", { item: record });
                setMemory(record);
              })
              .catch(() => {
                // La compactación es best-effort y no debe romper el chat.
              });
          }
        }
      } catch (err) {
        setMessages((prev) => prev.filter((m) => m.id > 0));
        if (!isAbortError(err)) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setLoading(false);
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
    ],
  );

  return {
    messages,
    memorySummary: memory?.summary ?? "",
    chatProvider,
    chatModel,
    setChatModelConfig,
    loading,
    error,
    sendMessage,
    cancel,
    clear,
  };
}
