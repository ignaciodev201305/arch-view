import { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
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
} from "../core";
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

function ArchComponentNode({ data, selected }: NodeProps<ComponentNode>) {
  const color = data.colorIndex >= 0 ? accentFor(data.colorIndex) : "#a1a1aa";
  const Icon = SHAPE_ICONS[data.node.shape] ?? Box;
  return (
    <div
      className="h-full w-full rounded-lg border bg-zinc-900/95 transition-colors duration-150 hover:bg-zinc-900"
      style={{
        borderColor: selected ? "#6366f1" : `${color}66`,
        boxShadow: selected
          ? "0 0 0 2px rgba(99, 102, 241, 0.45), 0 8px 24px rgba(0, 0, 0, 0.45)"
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
          style={{ backgroundColor: `${color}1f`, color }}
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
}

function FlowCanvasInner({
  graph,
  selectedNodeId,
  focusRequest,
  onNodeSelect,
  flowApiRef,
  onZoomChange,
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

  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  // Resaltado interactivo: seleccionado + vecinos + aristas incidentes;
  // las aristas inactivas quedan detrás de las tarjetas (zIndex) y en grafos
  // densos (>18 aristas) los labels solo aparecen al seleccionar o en hover.
  const { displayNodes, displayEdges } = useMemo(() => {
    const hideIdleLabels = layout.edges.length > 18;
    const withNodeZ = (node: FlowNode): FlowNode => ({
      ...node,
      zIndex: node.type === "archNode" ? 10 : -1,
    });

    if (!selectedNodeId) {
      return {
        displayNodes: layout.nodes.map(withNodeZ),
        displayEdges: layout.edges.map((edge) => {
          const hovered = edge.id === hoveredEdgeId;
          const showLabel = !hideIdleLabels || hovered;
          return {
            ...edge,
            label: showLabel ? edge.label : undefined,
            zIndex: hovered ? 20 : 0,
            animated: hovered,
            style: {
              stroke: hovered ? "#818cf8" : "#52525b",
              strokeWidth: hovered ? 2.2 : 1.5,
              strokeDasharray: edge.data?.edge.style === "dashed" ? "6 4" : undefined,
              opacity: hovered ? 1 : hideIdleLabels ? 0.45 : 0.75,
            },
            markerEnd: {
              type: MarkerType.ArrowClosed,
              color: hovered ? "#818cf8" : "#52525b",
              width: 16,
              height: 16,
            },
            ...(showLabel ? edgeLabelOptions(hovered) : {}),
          };
        }),
      };
    }

    const connectedNodeIds = new Set<string>();
    const incidentEdgeIds = new Set<string>();
    for (const edge of layout.edges) {
      if (edge.source === selectedNodeId || edge.target === selectedNodeId) {
        incidentEdgeIds.add(edge.id);
        connectedNodeIds.add(
          edge.source === selectedNodeId ? edge.target : edge.source,
        );
      }
    }

    const nodes: FlowNode[] = layout.nodes.map((node) => {
      const base = withNodeZ(node);
      if (base.type !== "archNode") return base;
      if (base.id === selectedNodeId) return { ...base, selected: true };
      if (connectedNodeIds.has(base.id)) {
        return { ...base, selected: false, style: { ...base.style, opacity: 1 } };
      }
      return { ...base, selected: false, style: { ...base.style, opacity: 0.25 } };
    });

    const edges: FlowEdge[] = layout.edges.map((edge) => {
      const incident = incidentEdgeIds.has(edge.id);
      const hovered = edge.id === hoveredEdgeId;
      const active = incident || hovered;
      return {
        ...edge,
        label: active ? edge.label : undefined,
        zIndex: active ? 20 : 0,
        animated: active,
        style: {
          stroke: active ? "#818cf8" : "#3f3f46",
          strokeWidth: active ? 2.5 : 1.5,
          strokeDasharray: edge.data?.edge.style === "dashed" ? "6 4" : undefined,
          opacity: active ? 1 : 0.15,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: active ? "#818cf8" : "#52525b",
          width: 16,
          height: 16,
        },
        ...(active ? edgeLabelOptions(true) : {}),
      };
    });

    return { displayNodes: nodes, displayEdges: edges };
  }, [layout, selectedNodeId, hoveredEdgeId]);

  return (
    <ReactFlow
      nodes={displayNodes}
      edges={displayEdges}
      nodeTypes={nodeTypes}
      onNodeClick={(_, node) => onNodeSelect(node.id)}
      onEdgeMouseEnter={(_, edge) => setHoveredEdgeId(edge.id)}
      onEdgeMouseLeave={() => setHoveredEdgeId(null)}
      onPaneClick={() => onNodeSelect(null)}
      onInit={(instance) => {
        if (flowApiRef) flowApiRef.current = instance as unknown as ReactFlowInstance;
      }}
      onMove={(_, viewport) => onZoomChange?.(viewport.zoom)}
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
