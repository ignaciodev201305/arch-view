import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowUpFromLine, ExternalLink, FileCode2, X } from "lucide-react";
import type { ArchitectureGraph, DiagramNode, DiagramEdge } from "../types";
import CopyAgentContextButton from "./CopyAgentContextButton";
import { formatNodeContextForAgent } from "../core/agent-context";
import { useI18n, type MessageKey } from "../i18n";

interface CodeDrawerProps {
  node: DiagramNode;
  graph: ArchitectureGraph;
  onClose: () => void;
  onBackToSummary?: () => void;
  readFiles: (relativePaths: string[]) => Promise<Record<string, string>>;
  openInEditor: (relativePath: string, line?: number) => Promise<void>;
}

const SHAPE_KEYS: Record<DiagramNode["shape"], MessageKey> = {
  box: "codeDrawer.shapeBox",
  database: "codeDrawer.shapeDatabase",
  queue: "codeDrawer.shapeQueue",
  document: "codeDrawer.shapeDocument",
  circle: "codeDrawer.shapeCircle",
  hexagon: "codeDrawer.shapeHexagon",
};

function langForPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    rs: "rust",
    go: "go",
    java: "java",
    kt: "kotlin",
    cs: "csharp",
    cpp: "cpp",
    c: "c",
    h: "c",
    rb: "ruby",
    php: "php",
    swift: "swift",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    md: "markdown",
    html: "html",
    css: "css",
    scss: "scss",
    sh: "bash",
    sql: "sql",
  };
  return map[ext] ?? "text";
}

function EdgeRow({
  edge,
  otherLabel,
  onEvidence,
}: {
  edge: DiagramEdge;
  otherLabel: string;
  onEvidence: (path: string) => void;
}) {
  return (
    <li className="rounded-md border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-1.5">
      <div className="flex items-center gap-1.5 text-xs text-zinc-300">
        <span className="font-medium text-zinc-400">{edge.label}</span>
        <span className="text-zinc-600">→</span>
        <span className="truncate">{otherLabel}</span>
      </div>
      {edge.evidencePath && (
        <button
          type="button"
          onClick={() => onEvidence(edge.evidencePath!)}
          className="mt-0.5 block truncate text-[11px] text-indigo-400 hover:text-indigo-300 hover:underline"
          title={edge.evidencePath}
        >
          {edge.evidencePath}
        </button>
      )}
    </li>
  );
}

