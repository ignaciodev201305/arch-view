import { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BaseEdge,
  SmoothStepEdge,
  type EdgeProps,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  Box,
  Cog,
  Database,
  FileText,
  Layers,
  User,
  type LucideIcon,
} from "lucide-react";
import {
  computeElkLayout,
  type ArchComponentNodeData,
  type ArchFlowLayoutResult,
  type ArchGroupNodeData,
  type ArchHealthReport,
  type ArchNodeHealthKind,
} from "../core";
import { placeEdgeLabels } from "../core/edge-labels";
import { useI18n, type MessageKey } from "../i18n";
import type { ArchitectureGraph, NodeShape } from "../types";

type FlowNode = ArchFlowLayoutResult["nodes"][number];
type FlowEdge = ArchFlowLayoutResult["edges"][number];
type GroupNode = Node<ArchGroupNodeData, "archGroup">;
type ComponentNode = Node<ArchComponentNodeData, "archNode">;

/** Acaccent palette cycled by `colorIndex` (groups and their components share it). */
const ACCENT_COLORS = [
  "#818cf8",
  "#22d3ee",
  "#34d399",
  "#fbbf24",
  "#f472b6",
  "#a78bfa",
  "#fb923c",
  "#60a5fa",
];

function accentFor(colorIndex: number): string {
  const len = ACCENT_COLORS.length;
  return ACCENT_COLORS[((colorIndex % len) + len) % len];
}

const SHAPE_ICONS: Record<NodeShape, LucideIcon> = {
  box: Box,
  database: Database,
  queue: Layers,
  document: FileText,
  circle: User,
  hexagon: Cog,
};

function ArchGroupNode({ data }: NodeProps<GroupNode>) {
  const color = accentFor(data.colorIndex);
  return (
    <div
      className="h-full w-full rounded-xl border"
      style={{
        borderColor: `${color}59`,
        backgroundColor: `${color}0d`,
      }}
    >
      <div className="absolute left-3 top-2.5 flex items-center gap-2">
        <span
          className="h-2 w-2 rounded-full"
          style={{ backgroundColor: color }}
        />
        <span className="text-xs font-semibold tracking-wide text-zinc-200">
          {data.label}
        </span>
        <span
          className="rounded-full px-1.5 py-px text-[10px] font-semibold tabular-nums"
          style={{ backgroundColor: `${color}26`, color }}
        >
          {data.nodeCount}
        </span>
      </div>
    </div>
  );
}

const HEALTH_NODE_STYLE: Record<
  ArchNodeHealthKind,
  { border: string; badgeBg: string; badgeText: string; badgeKey: MessageKey }
> = {
  cycle: {
    border: "#ef4444",
    badgeBg: "rgba(239, 68, 68, 0.18)",
    badgeText: "#fca5a5",
    badgeKey: "health.cycle",
  },
  "god-module": {
    border: "#f59e0b",
    badgeBg: "rgba(245, 158, 11, 0.18)",
    badgeText: "#fcd34d",
    badgeKey: "health.godModule",
  },
  orphan: {
    border: "#64748b",
    badgeBg: "rgba(100, 116, 139, 0.22)",
    badgeText: "#cbd5e1",
    badgeKey: "health.orphan",
  },
};

