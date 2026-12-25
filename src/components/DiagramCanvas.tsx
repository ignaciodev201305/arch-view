import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import mermaid from "mermaid";
import elkLayouts from "@mermaid-js/layout-elk";
import {
  Check,
  Copy,
  Download,
  FileSearch,
  Focus,
  HeartPulse,
  Info,
  Loader2,
  Maximize,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { ReactFlowInstance } from "@xyflow/react";
import type { ArchitectureGraph, GenerationStage } from "../types";
import {
  analyzeArchitectureHealth,
  sanitizeMermaidSvg,
  type ArchHealthReport,
} from "../core";
import { graphQuality } from "../core/graph-quality";
import { useViewport } from "../hooks/use-viewport";
import { useI18n, type MessageKey } from "../i18n";
import ReactFlowCanvas from "./ReactFlowCanvas";

let mermaidConfigured = false;

function ensureMermaid() {
  if (mermaidConfigured) return;
  mermaid.initialize({
    startOnLoad: false,
    suppressErrorRendering: true,
    securityLevel: "antiscript",
    htmlLabels: false,
    layout: "elk",
    look: "classic",
    theme: "dark",
    flowchart: {
      htmlLabels: false,
      curve: "linear",
      nodeSpacing: 45,
      rankSpacing: 55,
      padding: 18,
    },
    themeVariables: {
      background: "#09090b",
      primaryColor: "#1e1e2e",
      primaryTextColor: "#f4f4f5",
      primaryBorderColor: "#52525b",
      lineColor: "#a1a1aa",
      secondaryColor: "#18181b",
      tertiaryColor: "#18181b",
      fontFamily:
        "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
      fontSize: "15px",
      clusterBkg: "#101013",
      clusterBorder: "#3f3f46",
      subGraphBackground: "#0c0c0f",
      subGraphBorder: "#3f3f46",
      edgeLabelBackground: "#09090b",
      nodeBorder: "#52525b",
      mainBkg: "#18181b",
      titleColor: "#f4f4f5",
    },
  });
  mermaid.registerLayoutLoaders(elkLayouts);
  mermaidConfigured = true;
}

let renderCounter = 0;

const STAGE_KEYS: Record<string, MessageKey> = {
  scanning: "canvas.stageScanning",
  indexing: "canvas.stageIndexing",
  generating: "canvas.stageGenerating",
  validating: "canvas.stageValidating",
  repairing: "canvas.stageRepairing",
  compiling: "canvas.stageCompiling",
};

const BUSY_STAGES: GenerationStage[] = [
  "scanning",
  "indexing",
  "generating",
  "validating",
  "repairing",
  "compiling",
];

interface DiagramCanvasProps {
  mermaidCode: string | null;
  graph: ArchitectureGraph | null;
  status: GenerationStage;
  stageDetail: string;
  stale: boolean;
  error: string | null;
  selectedNodeId: string | null;
  focusRequest: { nodeId: string; seq: number } | null;
  hasProject: boolean;
  leftPanelOpen: boolean;
  onToggleLeftPanel: () => void;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onOpenSearch: () => void;
  onNodeSelect: (id: string | null) => void;
  onAudit: () => void;
  onRegenerate: () => void;
  onCancel: () => void;
  neighborhoodFocus: boolean;
  canFocusNeighborhood: boolean;
  onToggleNeighborhoodFocus: () => void;
  /** Cobertura del grafo vigente (archivos con nodo / total) para la línea de estado. */
  coverage: { covered: number; total: number } | null;
}

function extractNodeId(elementId: string): string | null {
  const flowchartMatch = elementId.match(/^flowchart-(.+)-\d+$/);
  if (flowchartMatch) return flowchartMatch[1].replace(/^node_/, "");
  const genericMatch = elementId.match(/node_(.+?)(?:-\d+)?$/);
  if (genericMatch) return genericMatch[1];
  return null;
}

function ToolbarButton({
  title,
  onClick,
  disabled,
  children,
}: {
  title: string;
  onClick?: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className="flex h-8 items-center justify-center rounded-md px-2 text-zinc-400 transition-colors hover:bg-zinc-700/50 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function healthCountLabel(
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  oneKey: MessageKey,
  otherKey: MessageKey,
  count: number,
): string {
  return count === 1 ? t(oneKey) : t(otherKey, { count });
}

function HealthLegendCard({
  report,
  labelById,
  onFocusNode,
  onClose,
}: {
  report: ArchHealthReport;
  labelById: ReadonlyMap<string, string>;
  onFocusNode: (nodeId: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [showInfo, setShowInfo] = useState(false);
  const labelOf = (nodeId: string) => labelById.get(nodeId) ?? nodeId;
  const { counts } = report;

  const sectionHeading = (dotClass: string, text: string) => (
    <p className="flex items-center gap-1.5 px-2 pt-2 text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
      <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
      {text}
    </p>
  );

  const itemClass =
    "w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60";

  return (
    <div className="absolute left-3 top-3 z-30 flex max-h-[calc(100%-6rem)] w-[270px] flex-col rounded-xl border border-zinc-800 bg-zinc-900/95 shadow-xl backdrop-blur">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <HeartPulse className="h-4 w-4 shrink-0 text-rose-400" />
        <p className="min-w-0 flex-1 truncate text-xs font-semibold text-zinc-100">
          {t("health.title")}
        </p>
        <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
          {healthCountLabel(t, "health.findings_one", "health.findings_other", counts.total)}
        </span>
        <button
          type="button"
          onClick={() => setShowInfo((prev) => !prev)}
          title={t("health.infoToggle")}
          aria-label={t("health.infoToggle")}
          aria-expanded={showInfo}
          className={`shrink-0 rounded p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
            showInfo
              ? "bg-zinc-800 text-indigo-300"
              : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          }`}
        >
          <Info className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onClose}
          title={t("common.close")}
          aria-label={t("common.close")}
          className="shrink-0 rounded p-0.5 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {showInfo && (
        <div className="space-y-2 border-b border-zinc-800 bg-zinc-950/70 px-3 py-2.5 text-[11px] leading-snug text-zinc-300">
          <div className="flex items-start gap-2">
            <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-red-500" />
            <div>
              <span className="font-semibold text-red-300">{t("health.cycle")}: </span>
              <span className="text-zinc-400">{t("health.infoCycle")}</span>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            <div>
              <span className="font-semibold text-amber-300">{t("health.godModule")}: </span>
              <span className="text-zinc-400">{t("health.infoGodModule")}</span>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-slate-400" />
            <div>
              <span className="font-semibold text-slate-300">{t("health.orphan")}: </span>
              <span className="text-zinc-400">{t("health.infoOrphan")}</span>
            </div>
          </div>
        </div>
      )}

      {counts.total === 0 ? (
        <p className="flex items-center gap-2 px-3 py-3 text-xs text-emerald-300">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          {t("health.noFindings")}
        </p>
      ) : (
        <div className="min-h-0 overflow-y-auto px-1.5 pb-2">
          {counts.cycles > 0 && (
            <>
              {sectionHeading(
                "bg-red-500",
                healthCountLabel(t, "health.cycle_one", "health.cycle_other", counts.cycles),
              )}
              {report.cycles.map((cycle) => {
                const label = cycle.nodeIds.map(labelOf).join(" → ");
                const firstId = cycle.nodeIds[0];
                return (
                  <button
                    key={cycle.id}
                    type="button"
                    className={itemClass}
                    title={t("health.focusFinding", { label })}
                    onClick={() => firstId && onFocusNode(firstId)}
                  >
                    <span className="block truncate text-xs font-medium text-red-200">
                      {label}
                    </span>
                    <span className="block text-[10px] uppercase tracking-wide text-zinc-500">
                      {t("health.cycle")}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {counts.godModules > 0 && (
            <>
              {sectionHeading(
                "bg-amber-500",
                healthCountLabel(
                  t,
                  "health.godModule_one",
                  "health.godModule_other",
                  counts.godModules,
                ),
              )}
              {report.godModules.map((god) => (
                <button
                  key={god.id}
                  type="button"
                  className={itemClass}
                  title={t("health.focusFinding", { label: god.label })}
                  onClick={() => onFocusNode(god.nodeId)}
                >
                  <span className="block truncate text-xs font-medium text-amber-200">
                    {god.label}
                  </span>
                  <span className="block text-[10px] text-zinc-500">
                    {t("health.godDetail", {
                      fanIn: god.fanIn,
                      fanOut: god.fanOut,
                      degree: god.degree,
                    })}
                  </span>
                </button>
              ))}
            </>
          )}

          {counts.orphans > 0 && (
            <>
              {sectionHeading(
                "bg-slate-400",
                healthCountLabel(t, "health.orphan_one", "health.orphan_other", counts.orphans),
              )}
              {report.orphans.map((orphan) => (
                <button
                  key={orphan.id}
                  type="button"
                  className={itemClass}
                  title={t("health.focusFinding", { label: orphan.label })}
                  onClick={() => onFocusNode(orphan.nodeId)}
                >
                  <span className="block truncate text-xs font-medium text-slate-200">
                    {orphan.label}
                  </span>
                  <span className="block text-[10px] uppercase tracking-wide text-zinc-500">
                    {t("health.orphan")}
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function DiagramCanvas({
  mermaidCode,
  graph,
  status,
  stageDetail,
  stale,
  error,
  selectedNodeId,
  focusRequest,
  hasProject,
  leftPanelOpen,
  onToggleLeftPanel,
  rightPanelOpen,
  onToggleRightPanel,
  onOpenSearch,
  onNodeSelect,
  onAudit,
  onRegenerate,
  onCancel,
  neighborhoodFocus,
  canFocusNeighborhood,
  onToggleNeighborhoodFocus,
  coverage,
}: DiagramCanvasProps) {
  const { t } = useI18n();
  const { viewport, containerRef, bind, consumeSuppressClick, zoomIn, zoomOut, fit, focusElement } =
    useViewport();
  const innerRef = useRef<HTMLDivElement | null>(null);
  const flowApiRef = useRef<ReactFlowInstance | null>(null);
  const [flowZoom, setFlowZoom] = useState(1);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [healthMode, setHealthMode] = useState(false);
  const [healthFocus, setHealthFocus] = useState<{ nodeId: string; seq: number } | null>(null);
  const lastExternalFocusSeqRef = useRef(focusRequest?.seq ?? -1);

  const lowConnectivity = useMemo(() => {
    if (!graph) return false;
    const report = graphQuality(graph);
    return report.errors.length > 0 || report.warnings.includes("many_isolated");
  }, [graph]);
  const healthReport = useMemo(
    () => (graph ? analyzeArchitectureHealth(graph) : null),
    [graph],
  );
  const labelById = useMemo(
    () => new Map((graph?.nodes ?? []).map((node) => [node.id, node.label])),
    [graph],
  );

  // Al cambiar de grafo se apaga la vista de salud; un foco externo nuevo
  // (Ctrl+K / panel) sustituye al foco interno de la leyenda.
  useEffect(() => {
    setHealthMode(false);
    setHealthFocus(null);
  }, [graph]);

  useEffect(() => {
    if (focusRequest && focusRequest.seq !== lastExternalFocusSeqRef.current) {
      lastExternalFocusSeqRef.current = focusRequest.seq;
      setHealthFocus(null);
    }
  }, [focusRequest]);

  const effectiveFocusRequest = healthFocus ?? focusRequest;

  const focusHealthNode = useCallback(
    (nodeId: string) => {
      onNodeSelect(nodeId);
      setHealthFocus((prev) => ({ nodeId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [onNodeSelect],
  );

  const busy = BUSY_STAGES.includes(status);
  // Grafo arquitectónico disponible → canvas React Flow; si no, renderer Mermaid.
  const useGraphCanvas = graph !== null;

  // Renderiza el código Mermaid en SVG sanitizado (solo modo Mermaid).
  useEffect(() => {
    let cancelled = false;
    async function render() {
      const host = innerRef.current;
      if (!host) return;
      if (useGraphCanvas || !mermaidCode) {
        host.replaceChildren();
        setRenderError(null);
        return;
      }
      setRenderError(null);
      try {
        ensureMermaid();
        const id = `mmd-render-${++renderCounter}`;
        const { svg } = await mermaid.render(id, mermaidCode);
        document.getElementById(id)?.remove();
        if (cancelled || !innerRef.current) return;
        innerRef.current.innerHTML = sanitizeMermaidSvg(svg);
        const svgEl = innerRef.current.querySelector("svg");
        if (svgEl) {
          const vb = svgEl.viewBox?.baseVal;
          if (vb && vb.width > 0 && vb.height > 0) {
            svgEl.setAttribute("width", String(Math.ceil(vb.width)));
            svgEl.setAttribute("height", String(Math.ceil(vb.height)));
          }
          svgEl.style.maxWidth = "none";
          svgEl.style.shapeRendering = "geometricPrecision";
          svgEl.style.textRendering = "geometricPrecision";
          svgEl.classList.add("diagram-svg");
        }
        requestAnimationFrame(() => fit());
      } catch (err) {
        if (cancelled) return;
        setRenderError(err instanceof Error ? err.message : String(err));
      }
    }
    void render();
    return () => {
      cancelled = true;
    };
  }, [mermaidCode, useGraphCanvas, fit]);

  // Reset the expandable explanation when a new one arrives.
  // Highlight the selected node's flow directly on the rendered SVG
  // (no Mermaid re-render, viewport untouched).
  useEffect(() => {
    const host = innerRef.current;
    if (!host) return;
    host
      .querySelectorAll(".node-selected, .node-connected, .node-dimmed")
      .forEach((el) => el.classList.remove("node-selected", "node-connected", "node-dimmed"));
    host
      .querySelectorAll(".edge-highlighted, .edge-dimmed")
      .forEach((el) => el.classList.remove("edge-highlighted", "edge-dimmed"));
    if (!selectedNodeId || !graph) return;

    const connectedNodeIds = new Set<string>();
    const incidentEdgeIndices = new Set<number>();
    graph.edges.forEach((edge, index) => {
      if (edge.from === selectedNodeId || edge.to === selectedNodeId) {
        incidentEdgeIndices.add(index);
        connectedNodeIds.add(edge.from === selectedNodeId ? edge.to : edge.from);
      }
    });

    host.querySelectorAll<SVGGElement>("g.node[id^=\"flowchart-\"]").forEach((g) => {
      const id = extractNodeId(g.id);
      if (id === selectedNodeId) g.classList.add("node-selected");
      else if (id && connectedNodeIds.has(id)) g.classList.add("node-connected");
      else g.classList.add("node-dimmed");
    });

    // Edge paths and labels appear in the same order as graph.edges.
    host.querySelectorAll<SVGPathElement>(".edgePaths path.flowchart-link").forEach((p, i) => {
      p.classList.add(incidentEdgeIndices.has(i) ? "edge-highlighted" : "edge-dimmed");
    });
    host.querySelectorAll<SVGGElement>(".edgeLabels .edgeLabel").forEach((el, i) => {
      el.classList.add(incidentEdgeIndices.has(i) ? "edge-highlighted" : "edge-dimmed");
    });
  }, [selectedNodeId, graph, mermaidCode]);

  // Centra suavemente el nodo solicitado desde búsqueda rápida o panel resumen.
  useEffect(() => {
    if (!focusRequest) return;
    const host = innerRef.current;
    if (!host) return;
    const groups = host.querySelectorAll<SVGGElement>('g.node[id^="flowchart-"]');
    for (const g of groups) {
      if (extractNodeId(g.id) === focusRequest.nodeId) {
        focusElement(g);
        break;
      }
    }
  }, [focusRequest, focusElement]);

  const handleClickCapture = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (consumeSuppressClick()) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    [consumeSuppressClick],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!graph) return; // En modo grafo React Flow gestiona los clics.
      const target = e.target as Element;
      const nodeEl = target.closest('[id^="flowchart-"], [id*="node_"]');
      if (nodeEl) {
        const nodeId = extractNodeId(nodeEl.id);
        if (nodeId && graph.nodes.some((n) => n.id === nodeId)) {
          onNodeSelect(nodeId);
          return;
        }
      }
      onNodeSelect(null);
    },
    [graph, onNodeSelect],
  );

  const exportPng = useCallback(async () => {
    // En modo grafo no hay SVG Mermaid en el DOM: se renderiza offscreen desde .mmd.
    let svgEl = innerRef.current?.querySelector("svg") ?? null;
    if (!svgEl && mermaidCode) {
      try {
        ensureMermaid();
        const id = `mmd-export-${++renderCounter}`;
        const { svg } = await mermaid.render(id, mermaidCode);
        document.getElementById(id)?.remove();
        const tmp = document.createElement("div");
        tmp.innerHTML = sanitizeMermaidSvg(svg);
        svgEl = tmp.querySelector("svg");
      } catch {
        return;
      }
    }
    if (!svgEl) return;
    const vb = svgEl.viewBox?.baseVal;
    const width = vb && vb.width > 0 ? vb.width : Number(svgEl.getAttribute("width")) || 1200;
    const height = vb && vb.height > 0 ? vb.height : Number(svgEl.getAttribute("height")) || 800;

    const clone = svgEl.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    bg.setAttribute("width", "100%");
    bg.setAttribute("height", "100%");
    bg.setAttribute("fill", "#09090b");
    clone.insertBefore(bg, clone.firstChild);

    const maxPixels = 16_000_000;
    const maxDimension = 8192;
    const scale = Math.min(3, Math.sqrt(maxPixels / Math.max(1, width * height)));
    const serialized = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(t("canvas.renderError")));
        img.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.min(maxDimension, Math.round(width * scale)));
      canvas.height = Math.max(1, Math.min(maxDimension, Math.round(height * scale)));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error(t("canvas.canvasUnavailable"));
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const pngBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/png"),
      );
      if (!pngBlob) throw new Error(t("canvas.pngFailed"));
      const fileName = `${graph?.nodes[0]?.id ?? "diagram"}-architecture.png`;
      const downloadFallback = () => {
        const pngUrl = URL.createObjectURL(pngBlob);
        const a = document.createElement("a");
        a.href = pngUrl;
        a.download = fileName;
        a.click();
        URL.revokeObjectURL(pngUrl);
      };
      let selectedPath: string | null | undefined;
      try {
        selectedPath = await saveDialog({
          defaultPath: fileName,
          filters: [{ name: "PNG", extensions: ["png"] }],
        });
      } catch {
        selectedPath = undefined;
      }
      if (selectedPath === undefined) {
        // Diálogo no disponible (p. ej. fuera de Tauri): descarga clásica.
        downloadFallback();
        return;
      }
      if (selectedPath === null) return; // cancelado por el usuario
      try {
        const bytes = new Uint8Array(await pngBlob.arrayBuffer());
        let binary = "";
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
        }
        await invoke("save_png_file", { path: selectedPath, contentsBase64: btoa(binary) });
      } catch {
        downloadFallback();
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }, [graph, mermaidCode, t]);

  const copyMmd = useCallback(async () => {
    if (!mermaidCode) return;
    try {
      await navigator.clipboard.writeText(mermaidCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setRenderError(t("canvas.copyFailed"));
    }
  }, [mermaidCode, t]);

  const zoomPct = useGraphCanvas
    ? Math.round(flowZoom * 100)
    : Math.round(viewport.scale * 100);

  const zoomInHandler = useCallback(() => {
    if (useGraphCanvas) void flowApiRef.current?.zoomIn();
    else zoomIn();
  }, [useGraphCanvas, zoomIn]);

  const zoomOutHandler = useCallback(() => {
    if (useGraphCanvas) void flowApiRef.current?.zoomOut();
    else zoomOut();
  }, [useGraphCanvas, zoomOut]);

  const fitHandler = useCallback(() => {
    if (useGraphCanvas) void flowApiRef.current?.fitView({ padding: 0.15 });
    else fit(true);
  }, [useGraphCanvas, fit]);

  return (
    <div className="relative flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
      {/* Top status pills only (no explanation overlay blocking the diagram) */}
      {(stale || busy || error || lowConnectivity || coverage) && (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center px-6 pt-3">
          <div className="pointer-events-auto flex max-w-xl flex-wrap items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/90 px-3 py-1.5 shadow-lg backdrop-blur">
            {coverage && !busy && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  stale ? "bg-amber-500/15 text-amber-300" : "bg-zinc-500/15 text-zinc-400"
                }`}
              >
                {stale
                  ? t("canvas.coverageStale", { covered: coverage.covered, total: coverage.total })
                  : t("canvas.coverageFresh", { covered: coverage.covered, total: coverage.total })}
              </span>
            )}
            {busy && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                {stageDetail || (STAGE_KEYS[status] ? t(STAGE_KEYS[status]) : status)}
                <button
                  type="button"
                  onClick={onCancel}
                  title={t("common.cancel")}
                  className="ml-0.5 rounded p-0.5 hover:bg-indigo-500/20"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
            {lowConnectivity && !busy && !error && (
              <span role="status" className="px-2 py-0.5 text-[11px] font-medium text-amber-300">
                {t("canvas.lowConnectivity")}
              </span>
            )}
            {stale && !busy && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                {t("canvas.codeChangedRegenerate")}
              </span>
            )}
            {error && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-300">
                {error}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Canvas: React Flow para grafos arquitectónicos, Mermaid para secuencias */}
      {useGraphCanvas && graph ? (
        <div className="relative h-full w-full flex-1 overflow-hidden">
          <ReactFlowCanvas
            graph={graph}
            selectedNodeId={selectedNodeId}
            focusRequest={effectiveFocusRequest}
            onNodeSelect={onNodeSelect}
            flowApiRef={flowApiRef}
            onZoomChange={setFlowZoom}
            healthMode={healthMode}
            healthReport={healthReport}
          />
          {healthMode && healthReport && (
            <HealthLegendCard
              report={healthReport}
              labelById={labelById}
              onFocusNode={focusHealthNode}
              onClose={() => setHealthMode(false)}
            />
          )}
        </div>
      ) : (
        <div
          ref={containerRef}
          {...bind}
          onClickCapture={handleClickCapture}
          onClick={handleClick}
          className="relative h-full w-full flex-1 cursor-grab touch-none overflow-hidden active:cursor-grabbing"
          style={{
            backgroundImage:
              "radial-gradient(circle, #27272a 1px, transparent 1px)",
            backgroundSize: "24px 24px",
          }}
        >
          <div
            ref={innerRef}
            className="absolute left-0 top-0 origin-top-left"
            style={{
              transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
            }}
          />
          {renderError && (
            <div className="pointer-events-none absolute inset-x-0 bottom-16 flex justify-center">
              <p className="rounded-md border border-red-900/60 bg-red-950/80 px-3 py-1.5 text-xs text-red-300">
                {t("canvas.renderFailed", { message: renderError })}
              </p>
            </div>
          )}
        </div>
      )}

      {!mermaidCode && !graph && !busy && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          {hasProject ? (
            <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/80 px-7 py-6 text-center shadow-xl backdrop-blur">
              <p className="text-sm font-medium text-zinc-200">
                {t("canvas.readyTitle")}
              </p>
              <p className="text-xs leading-relaxed text-zinc-400">
                {t("canvas.readyDescription")}
              </p>
              <div className="mt-1 flex items-center gap-2">
                <button
                  type="button"
                  onClick={onAudit}
                  className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800"
                >
                  <FileSearch className="h-3.5 w-3.5" />
                  {t("canvas.auditFiles")}
                </button>
                <button
                  type="button"
                  onClick={onRegenerate}
                  className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t("canvas.generateDiagram")}
                </button>
              </div>
            </div>
          ) : (
            <p className="max-w-sm text-center text-sm text-zinc-500">
              {t("canvas.selectProjectHint")}
            </p>
          )}
        </div>
      )}

      {/* Floating toolbar */}
      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
        <div className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-zinc-800 bg-zinc-900/90 p-1.5 shadow-xl backdrop-blur">
          <ToolbarButton
            title={leftPanelOpen ? t("canvas.hideLeftPanel") : t("canvas.showLeftPanel")}
            onClick={onToggleLeftPanel}
            disabled={!hasProject}
          >
            <PanelLeft className={`h-4 w-4 ${leftPanelOpen && hasProject ? "text-indigo-400" : ""}`} />
          </ToolbarButton>
          <div className="mx-1 h-5 w-px bg-zinc-800" />
          <ToolbarButton
            title={t("canvas.zoomOut")}
            onClick={zoomOutHandler}
            disabled={!mermaidCode && !graph}
          >
            <ZoomOut className="h-4 w-4" />
          </ToolbarButton>
          <span
            className={`w-10 text-center text-[11px] tabular-nums ${
              mermaidCode || graph ? "text-zinc-400" : "text-zinc-600"
            }`}
          >
            {zoomPct}%
          </span>
          <ToolbarButton
            title={t("canvas.zoomIn")}
            onClick={zoomInHandler}
            disabled={!mermaidCode && !graph}
          >
            <ZoomIn className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            title={t("canvas.fitView")}
            onClick={fitHandler}
            disabled={!mermaidCode && !graph}
          >
            <Maximize className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton title={t("canvas.searchNode")} onClick={onOpenSearch} disabled={!graph}>
            <Search className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            title={t("canvas.focusNeighborhood")}
            onClick={onToggleNeighborhoodFocus}
            disabled={!canFocusNeighborhood}
          >
            <Focus className={`h-4 w-4 ${neighborhoodFocus ? "text-indigo-400" : ""}`} />
          </ToolbarButton>
          <button
            type="button"
            title={t("health.toggle")}
            aria-pressed={healthMode}
            disabled={!graph}
            onClick={() => setHealthMode((v) => !v)}
            className={`flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 disabled:cursor-not-allowed disabled:opacity-40 ${
              healthMode && graph
                ? "bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
                : "text-zinc-400 hover:bg-zinc-700/50 hover:text-zinc-100"
            }`}
          >
            <HeartPulse className="h-4 w-4" />
            <span>{t("health.toggle")}</span>
            {healthReport && healthReport.counts.total > 0 && (
              <span
                className={`flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums ${
                  healthReport.counts.cycles > 0
                    ? "bg-red-500 text-white"
                    : healthReport.counts.godModules > 0
                      ? "bg-amber-500 text-zinc-950"
                      : "bg-slate-500 text-white"
                }`}
              >
                {healthReport.counts.total}
              </span>
            )}
          </button>
          <div className="mx-1 h-5 w-px bg-zinc-800" />
          <ToolbarButton title={t("canvas.exportPng")} onClick={() => void exportPng()} disabled={!mermaidCode}>
            <Download className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            title={copied ? t("canvas.mermaidCopied") : t("canvas.copyMermaid")}
            onClick={() => void copyMmd()}
            disabled={!mermaidCode}
          >
            {copied ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
          </ToolbarButton>
          <div className="mx-1 h-5 w-px bg-zinc-800" />
          <ToolbarButton title={t("canvas.auditFilesToSend")} onClick={onAudit} disabled={busy || !hasProject}>
            <FileSearch className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            title={t("canvas.regenerateDiagram")}
            onClick={onRegenerate}
            disabled={busy || !hasProject}
          >
            <RefreshCw className="h-4 w-4" />
          </ToolbarButton>
          <div className="mx-1 h-5 w-px bg-zinc-800" />
          <ToolbarButton
            title={rightPanelOpen ? t("canvas.hideRightPanel") : t("canvas.showProjectSummary")}
            onClick={onToggleRightPanel}
            disabled={!graph}
          >
            <PanelRight className={`h-4 w-4 ${rightPanelOpen && graph ? "text-indigo-400" : ""}`} />
          </ToolbarButton>
        </div>
      </div>
    </div>
  );
}
