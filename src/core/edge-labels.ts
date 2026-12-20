import type { ArchFlowEdge, ArchFlowNode } from './elk-layout';

type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };

// Las tarjetas usan coordenadas relativas al padre. Las etiquetas, al lienzo.
function obstacles(nodes: ArchFlowNode[]): Box[] {
  const parents = new Map(nodes.map(n => [n.id, n.position]));
  return nodes.map(n => {
    if (n.type === 'archGroup') {
      return { ...n.position, width: Number(n.style?.width), height: 42 };
    }
    const parent = n.parentId ? parents.get(n.parentId) : undefined;
    return {
      x: n.position.x + (parent?.x ?? 0), y: n.position.y + (parent?.y ?? 0),
      width: n.width!, height: n.height!,
    };
  });
}

function candidates(points: Point[]): Point[] {
  const segments = points.slice(1).map((b, i) => {
    const a = points[i];
    return { a, b, length: Math.abs(b.x - a.x) + Math.abs(b.y - a.y) };
  }).sort((a, b) => b.length - a.length);
  return [0.5, 0.25, 0.75].flatMap(t => segments.map(({ a, b }) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  })));
}

/** Reservar primero el texto bajo el cursor. Una etiqueta sin sitio queda en el tooltip. */
export function placeEdgeLabels(
  nodes: ArchFlowNode[], edges: ArchFlowEdge[], hoveredId: string | null,
  measure: (label: string) => number,
): Map<string, Point> {
  const boxes = obstacles(nodes);
  const positions = new Map<string, Point>();
  const visible = edges.filter(e => e.label && e.data?.points);
  visible.sort((a, b) => Number(b.id === hoveredId) - Number(a.id === hoveredId));
  for (const edge of visible) {
    const width = measure(String(edge.label)) + 20;
    const height = 28;
    for (const center of candidates(edge.data!.points!)) {
      const x = center.x - width / 2;
      const y = center.y - height / 2;
      if (boxes.some(b => x < b.x + b.width && x + width > b.x && y < b.y + b.height && y + height > b.y)) continue;
      positions.set(edge.id, center);
      boxes.push({ x, y, width, height });
      break;
    }
  }
  return positions;
}
