import { useEffect, useState, type ReactNode } from "react";
import { BookOpen, Boxes, ChevronDown, ChevronRight, FolderOpen, GitCommitHorizontal, GitFork, Layers, MessageSquare, RefreshCw, Search, SlidersHorizontal, Sparkles, X } from "lucide-react";
import type { ArchitectureGraph, DiagramNode, SequenceFlowRecord } from "../types";
import type { ChatMessageRecord, TurnTrace } from "../harness";
import ProjectChatPanel from "./ProjectChatPanel";
import CopyAgentContextButton from "./CopyAgentContextButton";
import { formatProjectContextForAgent } from "../core/agent-context";
import { directoryOfPath } from "../core/path-scope";
import { useI18n } from "../i18n";

interface ProjectSummaryPanelProps {
  projectName: string;
  graph: ArchitectureGraph;
  explanation: string | null;
  model: string | null;
  customInstructions: string;
  cachedWikiGroupIds: string[];
  sequenceFlows: SequenceFlowRecord[];
  knownPaths: string[];
  chatMessages: ChatMessageRecord[];
  chatMemorySummary: string;
  chatProvider: "mistral" | "openrouter";
  chatModel: string;
  chatLoading: boolean;
  chatError: string | null;
  chatFailureTrace?: TurnTrace | null;
  failedQuestion?: string | null;
  busy: boolean;
  onChangeChatModel: (provider: "mistral" | "openrouter", model: string) => void;
  onSendChat: (question: string) => void;
  onCancelChat: () => void;
  onClearChat: () => void;
  onOpenFile: (path: string, line?: number) => void;
  onSaveAndRegenerate: (instructions: string) => void;
  onOpenSubsystem: (groupId: string) => void;
  onTraceFlow: (query: string) => void;
  onOpenSequenceFlow: (flowKey: string) => void;
  onSelectNode: (id: string) => void;
  /** Detalle LLM por carpeta (drill-down); también abre las wikis `path:*` cacheadas. */
  onOpenPathDetail?: (prefix: string) => void;
  onClose: () => void;
}

/** Fila de componente: selección del nodo + acción de detalle por carpeta. */
function NodeRow({
  node,
  onSelectNode,
  onOpenPathDetail,
}: {
  node: DiagramNode;
  onSelectNode: (id: string) => void;
  onOpenPathDetail?: (prefix: string) => void;
}) {
  const { t } = useI18n();
  const dir = node.path ? directoryOfPath(node.path) : null;
  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => onSelectNode(node.id)}
        className="flex min-w-0 flex-1 flex-col rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-1.5 text-left transition-colors hover:border-indigo-500/40 hover:bg-zinc-900"
      >
        <span className="truncate text-xs font-medium text-zinc-200">
          {node.label}
        </span>
        {node.path && (
          <span className="truncate font-mono text-[10px] text-zinc-500">
            {node.path}
          </span>
        )}
      </button>
      {dir && onOpenPathDetail && (
        <button
          type="button"
          onClick={() => onOpenPathDetail(dir)}
          title={t("wiki.folderDetail", { path: dir })}
          aria-label={t("wiki.folderDetail", { path: dir })}
          className="shrink-0 rounded-md border border-zinc-800/80 bg-zinc-900/40 p-1.5 text-zinc-500 transition-colors hover:border-indigo-500/40 hover:text-indigo-300"
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
      )}
    </li>
  );
}

/**
 * Sección desplegable del panel derecho: mismo patrón visual que el bloque
 * de instrucciones personalizadas (encabezado en mayúscula, chevron y
 * contenido con borde superior). `belowHeader` se muestra siempre, aun
 * plegada (p. ej. el buscador de subsistemas).
 */
