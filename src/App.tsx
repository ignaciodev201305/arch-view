import { useEffect, useState } from "react";
import { ArrowLeft, FolderOpen, KeyRound } from "lucide-react";
import Sidebar from "./components/Sidebar";
import DiagramCanvas from "./components/DiagramCanvas";
import CodeDrawer from "./components/CodeDrawer";
import ProjectSummaryPanel from "./components/ProjectSummaryPanel";
import SubsystemWikiPanel from "./components/SubsystemWikiPanel";
import SequenceFlowPanel from "./components/SequenceFlowPanel";
import AuditModal from "./components/AuditModal";
import SettingsModal from "./components/SettingsModal";
import QuickSearchModal from "./components/QuickSearchModal";
import { useDiagram } from "./hooks/use-diagram";
import { useProjectChat } from "./hooks/use-project-chat";
import { useI18n } from "./i18n";

export default function App() {
  const { t } = useI18n();
  const d = useDiagram();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [leftPanelOpen, setLeftPanelOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number } | null>(null);

  const activeGraph = d.activeSequence ? null : (d.activeSubsystem?.graph ?? d.graph);
  // El canvas recibe el grafo derivado (vista de vecindad) cuando el foco está
  // activo; los paneles y el chat siguen usando el grafo base completo.
  const canvasGraph = d.activeSequence ? null : (d.activeSubsystem?.graph ?? d.displayGraph);
  const canvasMermaid =
    d.activeSequence?.mermaidCode ?? d.activeSubsystem?.mermaidCode ?? d.displayMermaidCode;
  const selectedNode =
    activeGraph?.nodes.find((n) => n.id === d.selectedNodeId) ?? null;

  const knownPaths = d.scan ? d.scan.files.map((f) => f.path) : [];
  const chat = useProjectChat({
    projectPath: d.selectedProject?.path ?? null,
    projectName: d.selectedProject?.name ?? t("app.project"),
    defaultProvider: d.config?.provider === "openrouter" ? "openrouter" : "mistral",
    defaultModel: d.config?.model || "mistral-large-latest",
    graph: activeGraph,
    explanation: d.explanation,
    customInstructions: d.customInstructions,
    knownPaths,
  });

  const handleSelectNode = (id: string | null, shouldFocus = false) => {
    d.selectNode(id);
    if (id !== null) {
      setRightPanelOpen(true);
      if (shouldFocus) {
        setFocusRequest((prev) => ({ nodeId: id, seq: (prev?.seq ?? 0) + 1 }));
      }
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        if (!d.graph) return;
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [d.graph]);

  const handleRootDirChange = (dir: string) => {
    if (!d.config) return;
    void d.saveConfig({ ...d.config, rootDir: dir });
  };

  const missingRootDir = d.configLoaded && !d.config?.rootDir;
  const missingApiKey = d.configLoaded && !!d.config?.rootDir && !d.config?.hasApiKey;

  const showLeftPanel = leftPanelOpen || d.selectedProject === null;

  return (
    <div className="flex h-full w-full overflow-hidden bg-zinc-950 text-zinc-100">
      {showLeftPanel && (
        <Sidebar
          appName={t("app.title")}
          rootDir={d.config?.rootDir ?? ""}
          projects={d.projects}
          loading={d.projectsLoading}
          selectedPath={d.selectedProject?.path ?? null}
          onSelect={(p) => void d.selectProject(p)}
          onRootDirChange={handleRootDirChange}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      <main className="relative flex min-w-0 flex-1 flex-col">
        {missingRootDir ? (
          <div className="flex flex-1 items-center justify-center">
            <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 px-8 py-10 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
                <FolderOpen className="h-5 w-5" />
              </div>
              <h1 className="text-sm font-semibold text-zinc-100">
                {t("app.chooseRootTitle")}
              </h1>
              <p className="text-xs leading-relaxed text-zinc-500">
                {t("app.chooseRootDescription")}
              </p>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="mt-1 rounded-md bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400"
              >
                {t("app.configureRootDir")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {missingApiKey && (
              <div className="flex items-center justify-center gap-2 border-b border-amber-900/40 bg-amber-950/30 px-4 py-2">
                <KeyRound className="h-3.5 w-3.5 text-amber-400" />
                <p className="text-xs text-amber-300">
                  {t("app.missingApiKey", {
                    provider:
                      d.config?.provider === "openrouter" ? "OpenRouter" : "Mistral",
                  })}
                </p>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="rounded border border-amber-700/50 px-2 py-0.5 text-[11px] font-medium text-amber-300 transition-colors hover:bg-amber-900/40"
                >
                  {t("app.configure")}
                </button>
              </div>
            )}
            {(d.activeSubsystem || d.activeSequence) && (
              <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-900/70 px-4 py-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    if (d.activeSequence) d.exitSequence();
                    if (d.activeSubsystem) d.exitSubsystem();
                  }}
                  className="inline-flex items-center gap-1 font-medium text-indigo-400 transition-colors hover:text-indigo-300"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {t("app.fullMap")}
                </button>
                <span className="text-zinc-600">/</span>
                <span className="truncate font-medium text-zinc-200">
                  {d.activeSequence
                    ? t("app.sequenceTitle", {
                        title: d.activeSequence.sequence.title,
                      })
                    : d.activeSubsystem?.groupLabel}
                </span>
              </div>
            )}
            <DiagramCanvas
              mermaidCode={canvasMermaid}
              graph={canvasGraph}
              status={d.status}
              stageDetail={d.stageDetail}
              stale={
                d.activeSequence
                  ? d.activeSequence.stale
                  : d.activeSubsystem
                    ? d.activeSubsystem.stale
                    : d.stale
              }
              error={d.error}
              selectedNodeId={d.selectedNodeId}
              focusRequest={focusRequest}
              hasProject={d.selectedProject !== null}
              leftPanelOpen={showLeftPanel}
              onToggleLeftPanel={() => setLeftPanelOpen((v) => !v)}
              rightPanelOpen={rightPanelOpen}
              onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
              onOpenSearch={() => setSearchOpen(true)}
              onNodeSelect={(id) => handleSelectNode(id, false)}
              onAudit={() => void d.openAudit()}
              onRegenerate={() =>
                d.activeSequence
                  ? void d.traceFlow(d.activeSequence.record.query, true)
                  : d.activeSubsystem
                    ? void d.openSubsystem(d.activeSubsystem.groupId, true)
                    : void d.regenerate()
              }
              onCancel={d.cancel}
              neighborhoodFocus={d.neighborhoodFocus}
              canFocusNeighborhood={
                d.selectedNodeId !== null && !d.activeSubsystem && !d.activeSequence
              }
              onToggleNeighborhoodFocus={d.toggleNeighborhoodFocus}
              coverage={d.activeSequence || d.activeSubsystem ? null : d.coverage}
            />
          </>
        )}
      </main>

      {(activeGraph || d.activeSequence) && rightPanelOpen && (
        d.activeSequence ? (
          <SequenceFlowPanel
            sequence={d.activeSequence.sequence}
            query={d.activeSequence.record.query}
            model={d.activeSequence.record.model}
            stale={d.activeSequence.stale}
            busy={d.status !== "idle" && d.status !== "ready" && d.status !== "error"}
            onBackToOverview={d.exitSequence}
            onRegenerate={() => void d.traceFlow(d.activeSequence!.record.query, true)}
            onDelete={() => void d.deleteSequenceFlow(d.activeSequence!.record.flowKey)}
            onOpenFile={(path) => void d.openInEditor(path)}
            onClose={() => setRightPanelOpen(false)}
          />
        ) : selectedNode && activeGraph ? (
          <CodeDrawer
            key={d.selectedProject?.path ?? "drawer"}
            node={selectedNode}
            graph={activeGraph}
            onBackToSummary={() => d.selectNode(null)}
            onClose={() => {
              d.selectNode(null);
              setRightPanelOpen(false);
            }}
            readFiles={d.readFiles}
            openInEditor={d.openInEditor}
          />
        ) : d.activePathWiki ? (
          <SubsystemWikiPanel
            groupLabel={d.activePathWiki.groupLabel}
            markdown={d.activePathWiki.wiki.markdown}
            graph={d.activePathWiki.graph}
            model={d.activePathWiki.wiki.model}
            stale={d.activePathWiki.stale}
            busy={d.status !== "idle" && d.status !== "ready" && d.status !== "error"}
            backLabel={d.activeSubsystem ? t("wiki.backToSubsystem") : undefined}
            onBackToOverview={d.exitPathWiki}
            onRegenerate={() => void d.openPathWiki(d.activePathWiki!.groupLabel, true)}
            onSelectNode={(id) => handleSelectNode(id, true)}
            onOpenPathDetail={(prefix) => void d.openPathWiki(prefix)}
            onClose={() => setRightPanelOpen(false)}
          />
        ) : d.activeSubsystem ? (
          <SubsystemWikiPanel
            groupLabel={d.activeSubsystem.groupLabel}
            markdown={d.activeSubsystem.wiki.markdown}
            graph={d.activeSubsystem.graph}
            model={d.activeSubsystem.wiki.model}
            stale={d.activeSubsystem.stale}
            busy={d.status !== "idle" && d.status !== "ready" && d.status !== "error"}
            onBackToOverview={d.exitSubsystem}
            onRegenerate={() => void d.openSubsystem(d.activeSubsystem!.groupId, true)}
            onSelectNode={(id) => handleSelectNode(id, true)}
            onOpenPathDetail={(prefix) => void d.openPathWiki(prefix)}
            onClose={() => setRightPanelOpen(false)}
          />
        ) : activeGraph ? (
          <ProjectSummaryPanel
            projectName={d.selectedProject?.name ?? t("app.project")}
            graph={activeGraph}
            explanation={d.explanation}
            model={d.cached?.model ?? null}
            customInstructions={d.customInstructions}
            cachedWikiGroupIds={d.cachedWikiGroupIds}
            sequenceFlows={d.sequenceFlows}
            knownPaths={knownPaths}
            chatMessages={chat.messages}
            chatMemorySummary={chat.memorySummary}
            chatProvider={chat.chatProvider}
            chatModel={chat.chatModel}
            chatLoading={chat.loading}
            chatError={chat.error}
            chatFailureTrace={chat.failureTrace}
            failedQuestion={chat.failedQuestion}
            busy={d.status !== "idle" && d.status !== "ready" && d.status !== "error"}
            onChangeChatModel={chat.setChatModelConfig}
            onSendChat={(q) => void chat.sendMessage(q)}
            onCancelChat={chat.cancel}
            onClearChat={() => void chat.clear()}
            onOpenFile={(path, line) => void d.openInEditor(path, line)}
            onSaveAndRegenerate={(instructions) => void d.saveInstructionsAndRegenerate(instructions)}
            onOpenSubsystem={(groupId) => {
              setRightPanelOpen(true);
              void d.openSubsystem(groupId);
            }}
            onOpenPathDetail={(prefix) => {
              setRightPanelOpen(true);
              void d.openPathWiki(prefix);
            }}
            onTraceFlow={(q) => {
              setRightPanelOpen(true);
              void d.traceFlow(q);
            }}
            onOpenSequenceFlow={(flowKey) => {
              setRightPanelOpen(true);
              void d.openSequenceFlow(flowKey);
            }}
            onSelectNode={(id) => handleSelectNode(id, true)}
            onClose={() => setRightPanelOpen(false)}
          />
        ) : null
      )}

      <SettingsModal
        open={settingsOpen}
        config={d.config}
        onSave={d.saveConfig}
        onClose={() => setSettingsOpen(false)}
      />
      <QuickSearchModal
        open={searchOpen}
        graph={activeGraph}
        onSelectNode={(id) => handleSelectNode(id, true)}
        onClose={() => setSearchOpen(false)}
      />
      <AuditModal
        open={d.auditOpen}
        preview={d.auditPreview}
        busy={d.status !== "idle" && d.status !== "ready" && d.status !== "error"}
        onConfirm={() => void d.confirmGenerate()}
        onClose={d.closeAudit}
      />
    </div>
  );
}