function ArchComponentNode({ data, selected }: NodeProps<ComponentNode>) {
  const { t } = useI18n();
  const color = data.colorIndex >= 0 ? accentFor(data.colorIndex) : "#a1a1aa";
  const Icon = SHAPE_ICONS[data.node.shape] ?? Box;
  const health = data.healthKind ? HEALTH_NODE_STYLE[data.healthKind] : null;
  return (
    <div
      className="h-full w-full rounded-lg border bg-zinc-900/95 transition-colors duration-150 hover:bg-zinc-900"
      style={{
        borderColor: selected ? "#6366f1" : health ? health.border : `${color}66`,
        borderStyle: data.healthKind === "orphan" ? "dashed" : undefined,
        boxShadow: selected
          ? "0 0 0 2px rgba(99, 102, 241, 0.45), 0 8px 24px rgba(0, 0, 0, 0.45)"
          : health && data.healthKind === "cycle"
            ? "0 0 0 2px rgba(239, 68, 68, 0.35), 0 4px 14px rgba(0, 0, 0, 0.35)"
            : health && data.healthKind === "god-module"
              ? "0 0 0 2px rgba(245, 158, 11, 0.3), 0 4px 14px rgba(0, 0, 0, 0.35)"
              : "0 4px 14px rgba(0, 0, 0, 0.35)",
      }}
    >
      <Handle
        type="target"
        position={Position.Top}
        className="!h-2 !w-2 !border-0 !bg-zinc-500"
      />
      <div className="flex h-full items-center gap-2.5 px-3">
        <div
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md"
          style={{
            backgroundColor: health ? health.badgeBg : `${color}1f`,
            color: health ? health.badgeText : color,
          }}
        >
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold leading-tight text-zinc-100">
            {data.node.label}
          </p>
          <p className="mt-0.5 truncate font-mono text-[10px] leading-tight text-zinc-500">
            {data.node.path ?? "—"}
          </p>
        </div>
        {health && (
          <span
            className="shrink-0 rounded-full px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide"
            style={{ backgroundColor: health.badgeBg, color: health.badgeText }}
          >
            {t(health.badgeKey)}
          </span>
        )}
      </div>
      <Handle
        type="source"
        position={Position.Bottom}
        className="!h-2 !w-2 !border-0 !bg-zinc-500"
      />
    </div>
  );
}

const nodeTypes = {
  archGroup: ArchGroupNode,
  archNode: ArchComponentNode,
};

function ArchitectureEdge(props: EdgeProps<FlowEdge>) {
  const { data, sourceX, sourceY, targetX, targetY } = props;
  const points = data?.points;
  const first = points?.[0];
  const last = points?.at(-1);
  // El centro del Handle y el extremo de la flecha difieren unos píxeles.
  // Nunca reutilizar un trazado si React Flow ha desplazado los extremos.
  const aligned = first && last &&
    Math.abs(first.x - sourceX) < 1 && Math.abs(first.y - sourceY) <= 6 &&
    Math.abs(last.x - targetX) < 1 && Math.abs(last.y - targetY) <= 6;
  const label = data?.labelPosition;
  return (
    <g>
      {data?.edge.label && <title>{data.edge.label}</title>}
      {aligned && points ? (
        <BaseEdge
          id={props.id}
          path={points.map((p, i) => (i ? "L" : "M") + p.x + " " + p.y).join(" ")}
          style={{ ...props.style, strokeLinejoin: "round" }}
          markerEnd={props.markerEnd}
          interactionWidth={props.interactionWidth}
          label={label ? props.label : undefined}
          labelX={label?.x}
          labelY={label?.y}
          labelStyle={props.labelStyle}
          labelBgStyle={props.labelBgStyle}
          labelBgPadding={props.labelBgPadding}
          labelBgBorderRadius={props.labelBgBorderRadius}
        />
      ) : (
        <SmoothStepEdge {...props} label={undefined} />
      )}
    </g>
  );
}

const edgeTypes = { architecture: ArchitectureEdge };

/** Pill-style label options shared by every architecture edge. */
function edgeLabelOptions(highlighted: boolean) {
  return {
    labelStyle: {
      fill: highlighted ? "#c7d2fe" : "#a1a1aa",
      fontSize: 11,
      fontWeight: 500,
    },
    labelBgStyle: { fill: "#09090b", fillOpacity: 0.9 },
    labelBgPadding: [4, 2] as [number, number],
    labelBgBorderRadius: 6,
  };
}

export interface ReactFlowCanvasProps {
  graph: ArchitectureGraph;
  selectedNodeId: string | null;
  focusRequest: { nodeId: string; seq: number } | null;
  onNodeSelect: (id: string | null) => void;
  flowApiRef?: { current: ReactFlowInstance | null };
  onZoomChange?: (zoom: number) => void;
  /** Vista de diagnóstico activa: resalta hallazgos y atenúa el resto. */
  healthMode?: boolean;
  /** Informe de salud del grafo; sin él la vista de salud no resalta nada. */
  healthReport?: ArchHealthReport | null;
}