function CollapsibleSection({
  title,
  open,
  onToggle,
  headerRight,
  belowHeader,
  children,
}: {
  title: ReactNode;
  open: boolean;
  onToggle: () => void;
  headerRight?: ReactNode;
  belowHeader?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/40">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition-colors hover:text-zinc-200"
      >
        <span className="flex min-w-0 items-center gap-1.5">{title}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {headerRight}
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </span>
      </button>
      {belowHeader}
      {open && (
        <div className="border-t border-zinc-800/60 px-2.5 pb-2.5 pt-2">{children}</div>
      )}
    </div>
  );
}

export default function ProjectSummaryPanel({
  projectName,
  graph,
  explanation,
  model,
  customInstructions,
  cachedWikiGroupIds,
  sequenceFlows,
  knownPaths,
  chatMessages,
  chatMemorySummary,
  chatProvider,
  chatModel,
  chatLoading,
  chatError,
  chatFailureTrace,
  failedQuestion,
  busy,
  onChangeChatModel,
  onSendChat,
  onCancelChat,
  onClearChat,
  onOpenFile,
  onSaveAndRegenerate,
  onOpenSubsystem,
  onTraceFlow,
  onOpenSequenceFlow,
  onSelectNode,
  onOpenPathDetail,
  onClose,
}: ProjectSummaryPanelProps) {
  const { t, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<"summary" | "ask">("summary");
  const [draftInstructions, setDraftInstructions] = useState(customInstructions);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [flowQuery, setFlowQuery] = useState("");
  const [filterQuery, setFilterQuery] = useState("");
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [countsOpen, setCountsOpen] = useState(true);
  const [traceOpen, setTraceOpen] = useState(true);
  const [subsystemsOpen, setSubsystemsOpen] = useState(true);
  // Semántica "expandido por defecto": solo se guardan los grupos plegados.
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    setDraftInstructions(customInstructions);
  }, [customInstructions, projectName]);

  useEffect(() => {
    setSummaryOpen(true);
    setCountsOpen(true);
    setTraceOpen(true);
    setSubsystemsOpen(true);
    setCollapsedGroups(new Set());
  }, [projectName]);

  const isFiltering = filterQuery.trim().length > 0;
  const ungroupedCollapsed = !isFiltering && collapsedGroups.has("__ungrouped");
  const toggleGroup = (groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const q = filterQuery.trim().toLowerCase();
  const filteredNodes = q
    ? graph.nodes.filter(
        (n) =>
          n.label.toLowerCase().includes(q) ||
          (n.path ?? "").toLowerCase().includes(q) ||
          n.summary.toLowerCase().includes(q),
      )
    : graph.nodes;

  const nodesByGroup = new Map<string, DiagramNode[]>();
  const ungrouped: DiagramNode[] = [];

  for (const node of filteredNodes) {
    if (node.groupId) {
      const list = nodesByGroup.get(node.groupId) ?? [];
      list.push(node);
      nodesByGroup.set(node.groupId, list);
    } else {
      ungrouped.push(node);
    }
  }

  return (
    <aside className="flex h-full w-80 shrink-0 animate-slide-in flex-col border-l border-zinc-800 bg-zinc-950">
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              {projectName}
            </h2>
          </div>
          {model && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
              {model}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1">
          <CopyAgentContextButton
            getText={() =>
              formatProjectContextForAgent({ projectName, graph, explanation, locale })
            }
            title={t("summary.copyProjectContext")}
          />
          <button
            type="button"
            onClick={onClose}
            title={t("summary.hidePanel")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 border-b border-zinc-800 px-3 py-1.5 text-xs">
        <button
          type="button"
          onClick={() => setActiveTab("summary")}
          className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition-colors ${
            activeTab === "summary"
              ? "bg-zinc-800/80 text-zinc-100"
              : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          {t("summary.tabSummary")}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("ask")}
          className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition-colors ${
            activeTab === "ask"
              ? "bg-zinc-800/80 text-zinc-100"
              : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          {t("summary.tabAsk")}
        </button>
      </div>

      {activeTab === "ask" ? (
        <ProjectChatPanel
          projectName={projectName}
          messages={chatMessages}
          memorySummary={chatMemorySummary}
          chatProvider={chatProvider}
          chatModel={chatModel}
          knownPaths={knownPaths}
          loading={chatLoading}
          error={chatError}
          failureTrace={chatFailureTrace}
          failedQuestion={failedQuestion}
          onChangeModel={onChangeChatModel}
          onSend={onSendChat}
          onCancel={onCancelChat}
          onClear={onClearChat}
          onOpenFile={onOpenFile}
        />
      ) : (
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {explanation && (
          <CollapsibleSection
            title={t("summary.architectureSummary")}
            open={summaryOpen}
            onToggle={() => setSummaryOpen((v) => !v)}
          >
            <p className="text-xs leading-relaxed text-zinc-300">
              {explanation}
            </p>
          </CollapsibleSection>
        )}

        <CollapsibleSection
          title={
            <>
              <Layers className="h-3 w-3 text-zinc-500" />
              {t("summary.groups")} · {t("summary.nodes")} · {t("summary.flows")}
            </>
          }
          open={countsOpen}
          onToggle={() => setCountsOpen((v) => !v)}
          headerRight={
            !countsOpen ? (
              <span className="font-mono text-[10px] text-zinc-500">
                {graph.groups.length} · {graph.nodes.length} · {graph.edges.length}
              </span>
            ) : undefined
          }
        >
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2 text-center">
              <div className="flex items-center justify-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                <Layers className="h-3 w-3" /> {t("summary.groups")}
              </div>
              <p className="mt-0.5 text-sm font-semibold text-zinc-100">
                {graph.groups.length}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2 text-center">
              <div className="flex items-center justify-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                <Boxes className="h-3 w-3" /> {t("summary.nodes")}
              </div>
              <p className="mt-0.5 text-sm font-semibold text-zinc-100">
                {graph.nodes.length}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2 text-center">
              <div className="flex items-center justify-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                <GitFork className="h-3 w-3" /> {t("summary.flows")}
              </div>
              <p className="mt-0.5 text-sm font-semibold text-zinc-100">
                {graph.edges.length}
              </p>
            </div>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          title={
            <>
              <GitCommitHorizontal className="h-3.5 w-3.5 text-emerald-400" />
              {t("summary.traceFlowHeading")}
            </>
          }
          open={traceOpen}
          onToggle={() => setTraceOpen((v) => !v)}
          headerRight={
            !traceOpen && sequenceFlows.length > 0 ? (
              <span className="font-mono text-[10px] text-zinc-500">
                {sequenceFlows.length}
              </span>
            ) : undefined
          }
        >
          <div className="flex gap-1.5">
            <input
              value={flowQuery}
              onChange={(e) => setFlowQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && flowQuery.trim() && !busy) {
                  onTraceFlow(flowQuery.trim());
                  setFlowQuery("");
                }
              }}
              placeholder={t("summary.traceFlowPlaceholder")}
              className="w-full rounded-md border border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-emerald-500/50"
            />
            <button
              type="button"
              disabled={busy || !flowQuery.trim()}
              onClick={() => {
                if (!flowQuery.trim()) return;
                onTraceFlow(flowQuery.trim());
                setFlowQuery("");
              }}
              className="shrink-0 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("summary.trace")}
            </button>
          </div>
          {sequenceFlows.length > 0 && (
            <ul className="mt-2 space-y-1">
              {sequenceFlows.map((flow) => (
                <li key={flow.flowKey}>
                  <button
                    type="button"
                    onClick={() => onOpenSequenceFlow(flow.flowKey)}
                    className="flex w-full items-center gap-1.5 rounded border border-zinc-800/70 bg-zinc-950/60 px-2 py-1 text-left text-[11px] text-zinc-300 transition-colors hover:border-emerald-500/40 hover:text-emerald-300"
                  >
                    <GitCommitHorizontal className="h-3 w-3 shrink-0 text-emerald-400" />
                    <span className="truncate">{flow.query}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </CollapsibleSection>

        <CollapsibleSection
          title={
            <>
              <SlidersHorizontal className="h-3 w-3 text-indigo-400" />
              {t("summary.customInstructionsHeading")}
              {customInstructions.trim().length > 0 && (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-indigo-400"
                  title={t("summary.instructionsActive")}
                />
              )}
            </>
          }
          open={instructionsOpen}
          onToggle={() => setInstructionsOpen((v) => !v)}
        >
              <textarea
                value={draftInstructions}
                onChange={(e) => setDraftInstructions(e.target.value)}
                rows={2}
                maxLength={1000}
                placeholder={t("summary.instructionsPlaceholder")}
                className="w-full resize-none rounded-md border border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-indigo-500/50"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveAndRegenerate(draftInstructions)}
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-indigo-500/90 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                {busy ? t("summary.generating") : t("summary.applyAndRegenerate")}
              </button>
        </CollapsibleSection>
        <CollapsibleSection
          title={t("summary.subsystemsAndComponents")}
          open={subsystemsOpen}
          onToggle={() => setSubsystemsOpen((v) => !v)}
          belowHeader={
            <div className="px-2.5 pb-2">
              <div className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 focus-within:border-zinc-700">
                <Search className="h-3 w-3 shrink-0 text-zinc-500" />
                <input
                  value={filterQuery}
                  onChange={(e) => {
                    setFilterQuery(e.target.value);
                    if (e.target.value.trim()) setSubsystemsOpen(true);
                  }}
                  placeholder={t("summary.filterPlaceholder")}
                  className="w-full bg-transparent text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                />
              </div>
            </div>
          }
        >
          <div className="space-y-3">

          {graph.groups.map((group) => {
            const nodes = nodesByGroup.get(group.id) ?? [];
            if (nodes.length === 0) return null;
            const hasWiki = cachedWikiGroupIds.includes(group.id);
            const collapsed = !isFiltering && collapsedGroups.has(group.id);
            return (
              <div key={group.id} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.id)}
                    aria-expanded={!collapsed}
                    className="flex min-w-0 items-center gap-1 text-left text-[11px] font-medium text-zinc-400 transition-colors hover:text-zinc-200"
                  >
                    {collapsed ? (
                      <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
                    ) : (
                      <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                    )}
                    <span className="truncate">{group.label}</span>
                    <span className="shrink-0 text-[10px] text-zinc-600">({nodes.length})</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenSubsystem(group.id)}
                    title={hasWiki ? t("summary.openCachedWiki") : t("summary.deepenSubsystem")}
                    className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors disabled:opacity-40 ${
                      hasWiki
                        ? "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                        : "bg-zinc-800/80 text-zinc-400 hover:bg-indigo-500/20 hover:text-indigo-300"
                    }`}
                  >
                    <BookOpen className="h-2.5 w-2.5" />
                    {hasWiki ? "Wiki" : t("summary.deepenAction")}
                  </button>
                </div>
                {!collapsed && (
                  <ul className="space-y-1">
                    {nodes.map((node) => (
                      <NodeRow
                        key={node.id}
                        node={node}
                        onSelectNode={onSelectNode}
                        onOpenPathDetail={onOpenPathDetail}
                      />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}

          {ungrouped.length > 0 && (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => toggleGroup("__ungrouped")}
                aria-expanded={!ungroupedCollapsed}
                className="flex items-center gap-1 text-left text-[11px] font-medium text-zinc-400 transition-colors hover:text-zinc-200"
              >
                {ungroupedCollapsed ? (
                  <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                )}
                {t("summary.externalsGenerals")}
                <span className="shrink-0 text-[10px] text-zinc-600">
                  ({ungrouped.length})
                </span>
              </button>
              {!ungroupedCollapsed && (
                <ul className="space-y-1">
                  {ungrouped.map((node) => (
                    <NodeRow
                      key={node.id}
                      node={node}
                      onSelectNode={onSelectNode}
                      onOpenPathDetail={onOpenPathDetail}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}
          </div>
        </CollapsibleSection>
      </div>
      )}
    </aside>
  );
}
