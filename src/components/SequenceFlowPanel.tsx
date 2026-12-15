import { ArrowLeft, ExternalLink, FileCode2, GitCommitHorizontal, RefreshCw, Trash2, Users, X } from "lucide-react";
import type { SequenceDiagram } from "../types";
import CopyAgentContextButton from "./CopyAgentContextButton";
import { formatSequenceContextForAgent } from "../core/agent-context";
import { useI18n } from "../i18n";

interface SequenceFlowPanelProps {
  sequence: SequenceDiagram;
  query: string;
  model: string | null;
  stale: boolean;
  busy: boolean;
  onBackToOverview: () => void;
  onRegenerate: () => void;
  onDelete: () => void;
  onOpenFile: (path: string) => void;
  onClose: () => void;
}

export default function SequenceFlowPanel({
  sequence,
  query,
  model,
  stale,
  busy,
  onBackToOverview,
  onRegenerate,
  onDelete,
  onOpenFile,
  onClose,
}: SequenceFlowPanelProps) {
  const { t, locale } = useI18n();
  const participantLabels = new Map<string, string>();
  for (const p of sequence.participants) {
    participantLabels.set(p.id, p.label);
  }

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
            {t("sequence.backToOverview")}
          </button>
          <div className="flex items-center gap-1.5">
            <GitCommitHorizontal className="h-4 w-4 shrink-0 text-indigo-400" />
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              {sequence.title}
            </h2>
          </div>
          <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={query}>
            «{query}»
          </p>
          <div className="mt-1 flex items-center gap-2">
            {model && (
              <span className="truncate font-mono text-[10px] text-zinc-500">
                {model}
              </span>
            )}
            {stale && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                {t("sequence.codeChanged")}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <CopyAgentContextButton
            getText={() => formatSequenceContextForAgent({ sequence, query, locale })}
            title={t("sequence.copyFlowContext")}
          />
          <button
            type="button"
            disabled={busy}
            onClick={onRegenerate}
            title={t("sequence.regenerate")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onDelete}
            title={t("sequence.deleteSavedFlow")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-red-950/60 hover:text-red-400 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={t("sequence.hidePanel")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        <p className="text-xs leading-relaxed text-zinc-300">{sequence.summary}</p>

        <div>
          <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            <Users className="h-3.5 w-3.5" />
            {t("sequence.participantsCount", { count: sequence.participants.length })}
          </h3>
          <ul className="space-y-1">
            {sequence.participants.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-zinc-200">{p.label}</p>
                  {p.path ? (
                    <p className="truncate font-mono text-[10px] text-zinc-500">{p.path}</p>
                  ) : (
                    <p className="text-[10px] text-zinc-600">{t("sequence.externalActor")}</p>
                  )}
                </div>
                {p.path && (
                  <button
                    type="button"
                    onClick={() => onOpenFile(p.path!)}
                    title={t("sequence.openInEditor")}
                    className="shrink-0 rounded p-1 text-indigo-400 transition-colors hover:bg-indigo-500/15 hover:text-indigo-300"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className="border-t border-zinc-800 pt-3">
          <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            <FileCode2 className="h-3.5 w-3.5" />
            {t("sequence.stepsCount", { count: sequence.steps.length })}
          </h3>
          <ol className="space-y-1.5">
            {sequence.steps.map((step, i) => (
              <li
                key={i}
                className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2 text-xs"
              >
                <div className="flex items-baseline gap-1.5">
                  <span className="font-mono text-[10px] font-semibold text-indigo-400">
                    {i + 1}.
                  </span>
                  <span className="font-medium text-zinc-200">
                    {participantLabels.get(step.from) ?? step.from}
                  </span>
                  <span className="text-zinc-500">
                    {step.style === "dashed" ? "⇢" : "→"}
                  </span>
                  <span className="font-medium text-zinc-200">
                    {participantLabels.get(step.to) ?? step.to}
                  </span>
                </div>
                <p className="mt-0.5 pl-4 text-[11px] text-zinc-400">{step.message}</p>
                {step.evidencePath && (
                  <button
                    type="button"
                    onClick={() => onOpenFile(step.evidencePath!)}
                    className="mt-1 ml-4 block truncate font-mono text-[10px] text-indigo-400 hover:text-indigo-300 hover:underline"
                    title={step.evidencePath}
                  >
                    {step.evidencePath}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </aside>
  );
}