function FlowCanvasInner({
  graph,
  selectedNodeId,
  focusRequest,
  onNodeSelect,
  flowApiRef,
  onZoomChange,
  healthMode = false,
  healthReport = null,
}: ReactFlowCanvasProps) {
  const { fitView } = useReactFlow();
  const [layout, setLayout] = useState<ArchFlowLayoutResult>({ nodes: [], edges: [] });
  const hasFittedRef = useRef(false);

  // Layout ELK con cancelación ante cambios rápidos del grafo.
  useEffect(() => {
    let cancelled = false;
    void computeElkLayout(graph)
      .then((result) => {
        if (!cancelled) setLayout(result);
      })
      .catch(() => {
        if (!cancelled) setLayout({ nodes: [], edges: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [graph]);

  // Ajusta la vista cuando llega un layout no vacío.
  useEffect(() => {
    if (layout.nodes.length === 0) return;
    const first = !hasFittedRef.current;
    hasFittedRef.current = true;
    void fitView({ padding: 0.15, duration: first ? 400 : 250 });
  }, [layout, fitView]);

  // Centra el nodo pedido desde Ctrl+K / panel de resumen.
  useEffect(() => {
    if (!focusRequest) return;
    void fitView({
      nodes: [{ id: focusRequest.nodeId } as Node],
      duration: 350,
      padding: 0.4,
    });
  }, [focusRequest, fitView]);

  const [zoomedOut, setZoomedOut] = useState(false);
  const measureLabel = useMemo(() => {
    const context = document.createElement("canvas").getContext("2d");
    if (context) context.font = "500 11px " + getComputedStyle(document.body).fontFamily;
    return (text: string) => context?.measureText(text).width ?? text.length * 8;
  }, []);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  // Resaltado interactivo: seleccionado + vecinos + aristas incidentes;
  // las aristas inactivas quedan detrás de las tarjetas (zIndex) y en grafos
  // densos (>18 aristas) los labels solo aparecen al seleccionar o en hover.
  // Con la vista de salud activa se suman los hallazgos (ciclo > selección/hover
  // > god module) y el resto se atenúa.
  const { displayNodes, displayEdges } = useMemo(() => {
    const hideIdleLabels = zoomedOut || layout.edges.length > 18;

    const healthKindByNode = new Map<string, ArchNodeHealthKind>();
    const cycleEdgeKeys = new Set<string>();
    const godNodeIds = new Set<string>();
    if (healthMode && healthReport) {
      for (const id of healthReport.cycleNodeIds) healthKindByNode.set(id, "cycle");
      for (const id of healthReport.godModuleNodeIds) {
        godNodeIds.add(id);
        if (!healthKindByNode.has(id)) healthKindByNode.set(id, "god-module");
      }
      for (const id of healthReport.orphanNodeIds) {
        if (!healthKindByNode.has(id)) healthKindByNode.set(id, "orphan");
      }
      for (const edge of healthReport.cycleEdges) {
        cycleEdgeKeys.add(`${edge.from}->${edge.to}`);
      }
    }
    const affectedNodeIds = new Set(healthKindByNode.keys());

    const connectedNodeIds = new Set<string>();
    const incidentEdgeIds = new Set<string>();
    if (selectedNodeId) {
      for (const edge of layout.edges) {
        if (edge.source === selectedNodeId || edge.target === selectedNodeId) {
          incidentEdgeIds.add(edge.id);
          connectedNodeIds.add(
            edge.source === selectedNodeId ? edge.target : edge.source,
          );
        }
      }
    }

    const nodes: FlowNode[] = layout.nodes.map((node) => {
      const base: FlowNode = {
        ...node,
        zIndex: node.type === "archNode" ? 10 : -1,
      };
      if (base.type !== "archNode") return base;

      const healthKind = healthKindByNode.get(base.id);
      const withHealth: FlowNode =
        healthKind && base.type === "archNode"
          ? { ...base, data: { ...base.data, healthKind } }
          : base;

      if (!selectedNodeId && !healthMode) return withHealth;
      if (base.id === selectedNodeId) return { ...withHealth, selected: true };
      const emphasized =
        connectedNodeIds.has(base.id) ||
        (healthMode && affectedNodeIds.has(base.id));
      return {
        ...withHealth,
        selected: false,
        style: { ...withHealth.style, opacity: emphasized ? 1 : 0.25 },
      };
    });

    const edges: FlowEdge[] = layout.edges.map((edge) => {
      const hovered = edge.id === hoveredEdgeId;
      const active = incidentEdgeIds.has(edge.id) || hovered;
      const isCycleEdge =
        healthMode &&
        cycleEdgeKeys.has(`${edge.data?.edge.from ?? edge.source}->${edge.data?.edge.to ?? edge.target}`);
      const isGodEdge =
        healthMode && (godNodeIds.has(edge.source) || godNodeIds.has(edge.target));

      let stroke = "#52525b";
      let strokeWidth = 1.5;
      let opacity = hideIdleLabels ? 0.45 : 0.75;
      if (selectedNodeId) {
        stroke = "#3f3f46";
        opacity = 0.15;
      }
      if (healthMode && !isCycleEdge && !active) {
        stroke = isGodEdge ? "#f59e0b" : "#3f3f46";
        strokeWidth = isGodEdge ? 2 : 1.5;
        opacity = isGodEdge ? 0.9 : 0.15;
      }
      if (active) {
        stroke = "#818cf8";
        strokeWidth = selectedNodeId ? 2.5 : 2.2;
        opacity = 1;
      }
      if (isCycleEdge) {
        stroke = "#ef4444";
        strokeWidth = 2.5;
        opacity = 1;
      }

      const showLabel = hovered || (!zoomedOut && (
        isCycleEdge || active || (!hideIdleLabels && !selectedNodeId && (!healthMode || isGodEdge))
      ));

      return {
        ...edge,
        type: "architecture",
        label: showLabel ? edge.label : undefined,
        zIndex: isCycleEdge || active ? 2 : 0,
        animated: isCycleEdge || active,
        style: {
          stroke,
          strokeWidth,
          strokeDasharray: edge.data?.edge.style === "dashed" ? "6 4" : undefined,
          opacity,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: stroke === "#52525b" ? "#52525b" : stroke,
          width: 16,
          height: 16,
        },
        ...(showLabel ? edgeLabelOptions(isCycleEdge || active) : {}),
      };
    });

    const positions = placeEdgeLabels(nodes, edges, hoveredEdgeId, measureLabel);
    for (const edge of edges) {
      if (edge.data) edge.data = { ...edge.data, labelPosition: positions.get(edge.id) };
    }
    return { displayNodes: nodes, displayEdges: edges };
  }, [layout, selectedNodeId, hoveredEdgeId, healthMode, healthReport, zoomedOut, measureLabel]);

  return (
    <ReactFlow
      nodes={displayNodes}
      edges={displayEdges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      zIndexMode="manual"
      onNodeClick={(_, node) => {
        if (node.type === "archNode") onNodeSelect(node.id);
      }}
      onEdgeMouseEnter={(_, edge) => setHoveredEdgeId(edge.id)}
      onEdgeMouseLeave={() => setHoveredEdgeId(null)}
      onPaneClick={() => onNodeSelect(null)}
      onInit={(instance) => {
        if (flowApiRef) flowApiRef.current = instance as unknown as ReactFlowInstance;
      }}
      onMove={(_, viewport) => {
        setZoomedOut(viewport.zoom < 0.65);
        onZoomChange?.(viewport.zoom);
      }}
      fitView
      minZoom={0.1}
      maxZoom={2.5}
      proOptions={{ hideAttribution: true }}
      className="bg-zinc-950"
    >
      <Background
        variant={BackgroundVariant.Dots}
        gap={24}
        size={1}
        color="#27272a"
      />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

export default function ReactFlowCanvas(props: ReactFlowCanvasProps) {
  return (
    <div className="h-full w-full">
      <ReactFlowProvider>
        <FlowCanvasInner {...props} />
      </ReactFlowProvider>
    </div>
  );
}
