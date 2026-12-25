import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import {
  Activity,
  Brain,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  Loader2,
  Search,
  SendHorizontal,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import type { ChatMessageRecord, TurnTrace } from "../harness";
import { useI18n } from "../i18n";

const FALLBACK_MISTRAL = [
  "mistral-large-latest",
  "codestral-latest",
  "mistral-small-latest",
];

const FALLBACK_OPENROUTER = [
  "anthropic/claude-sonnet-4",
  "openai/gpt-4.1-mini",
  "google/gemini-2.5-flash",
  "mistralai/mistral-large-2411",
];

interface ProjectChatPanelProps {
  projectName: string;
  messages: ChatMessageRecord[];
  memorySummary: string;
  chatProvider: "mistral" | "openrouter";
  chatModel: string;
  knownPaths: string[];
  loading: boolean;
  error: string | null;
  /** Traza temporal del último fallo tipado; no persistida, solo visible en sesión. */
  failureTrace?: TurnTrace | null;
  failedQuestion?: string | null;
  onChangeModel: (provider: "mistral" | "openrouter", model: string) => void;
  onSend: (question: string) => void;
  onCancel: () => void;
  onClear: () => void;
  onOpenFile: (path: string, line?: number) => void;
}

const toolCallTraceSchema = z.object({
  name: z.string(),
  args: z.record(z.unknown()),
  durationMs: z.number(),
  ok: z.boolean(),
  summary: z.string(),
});

const harnessAttemptTraceSchema = z.object({
  phase: z.enum(["investigation", "synthesis", "recovery", "fallback"]),
  requestIndex: z.number(),
  round: z.number(),
  httpStatus: z.number().nullable(),
  finishReason: z.enum(["stop", "length", "tool_calls", "content_filter", "unknown"]),
  hasText: z.boolean(),
  toolCallsRequested: z.number(),
  toolCallsExecuted: z.number(),
  durationMs: z.number(),
  promptTokens: z.number().nullable(),
  completionTokens: z.number().nullable(),
  contentShape: z
    .enum(["string_text", "string_empty", "array", "reasoning_only", "unknown"])
    .optional(),
  reasoningPresent: z.boolean().optional(),
  contentLength: z.number().optional(),
  model: z.string().optional(),
  provider: z.enum(["mistral", "openrouter"]).nullable().optional(),
});

const turnTraceSchema = z.object({
  model: z.string(),
  rounds: z.number(),
  durationMs: z.number(),
  toolCalls: z.array(toolCallTraceSchema),
  filesRead: z.array(z.string()),
  redactedCount: z.number(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  totalTokens: z.number(),
  usedFallback: z.boolean(),
  attempts: z.array(harnessAttemptTraceSchema).optional(),
  outcome: z
    .enum([
      "answered",
      "answered_partial",
      "recovered",
      "empty_response",
      "empty_after_recovery",
      "rounds_exhausted",
      "protocol_error",
      "http_error",
      "blocked",
      "cancelled",
      "timeout",
    ])
    .optional(),
  closeCause: z.string().optional(),
  recoveryCount: z.number().optional(),
});

/**
 * Valida estrictamente el JSON de una traza persistida. Devuelve null si el
 * payload no cumple la forma TurnTrace, evitando crashes en el render de React.
 */
export function parseTrace(traceJson: string | null): TurnTrace | null {
  if (!traceJson) return null;
  try {
    const parsed: unknown = JSON.parse(traceJson);
    const result = turnTraceSchema.safeParse(parsed);
    return result.success ? (result.data as TurnTrace) : null;
  } catch {
    return null;
  }
}

/**
 * Renderiza texto convirtiendo menciones a rutas reales del proyecto (`archivo.ts` o `archivo.ts:42`)
 * en botones clicables que abren el archivo en el editor.
 */
function LinkedText({
  text,
  knownSet,
  onOpenFile,
}: {
  text: string;
  knownSet: Set<string>;
  onOpenFile: (path: string, line?: number) => void;
}) {
  const { t } = useI18n();
  const parts = useMemo(() => {
    const regex = /`([^`\n]+)`/g;
    const result: Array<
      | { kind: "text"; value: string }
      | { kind: "code"; value: string; filePath?: string; line?: number }
    > = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        result.push({ kind: "text", value: text.slice(lastIndex, match.index) });
      }
      const raw = match[1].trim();
      const lineMatch = raw.match(/^(.+?):(\d+)$/);
      const candidatePath = lineMatch ? lineMatch[1] : raw;
      const lineNum = lineMatch ? Number(lineMatch[2]) : undefined;
      if (knownSet.has(candidatePath)) {
        result.push({
          kind: "code",
          value: raw,
          filePath: candidatePath,
          line: Number.isFinite(lineNum) ? lineNum : undefined,
        });
      } else {
        result.push({ kind: "code", value: raw });
      }
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < text.length) {
      result.push({ kind: "text", value: text.slice(lastIndex) });
    }
    return result;
  }, [text, knownSet]);

  return (
    <span className="whitespace-pre-wrap break-words">
      {parts.map((part, idx) => {
        if (part.kind === "text") {
          return <span key={idx}>{part.value}</span>;
        }
        if (part.filePath) {
          return (
            <button
              key={idx}
              type="button"
              onClick={() => onOpenFile(part.filePath!, part.line)}
              title={
                part.line
                  ? t("chat.openFileAtLine", { path: part.filePath!, line: part.line })
                  : t("chat.openFile", { path: part.filePath! })
              }
              className="mx-0.5 inline-flex items-center gap-1 rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[11px] text-indigo-300 transition-colors hover:border-indigo-400/60 hover:bg-indigo-500/20"
            >
              <FileCode2 className="h-3 w-3 shrink-0" />
              {part.value}
            </button>
          );
        }
        return (
          <code
            key={idx}
            className="rounded bg-zinc-800/80 px-1 py-0.5 font-mono text-[11px] text-zinc-200"
          >
            {part.value}
          </code>
        );
      })}
    </span>
  );
}

function TraceDrawer({
  trace,
  knownSet,
  onOpenFile,
}: {
  trace: TurnTrace;
  knownSet: Set<string>;
  onOpenFile: (path: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const toolsLabel =
    trace.toolCalls.length === 1
      ? t("chat.tools_one")
      : t("chat.tools_other", { count: trace.toolCalls.length });

  return (
    <div className="mt-2 rounded-md border border-zinc-800/80 bg-zinc-900/40">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] text-zinc-400 transition-colors hover:text-zinc-200"
      >
        <span className="flex items-center gap-1.5">
          {open ? (
            <ChevronDown className="h-3 w-3 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3 w-3 text-zinc-500" />
          )}
          <Activity className="h-3 w-3 text-indigo-400" />
          <span>
            {t("chat.traceSummary", {
              tools: toolsLabel,
              seconds: (trace.durationMs / 1000).toFixed(1),
            })}
          </span>
        </span>
        {trace.totalTokens > 0 && (
          <span className="font-mono text-[10px] text-zinc-500">
            {trace.totalTokens} tok
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 border-t border-zinc-800/80 px-2.5 py-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-400">
            <span className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono">
              {trace.model}
            </span>
            <span className="rounded bg-zinc-800/70 px-1.5 py-0.5">
              {trace.rounds === 1
                ? t("chat.rounds_one")
                : t("chat.rounds_other", { count: trace.rounds })}
            </span>
            {trace.usedFallback && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
                {t("chat.directMode")}
              </span>
            )}
            {trace.redactedCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                {trace.redactedCount === 1
                  ? t("chat.secretsRedacted_one")
                  : t("chat.secretsRedacted_other", { count: trace.redactedCount })}
              </span>
            )}
          </div>

          {trace.attempts?.map((attempt) => (
            <div key={attempt.requestIndex} className="flex flex-wrap gap-x-2 font-mono text-[10px] text-zinc-400">
              <span>#{attempt.requestIndex} {attempt.phase}</span>
              <span>HTTP {attempt.httpStatus ?? "—"} · {attempt.finishReason}</span>
              {attempt.contentShape && <span>content: {attempt.contentShape}</span>}
              {attempt.reasoningPresent && (
                <span className="text-amber-300">reasoning</span>
              )}
              <span>{attempt.durationMs} ms</span>
              <span>↑{attempt.promptTokens ?? "—"} ↓{attempt.completionTokens ?? "—"} tok</span>
              {!attempt.hasText && !attempt.toolCallsRequested && (
                <span className="text-amber-300">{t("chat.noText")}</span>
              )}
            </div>
          ))}

          {trace.toolCalls.length > 0 && (
            <div className="space-y-1">
              {trace.toolCalls.map((call, i) => (
                <div
                  key={`${call.name}-${i}`}
                  className="flex items-center justify-between gap-2 rounded bg-zinc-950/70 px-2 py-1 font-mono text-[10px]"
                >
                  <span className={call.ok ? "text-indigo-300" : "text-rose-300"}>
                    {call.name}
                  </span>
                  <span className="truncate text-zinc-400">{call.summary}</span>
                  <span className="shrink-0 text-zinc-600">{call.durationMs}ms</span>
                </div>
              ))}
            </div>
          )}

          {trace.filesRead.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {trace.filesRead.map((file) =>
                knownSet.has(file) ? (
                  <button
                    key={file}
                    type="button"
                    onClick={() => onOpenFile(file)}
                    className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 hover:border-indigo-500/40 hover:text-indigo-300"
                  >
                    {file}
                  </button>
                ) : (
                  <span
                    key={file}
                    className="rounded border border-zinc-800/50 bg-zinc-950/50 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500"
                  >
                    {file}
                  </span>
                ),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Selector compacto de proveedor (Mistral / OpenRouter) y modelo en vivo dentro del chat.
 */
function ChatModelPicker({
  provider,
  model,
  disabled,
  onSelect,
}: {
  provider: "mistral" | "openrouter";
  model: string;
  disabled: boolean;
  onSelect: (provider: "mistral" | "openrouter", model: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draftProvider, setDraftProvider] = useState<"mistral" | "openrouter">(provider);
  const [query, setQuery] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setDraftProvider(provider);
  }, [provider]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    invoke<string[]>("list_provider_models", { provider: draftProvider })
      .then((list) => {
        if (!cancelled) setModels(list);
      })
      .catch(() => {
        if (!cancelled) setModels([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, draftProvider]);

  const filtered = useMemo(() => {
    const base =
      models.length > 0
        ? models
        : draftProvider === "openrouter"
          ? FALLBACK_OPENROUTER
          : FALLBACK_MISTRAL;
    const q = query.trim().toLowerCase();
    if (!q) return base.slice(0, 35);
    return base.filter((m) => m.toLowerCase().includes(q)).slice(0, 35);
  }, [models, draftProvider, query]);

  return (
    <div className="relative min-w-0 flex-1">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={t("chat.changeModelTitle")}
        className="flex max-w-full items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:border-indigo-500/40 hover:text-zinc-100 disabled:opacity-50"
      >
        <Cpu className="h-3 w-3 shrink-0 text-indigo-400" />
        <span className="truncate font-mono">{model}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
      </button>

      {open && (
        <div className="absolute left-0 top-full z-20 mt-1.5 w-64 rounded-lg border border-zinc-800 bg-zinc-950 p-2 shadow-xl">
          <div className="mb-2 grid grid-cols-2 gap-1 rounded-md bg-zinc-900 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setDraftProvider("mistral");
                setQuery("");
              }}
              className={`rounded py-1 font-medium transition-colors ${
                draftProvider === "mistral"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              Mistral AI
            </button>
            <button
              type="button"
              onClick={() => {
                setDraftProvider("openrouter");
                setQuery("");
              }}
              className={`rounded py-1 font-medium transition-colors ${
                draftProvider === "openrouter"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              OpenRouter
            </button>
          </div>

          <div className="relative mb-1.5">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                loading
                  ? t("chat.loadingModels")
                  : t("settings.searchModels", {
                      count: models.length || filtered.length,
                    })
              }
              className="w-full rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-6 pr-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500/60 focus:outline-none"
            />
          </div>

          <div className="max-h-44 space-y-0.5 overflow-y-auto">
            {filtered.map((id) => {
              const active = draftProvider === provider && id === model;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    onSelect(draftProvider, id);
                    setOpen(false);
                    setQuery("");
                  }}
                  className={`block w-full truncate rounded px-2 py-1 text-left font-mono text-[11px] transition-colors ${
                    active
                      ? "bg-indigo-500/20 text-indigo-200"
                      : "text-zinc-300 hover:bg-zinc-800/80 hover:text-zinc-100"
                  }`}
                >
                  {id}
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="px-2 py-2 text-center text-[11px] text-zinc-500">
                {t("chat.noMatches")}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Recorta la lista para mostrar los últimos 3 mensajes del usuario (y sus respuestas asociadas).
 */
function sliceLastThreeUserTurns(messages: ChatMessageRecord[]): {
  visible: ChatMessageRecord[];
  hiddenCount: number;
} {
  let userSeen = 0;
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      userSeen++;
      if (userSeen === 3) {
        startIdx = i;
        break;
      }
    }
  }
  if (userSeen < 3 || startIdx === 0) {
    return { visible: messages, hiddenCount: 0 };
  }
  return {
    visible: messages.slice(startIdx),
    hiddenCount: startIdx,
  };
}

export default function ProjectChatPanel({
  projectName,
  messages,
  memorySummary,
  chatProvider,
  chatModel,
  knownPaths,
  loading,
  error,
  failureTrace,
  failedQuestion,
  onChangeModel,
  onSend,
  onCancel,
  onClear,
  onOpenFile,
}: ProjectChatPanelProps) {
  const { t } = useI18n();
  const [input, setInput] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const knownSet = useMemo(() => new Set(knownPaths), [knownPaths]);

  const { visible, hiddenCount } = useMemo(() => {
    if (showAll) return { visible: messages, hiddenCount: 0 };
    return sliceLastThreeUserTurns(messages);
  }, [messages, showAll]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visible.length, loading]);

  const submit = () => {
    const q = input.trim();
    if (!q || loading) return;
    setInput("");
    onSend(q);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2">
        <ChatModelPicker
          provider={chatProvider}
          model={chatModel}
          disabled={loading}
          onSelect={onChangeModel}
        />
        {messages.length > 0 && (
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setShowAll(false);
              onClear();
            }}
            title={t("chat.clearConversation")}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 disabled:opacity-40"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {memorySummary && (
          <div className="rounded-md border border-indigo-500/20 bg-indigo-500/5">
            <button
              type="button"
              onClick={() => setMemoryOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] text-indigo-300/90 hover:text-indigo-200"
            >
              <span className="flex items-center gap-1.5">
                <Brain className="h-3 w-3 shrink-0" />
                <span>{t("chat.compactMemoryActive")}</span>
              </span>
              {memoryOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>
            {memoryOpen && (
              <p className="border-t border-indigo-500/20 px-2.5 py-2 whitespace-pre-wrap text-[11px] leading-relaxed text-zinc-300">
                {memorySummary}
              </p>
            )}
          </div>
        )}

        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="w-full rounded-md border border-zinc-800/80 bg-zinc-900/40 py-1 text-center text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200"
          >
            {hiddenCount === 1
              ? t("chat.hiddenMessages_one")
              : t("chat.hiddenMessages_other", { count: hiddenCount })}
          </button>
        )}

        {messages.length === 0 && !loading && (
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/30 p-3 text-xs leading-relaxed text-zinc-400">
            <p className="font-medium text-zinc-200">
              {t("chat.askAbout", { project: projectName })}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">{t("chat.agentHint")}</p>
            <div className="mt-2.5 flex flex-col gap-1.5">
              {[
                t("chat.suggestionEntry"),
                t("chat.suggestionFlow"),
                t("chat.suggestionDependencies"),
              ].map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => onSend(suggestion)}
                  className="rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-1.5 text-left text-[11px] text-zinc-300 transition-colors hover:border-indigo-500/40 hover:text-indigo-200"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        )}

        {visible.map((msg) => {
          const isUser = msg.role === "user";
          const trace = !isUser ? parseTrace(msg.traceJson) : null;
          return (
            <div
              key={msg.id}
              className={
                isUser
                  ? "ml-6 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs text-zinc-100"
                  : "rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-xs leading-relaxed text-zinc-200"
              }
            >
              {isUser ? (
                <p className="whitespace-pre-wrap break-words">{msg.content}</p>
              ) : (
                <>
                  {trace?.outcome === "answered_partial" && (
                    <p className="mb-1 text-[11px] text-amber-300">{t("chat.partialAnswer")}</p>
                  )}
                  <LinkedText
                    text={msg.content}
                    knownSet={knownSet}
                    onOpenFile={onOpenFile}
                  />
                  {trace && <TraceDrawer trace={trace} knownSet={knownSet} onOpenFile={onOpenFile} />}
                </>
              )}
            </div>
          );
        })}

        {loading && (
          <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-xs text-zinc-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
            <span>{t("chat.inspecting")}</span>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
            <p role="alert">{error}</p>
            {failedQuestion && (
              <button type="button" disabled={loading || !!input.trim()}
                className="mt-1 underline underline-offset-2 disabled:opacity-50"
                onClick={() => setInput(failedQuestion)}>
                {t("chat.restoreQuestion")}
              </button>
            )}
            {failureTrace && (
              <div className="mt-1.5">
                <TraceDrawer trace={failureTrace} knownSet={knownSet} onOpenFile={onOpenFile} />
              </div>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-zinc-800 p-3">
        <div className="flex items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            rows={2}
            disabled={loading}
            placeholder={t("chat.placeholder")}
            className="min-h-[42px] flex-1 resize-none rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500/60 focus:outline-none disabled:opacity-60"
          />
          {loading ? (
            <button
              type="button"
              onClick={onCancel}
              title={t("chat.stopResponse")}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-rose-500/40 bg-rose-500/15 text-rose-300 transition-colors hover:bg-rose-500/25"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={!input.trim()}
              title={t("chat.sendQuestion")}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500 text-white transition-colors hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <SendHorizontal className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
