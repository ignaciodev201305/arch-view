import { ArrowLeft, BookOpen, Boxes, FolderOpen, RefreshCw, X } from "lucide-react";
import type { ArchitectureGraph } from "../types";
import CopyAgentContextButton from "./CopyAgentContextButton";
import { formatSubsystemContextForAgent } from "../core/agent-context";
import { directoryOfPath } from "../core/path-scope";
import { useI18n } from "../i18n";

interface SubsystemWikiPanelProps {
  groupLabel: string;
  markdown: string;
  graph: ArchitectureGraph;
  model: string | null;
  stale: boolean;
  busy: boolean;
  /** Etiqueta del botón de volver; por defecto "Volver al mapa completo". */
  backLabel?: string;
  onBackToOverview: () => void;
  onRegenerate: () => void;
  onSelectNode: (nodeId: string) => void;
  /** Acción de detalle LLM por carpeta (drill-down por prefijo de ruta). */
  onOpenPathDetail?: (prefix: string) => void;
  onClose: () => void;
}

/**
 * Renderiza Markdown básico de la Mini-Wiki sin HTML crudo ni dependencias externas.
 */
function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-zinc-800/90 px-1 py-0.5 font-mono text-[11px] text-indigo-300"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-zinc-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

const MAX_WIKI_LINES = 2000;
const MAX_WIKI_CHARS = 120_000;

function WikiMarkdown({ markdown }: { markdown: string }) {
  const truncated =
    markdown.length > MAX_WIKI_CHARS ||
    markdown.split(/\r?\n/).length > MAX_WIKI_LINES;
  const capped = truncated
    ? markdown.slice(0, MAX_WIKI_CHARS).split(/\r?\n/).slice(0, MAX_WIKI_LINES).join("\n")
    : markdown;
  const lines = capped.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (keyPrefix: number) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`list-${keyPrefix}`} className="space-y-1 pl-4 text-xs leading-relaxed text-zinc-300 list-disc">
        {listItems.map((item, i) => (
          <li key={i}>{renderInline(item)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  };

  lines.forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (!line) {
      flushList(i);
      return;
    }
    if (line.startsWith("### ")) {
      flushList(i);
      blocks.push(
        <h4 key={i} className="pt-2 text-xs font-semibold text-zinc-100">
          {renderInline(line.slice(4))}
        </h4>,
      );
    } else if (line.startsWith("## ") || line.startsWith("# ")) {
      flushList(i);
      const title = line.replace(/^#+\s+/, "");
      blocks.push(
        <h3
          key={i}
          className="pt-2 text-[11px] font-semibold uppercase tracking-wider text-indigo-300"
        >
          {renderInline(title)}
        </h3>,
      );
    } else if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      listItems.push(line.replace(/^([-*]|\d+\.)\s+/, ""));
    } else {
      flushList(i);
      blocks.push(
        <p key={i} className="text-xs leading-relaxed text-zinc-300">
          {renderInline(line)}
        </p>,
      );
    }
  });
  flushList(lines.length);

  if (truncated) {
    blocks.push(
      <p
        key="truncation-notice"
        className="rounded-md border border-amber-500/20 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-300"
      >
        Content truncated: exceeded safe rendering limits.
      </p>,
    );
  }

  return <div className="space-y-2">{blocks}</div>;
}

export default function SubsystemWikiPanel({
  groupLabel,
  markdown,
  graph,
  model,
  stale,
  busy,
  backLabel,
  onBackToOverview,
  onRegenerate,
  onSelectNode,
  onOpenPathDetail,
  onClose,
}: SubsystemWikiPanelProps) {
  const { t, locale } = useI18n();
  return (
    <aside className="flex h-full w-96 shrink-0 animate-slide-in flex-col border-l border-zinc-800 bg-zinc-950">
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
        <div className="min-w-0">
          <button
            type="button"
            onClick={onBackToOverview}
            className="mb-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 transition-colors hover:text-indigo-300"
          >
            <ArrowLeft className="h-3 w-3" />
            {backLabel ?? t("wiki.backToOverview")}
          </button>
          <div className="flex items-center gap-1.5">
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              {groupLabel}
            </h2>
          </div>
          <div className="mt-1 flex items-center gap-2">
            {model && (
              <span className="truncate font-mono text-[10px] text-zinc-500">
                {model}
              </span>
            )}
            {stale && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                {t("wiki.codeChanged")}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <CopyAgentContextButton
            getText={() =>
              formatSubsystemContextForAgent({ groupLabel, markdown, graph, locale })
            }
            title={t("wiki.copySubsystemContext")}
          />
          <button
            type="button"
            disabled={busy}
            onClick={onRegenerate}
            title={t("wiki.regenerateWiki")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={t("wiki.hidePanel")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-3.5">
        <WikiMarkdown markdown={markdown} />

        <div className="border-t border-zinc-800 pt-3">
          <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            <Boxes className="h-3.5 w-3.5" />
            {t("wiki.componentsCount", { count: graph.nodes.length })}
          </h3>
          <ul className="space-y-1">
            {graph.nodes.map((node) => {
              const dir = node.path ? directoryOfPath(node.path) : null;
              return (
                <li key={node.id} className="flex items-center gap-1">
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
            })}
          </ul>
        </div>
      </div>
    </aside>
  );
}