export default function CodeDrawer({
  node,
  graph,
  onClose,
  onBackToSummary,
  readFiles,
  openInEditor,
}: CodeDrawerProps) {
  const { t, locale } = useI18n();
  const [activePath, setActivePath] = useState<string | null>(node.path);
  const [codeHtml, setCodeHtml] = useState<string | null>(null);
  const [codeLoading, setCodeLoading] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const shikiRef = useRef<Promise<typeof import("shiki")> | null>(null);
  const htmlCacheRef = useRef<Map<string, string>>(new Map());
  const loadSeqRef = useRef(0);

  const incoming = graph.edges.filter((e) => e.to === node.id);
  const outgoing = graph.edges.filter((e) => e.from === node.id);

  const loadCode = useCallback(
    async (path: string) => {
      const seq = ++loadSeqRef.current;
      const cached = htmlCacheRef.current.get(path);
      if (cached) {
        setCodeHtml(cached);
        setCodeError(null);
        setCodeLoading(false);
        return;
      }
      setCodeLoading(true);
      setCodeError(null);
      try {
        const files = await readFiles([path]);
        if (loadSeqRef.current !== seq) return;
        const code = files[path];
        if (code === undefined) throw new Error(t("codeDrawer.fileNotFound"));
        if (!shikiRef.current) shikiRef.current = import("shiki");
        const shiki = await shikiRef.current;
        const html = await shiki.codeToHtml(code, {
          lang: langForPath(path),
          theme: "github-dark",
        });
        if (loadSeqRef.current !== seq) return;
        htmlCacheRef.current.set(path, html);
        setCodeHtml(html);
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        setCodeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (loadSeqRef.current === seq) setCodeLoading(false);
      }
    },
    [readFiles, t],
  );

  useEffect(() => {
    setActivePath(node.path);
  }, [node.id, node.path]);

  useEffect(() => {
    if (activePath) {
      void loadCode(activePath);
    } else {
      setCodeHtml(null);
      setCodeError(null);
    }
  }, [activePath, loadCode]);

  const labelFor = (id: string) =>
    graph.nodes.find((n) => n.id === id)?.label ?? id;

  const handleOpenInEditor = async () => {
    const path = activePath ?? node.path;
    if (!path) return;
    setEditorError(null);
    try {
      await openInEditor(path);
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <aside className="flex h-full w-[26rem] shrink-0 animate-slide-in flex-col border-l border-zinc-800 bg-zinc-950">
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3.5">
        <div className="min-w-0">
          {onBackToSummary && (
            <button
              type="button"
              onClick={onBackToSummary}
              className="mb-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 transition-colors hover:text-indigo-300"
            >
              <ArrowLeft className="h-3 w-3" />
              {t("codeDrawer.backToSummary")}
            </button>
          )}
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-zinc-100">
              {node.label}
            </h2>
            <span className="shrink-0 rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-400">
              {t(SHAPE_KEYS[node.shape])}
            </span>
          </div>
          {node.path && (
            <p className="mt-1 truncate font-mono text-[11px] text-zinc-500" title={node.path}>
              {node.path}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1">
          <CopyAgentContextButton
            getText={() => formatNodeContextForAgent({ node, graph, locale })}
            title={t("codeDrawer.copyComponentContext")}
          />
          <button
            type="button"
            onClick={onClose}
            title={t("common.close")}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        <p className="text-xs leading-relaxed text-zinc-400">{node.summary}</p>

        {(incoming.length > 0 || outgoing.length > 0) && (
          <div className="mt-4 space-y-3">
            {incoming.length > 0 && (
              <div>
                <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <ArrowDownToLine className="h-3.5 w-3.5" /> {t("codeDrawer.incoming")}
                </h3>
                <ul className="space-y-1.5">
                  {incoming.map((edge, i) => (
                    <EdgeRow
                      key={`${edge.from}-${i}`}
                      edge={edge}
                      otherLabel={labelFor(edge.from)}
                      onEvidence={setActivePath}
                    />
                  ))}
                </ul>
              </div>
            )}
            {outgoing.length > 0 && (
              <div>
                <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <ArrowUpFromLine className="h-3.5 w-3.5" /> {t("codeDrawer.outgoing")}
                </h3>
                <ul className="space-y-1.5">
                  {outgoing.map((edge, i) => (
                    <EdgeRow
                      key={`${edge.to}-${i}`}
                      edge={edge}
                      otherLabel={labelFor(edge.to)}
                      onEvidence={setActivePath}
                    />
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <FileCode2 className="h-3.5 w-3.5" />
              {activePath ?? t("codeDrawer.noFileAssociated")}
            </h3>
            {activePath && (
              <button
                type="button"
                onClick={handleOpenInEditor}
                className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-[11px] font-medium text-indigo-400 transition-colors hover:border-indigo-500/40 hover:text-indigo-300"
              >
                <ExternalLink className="h-3 w-3" />
                {t("codeDrawer.openInEditor")}
              </button>
            )}
          </div>
          {editorError && (
            <p className="mb-1.5 text-[11px] text-red-400">{editorError}</p>
          )}
          {codeLoading && (
            <p className="py-6 text-center text-xs text-zinc-500">{t("codeDrawer.loadingCode")}</p>
          )}
          {codeError && (
            <p className="rounded-md border border-red-900/60 bg-red-950/60 px-2.5 py-2 text-[11px] text-red-300">
              {codeError}
            </p>
          )}
          {codeHtml && (
            <div
              className="code-preview overflow-x-auto rounded-lg border border-zinc-800 text-xs [&>pre]:overflow-x-auto [&>pre]:p-3 [&>pre]:m-0 [&>pre]:bg-transparent! [&_code]:font-mono"
              dangerouslySetInnerHTML={{ __html: codeHtml }}
            />
          )}
          {!activePath && (
            <p className="py-4 text-center text-xs text-zinc-600">
              {t("codeDrawer.externalNodeHint")}
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
