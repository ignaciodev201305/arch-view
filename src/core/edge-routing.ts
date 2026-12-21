import type {
  ElkEdgeSection,
  ElkExtendedEdge,
  ElkNode,
  ElkPoint,
} from 'elkjs/lib/elk.bundled.js';
import type { ArchFlowEdge, ArchFlowNode } from './elk-layout';

/**
 * Enrutado ortogonal de aristas en coordenadas absolutas de React Flow.
 *
 * Estrategia:
 * 1) Si el layout ELK (con `elk-edge-<index>`, routing ORTHOGONAL y jerarquía
 *    INCLUDE_CHILDREN) trae secciones válidas, se convierten sus coordenadas
 *    relativas al contenedor a absolutas, se desplazan con el origen y se
 *    anclan los extremos a los handles (centro inferior → centro superior).
 * 2) La polilínea resultante se valida contra las cajas de las tarjetas ya
 *    corregidas: ortogonal, extremos en los handles y sin cruzar interiores.
 * 3) Si cruza una tarjeta o el layout es inválido, se enruta con un A* sobre
 *    rejilla ortogonal evitando obstáculos. Paralelas, bidireccionales y
 *    bucles se separan con offset de carril. Si tampoco hay ruta, `undefined`.
 */

type Pt = { x: number; y: number };
type Box = { x: number; y: number; w: number; h: number };
type Card = {
  id: string;
  box: Box;
  bottom: Pt;
  top: Pt;
};

const CARD_WIDTH = 230;
const CARD_HEIGHT = 74;
/** Tolerancia para ortogonalidad y extremos (las coords ELK son float). */
const EPS = 0.5;
const POINT_EPS = 0.01; // Umbral de puntos duplicados, distinto de la tolerancia de los handles.
const CLEARANCE = 12;
const STUB = 14;
const LANE_STEP = 12;
const MAX_ASTAR_EXPANSIONS = 80000;

function finiteCoord(value: number | undefined | null): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isFinitePt(p: Pt | undefined | null): p is Pt {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
}

function ptKey(points: Pt[]): string {
  return points.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(';');
}

function lineKey(value: number): string {
  return value.toFixed(2);
}

/** Elimina duplicados consecutivos y puntos intermedios colineales. */
function simplify(points: Pt[]): Pt[] {
  const deduped: Pt[] = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > POINT_EPS) {
      deduped.push({ x: p.x, y: p.y });
    }
  }
  const out: Pt[] = [];
  for (const p of deduped) {
    out.push(p);
    while (out.length >= 3) {
      const a = out[out.length - 3];
      const b = out[out.length - 2];
      const c = out[out.length - 1];
      const vertical = Math.abs(a.x - b.x) <= POINT_EPS && Math.abs(b.x - c.x) <= POINT_EPS;
      const horizontal = Math.abs(a.y - b.y) <= POINT_EPS && Math.abs(b.y - c.y) <= POINT_EPS;
      if (vertical || horizontal) {
        out.splice(out.length - 2, 1);
      } else {
        break;
      }
    }
  }
  return out;
}

/**
 * Inserta codos verticales en los extremos para que la salida por el centro
 * inferior y la entrada por el centro superior sean verticales. No corrige
 * diagonales interiores: esas se rechazan en la validación y caen al fallback.
 */
function orthogonalizeEnds(points: Pt[], srcBottom: Pt, tgtTop: Pt): Pt[] {
  const pts = points.map(p => ({ ...p }));
  if (pts.length > 2) {
    if (Math.abs(pts[1].x - srcBottom.x) > EPS) {
      pts.splice(1, 0, { x: srcBottom.x, y: pts[1].y });
    }
    if (Math.abs(pts[pts.length - 2].x - tgtTop.x) > EPS) {
      pts.splice(pts.length - 1, 0, { x: tgtTop.x, y: pts[pts.length - 2].y });
    }
  }
  return simplify(pts);
}

/** Intersección segmento–interior de caja (borde excluido) mediante slab. */
function segmentHitsBoxInterior(a: Pt, b: Pt, box: Box): boolean {
  const inset = 0.05;
  const minX = box.x + inset;
  const maxX = box.x + box.w - inset;
  const minY = box.y + inset;
  const maxY = box.y + box.h - inset;
  if (maxX <= minX || maxY <= minY) {
    return false;
  }
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) < 1e-12) {
    if (a.x <= minX || a.x >= maxX) return false;
  } else {
    let ta = (minX - a.x) / dx;
    let tb = (maxX - a.x) / dx;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 >= t1) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (a.y <= minY || a.y >= maxY) return false;
  } else {
    let ta = (minY - a.y) / dy;
    let tb = (maxY - a.y) / dy;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 >= t1) return false;
  }
  return t1 - t0 > 1e-9;
}

/**
 * Acepta solo polilíneas ortogonales, con extremos exactos en los handles
 * (salida vertical hacia abajo, entrada vertical desde arriba) y sin que
 * ningún segmento cruce el interior de una caja de tarjeta.
 */
function validateRoute(points: Pt[], src: Card, tgt: Card, boxes: Box[]): boolean {
  if (!points || points.length < 2) return false;
  for (const p of points) {
    if (!isFinitePt(p)) return false;
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (Math.hypot(first.x - src.bottom.x, first.y - src.bottom.y) > EPS) return false;
  if (Math.hypot(last.x - tgt.top.x, last.y - tgt.top.y) > EPS) return false;
  for (let i = 0; i + 1 < points.length; i += 1) {
    const dx = points[i + 1].x - points[i].x;
    const dy = points[i + 1].y - points[i].y;
    if (Math.abs(dx) > EPS && Math.abs(dy) > EPS) return false;
    if (Math.hypot(dx, dy) <= POINT_EPS) return false;
  }
  const firstDx = points[1].x - first.x;
  const firstDy = points[1].y - first.y;
  if (Math.abs(firstDx) > EPS || firstDy <= 0) return false;
  const lastDx = last.x - points[points.length - 2].x;
  const lastDy = last.y - points[points.length - 2].y;
  if (Math.abs(lastDx) > EPS || lastDy <= 0) return false;
  for (let i = 0; i + 1 < points.length; i += 1) {
    for (const box of boxes) {
      if (segmentHitsBoxInterior(points[i], points[i + 1], box)) return false;
    }
  }
  return true;
}

/**
 * Tarjetas (hojas) con posición absoluta resuelta sumando la cadena de
 * padres. Los grupos (`archGroup` o padres de otros nodos) no son tarjetas:
 * sus IDs son opacos (`group:...` o el id original) y no se asume formato.
 */
function buildCards(nodes: ArchFlowNode[]): Map<string, Card> {
  const byId = new Map<string, ArchFlowNode>();
  for (const node of nodes ?? []) {
    if (node && typeof node.id === 'string') {
      byId.set(node.id, node);
    }
  }
  const parentIds = new Set<string>();
  for (const node of byId.values()) {
    if (node.parentId) parentIds.add(node.parentId);
  }
  const absCache = new Map<string, Pt>();
  const absPos = (start: ArchFlowNode): Pt => {
    const cached = absCache.get(start.id);
    if (cached) return cached;
    const chain: ArchFlowNode[] = [];
    const seen = new Set<string>();
    let base: Pt = { x: 0, y: 0 };
    let current: ArchFlowNode | undefined = start;
    while (current && !seen.has(current.id)) {
      const hit = absCache.get(current.id);
      if (hit) {
        base = hit;
        break;
      }
      seen.add(current.id);
      chain.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    let acc: Pt = { ...base };
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      acc = {
        x: acc.x + finiteCoord(node.position?.x),
        y: acc.y + finiteCoord(node.position?.y),
      };
      absCache.set(node.id, { ...acc });
    }
    return absCache.get(start.id) ?? { x: 0, y: 0 };
  };

  const cards = new Map<string, Card>();
  for (const node of byId.values()) {
    const isGroup = node.type === 'archGroup' || parentIds.has(node.id);
    if (isGroup) continue;
    const abs = absPos(node);
    const w =
      typeof node.width === 'number' && node.width > 0 ? node.width : CARD_WIDTH;
    const h =
      typeof node.height === 'number' && node.height > 0 ? node.height : CARD_HEIGHT;
    const box: Box = { x: abs.x, y: abs.y, w, h };
    cards.set(node.id, {
      id: node.id,
      box,
      bottom: { x: abs.x + w / 2, y: abs.y + h },
      top: { x: abs.x + w / 2, y: abs.y },
    });
  }
  return cards;
}

type ElkEdgeEntry = { edge: ElkExtendedEdge; ox: number; oy: number };

/**
 * Recupera las aristas ELK por id (`elk-edge-<index>`) con el origen absoluto
 * de su contenedor. En la salida de elkjs las secciones son relativas al
 * nodo contenedor (`edge.container`), aunque la arista cuelgue de la raíz.
 */
function collectElkEdges(
  layout: ElkNode | undefined | null
): Map<string, ElkEdgeEntry> {
  const result = new Map<string, ElkEdgeEntry>();
  if (!layout || typeof layout !== 'object') return result;
  const absById = new Map<string, Pt>();
  const walkAbs = (node: ElkNode, parentX: number, parentY: number): void => {
    const ax = parentX + finiteCoord(node.x);
    const ay = parentY + finiteCoord(node.y);
    if (node.id) absById.set(node.id, { x: ax, y: ay });
    for (const child of node.children ?? []) {
      walkAbs(child, ax, ay);
    }
  };
  walkAbs(layout, 0, 0);
  const walk = (node: ElkNode): void => {
    const own = absById.get(node.id) ?? { x: 0, y: 0 };
    for (const edge of node.edges ?? []) {
      if (!edge?.id || result.has(edge.id)) continue;
      const origin = absById.get(edge.container ?? node.id) ?? own;
      result.set(edge.id, { edge, ox: origin.x, oy: origin.y });
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  walk(layout);
  return result;
}

/** Ordena las secciones siguiendo incoming/outgoingSections si forman cadena. */
function orderSections(sections: ElkEdgeSection[]): ElkEdgeSection[] {
  if (sections.length <= 1) return sections;
  const byId = new Map(sections.map(s => [s.id, s]));
  const hasIncoming = new Set<string>();
  for (const s of sections) {
    for (const id of s.incomingSections ?? []) hasIncoming.add(id);
  }
  const start = sections.find(s => !hasIncoming.has(s.id));
  if (!start) return sections;
  const ordered: ElkEdgeSection[] = [];
  const visited = new Set<string>();
  let current: ElkEdgeSection | undefined = start;
  while (current && !visited.has(current.id) && byId.has(current.id)) {
    ordered.push(current);
    visited.add(current.id);
    const nextId: string | undefined = current.outgoingSections?.[0];
    current = nextId ? byId.get(nextId) : undefined;
  }
  return ordered.length === sections.length ? ordered : sections;
}

/** Puntos absolutos (layout) de una arista ELK: start + bends + end por sección. */
function extractRawPoints(entry: ElkEdgeEntry): Pt[] | undefined {
  const sections = entry.edge.sections;
  if (!sections || sections.length === 0) return undefined;
  const points: Pt[] = [];
  for (const section of orderSections(sections)) {
    const raw: Array<ElkPoint | undefined> = [
      section.startPoint,
      ...(section.bendPoints ?? []),
      section.endPoint,
    ];
    for (const p of raw) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return undefined;
      const pt = { x: p.x + entry.ox, y: p.y + entry.oy };
      const last = points[points.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) > POINT_EPS) {
        points.push(pt);
      }
    }
  }
  return points.length >= 2 ? points : undefined;
}

/**
 * Adapta la forma ELK a los handles corregidos: los puntos interiores se
 * desplazan con el delta del origen (así una corrección del grupo mueve todo
 * el trazado) y los extremos se fijan a los centros de las tarjetas.
 */
function adaptElkRoute(raw: Pt[], src: Card, tgt: Card): Pt[] {
  const deltaX = src.bottom.x - raw[0].x;
  const deltaY = src.bottom.y - raw[0].y;
  const interiors = raw
    .slice(1, -1)
    .map(p => ({ x: p.x + deltaX, y: p.y + deltaY }));
  return orthogonalizeEnds([src.bottom, ...interiors, tgt.top], src.bottom, tgt.top);
}

/**
 * Desplaza los puntos interiores horizontalmente para separar paralelas y
 * bidireccionales que comparten handles. Sin interiores (recta entre
 * tarjetas alineadas) sintetiza un escalón ortogonal con stub vertical.
 */
function offsetRoute(points: Pt[], offset: number, src: Card, tgt: Card): Pt[] {
  if (offset === 0) return points;
  if (points.length <= 2) {
    const dy = Math.abs(tgt.top.y - src.bottom.y);
    const stub = Math.max(6, Math.min(18, dy / 4 || 6));
    const laneX = src.bottom.x + offset;
    return orthogonalizeEnds(
      [
        src.bottom,
        { x: src.bottom.x, y: src.bottom.y + stub },
        { x: laneX, y: src.bottom.y + stub },
        { x: laneX, y: tgt.top.y - stub },
        { x: tgt.top.x, y: tgt.top.y - stub },
        tgt.top,
      ],
      src.bottom,
      tgt.top
    );
  }
  const interiors = points
    .slice(1, -1)
    .map(p => ({ x: p.x + offset, y: p.y }));
  return orthogonalizeEnds(
    [points[0], ...interiors, points[points.length - 1]],
    src.bottom,
    tgt.top
  );
}

/** Segmentos ya enrutados, indexados por línea (y para horizontales, x para verticales). */
type PriorLines = {
  h: Map<string, Array<[number, number]>>;
  v: Map<string, Array<[number, number]>>;
};

function addPrior(prior: PriorLines, points: Pt[]): void {
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (Math.abs(a.y - b.y) <= EPS) {
      const key = lineKey(a.y);
      const list = prior.h.get(key) ?? [];
      list.push([Math.min(a.x, b.x), Math.max(a.x, b.x)]);
      prior.h.set(key, list);
    } else if (Math.abs(a.x - b.x) <= EPS) {
      const key = lineKey(a.x);
      const list = prior.v.get(key) ?? [];
      list.push([Math.min(a.y, b.y), Math.max(a.y, b.y)]);
      prior.v.set(key, list);
    }
  }
}

/** True si el paso solapa colinealmente un segmento ya enrutado. */
function stepPenalized(prior: PriorLines, a: Pt, b: Pt): boolean {
  if (Math.abs(a.y - b.y) <= EPS) {
    const list = prior.h.get(lineKey(a.y));
    if (!list) return false;
    const lo = Math.min(a.x, b.x);
    const hi = Math.max(a.x, b.x);
    return list.some(([x1, x2]) => Math.min(hi, x2) - Math.max(lo, x1) > EPS);
  }
  if (Math.abs(a.x - b.x) <= EPS) {
    const list = prior.v.get(lineKey(a.x));
    if (!list) return false;
    const lo = Math.min(a.y, b.y);
    const hi = Math.max(a.y, b.y);
    return list.some(([y1, y2]) => Math.min(hi, y2) - Math.max(lo, y1) > EPS);
  }
  return false;
}

/**
 * Fallback ortogonal: A* sobre rejilla de coordenadas comprimidas (líneas de
 * canal alrededor de cada caja y centrales de las tarjetas). El primer paso
 * solo puede bajar desde el centro inferior y la entrada al destino solo
 * desde arriba, así que también resuelve bucles (origen = destino).
 * Reutilizar segmentos ya enrutados se penaliza para separar paralelas.
 */
function astarRoute(
  src: Card,
  tgt: Card,
  boxes: Box[],
  prior: PriorLines,
  laneOffset: number
): Pt[] | undefined {
  if (boxes.length === 0) return undefined;
  const xsSet = new Set<number>();
  const ysSet = new Set<number>();
  xsSet.add(src.bottom.x);
  xsSet.add(tgt.top.x);
  if (laneOffset !== 0) {
    xsSet.add(src.bottom.x + laneOffset);
    xsSet.add(tgt.top.x + laneOffset);
  }
  ysSet.add(src.bottom.y);
  ysSet.add(tgt.top.y);
  ysSet.add(src.bottom.y + STUB);
  ysSet.add(tgt.top.y - STUB);
  if (laneOffset !== 0) {
    ysSet.add(src.bottom.y + STUB + laneOffset);
    ysSet.add(tgt.top.y - STUB + laneOffset);
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
    xsSet.add(box.x - CLEARANCE);
    xsSet.add(box.x + box.w + CLEARANCE);
    xsSet.add(box.x + box.w / 2);
    ysSet.add(box.y - CLEARANCE);
    ysSet.add(box.y + box.h + CLEARANCE);
    ysSet.add(box.y + box.h / 2);
  }
  xsSet.add(minX - CLEARANCE - STUB);
  xsSet.add(maxX + CLEARANCE + STUB);
  ysSet.add(minY - CLEARANCE - STUB);
  ysSet.add(maxY + CLEARANCE + STUB);

  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
  const nx = xs.length;
  const ny = ys.length;
  if (nx < 2 || ny < 2) return undefined;
  const findIdx = (vals: number[], v: number) =>
    vals.findIndex(val => Math.abs(val - v) <= 1e-9);
  const startXi = findIdx(xs, src.bottom.x);
  const startYi = findIdx(ys, src.bottom.y);
  const goalXi = findIdx(xs, tgt.top.x);
  const goalYi = findIdx(ys, tgt.top.y);
  if (startXi < 0 || startYi < 0 || goalXi < 0 || goalYi < 0) return undefined;

  const hBlocked = new Int8Array(ny * (nx - 1)).fill(-1);
  const vBlocked = new Int8Array((ny - 1) * nx).fill(-1);
  const isHBlocked = (yi: number, xi: number): boolean => {
    const key = yi * (nx - 1) + xi;
    let v = hBlocked[key];
    if (v === -1) {
      const a = { x: xs[xi], y: ys[yi] };
      const b = { x: xs[xi + 1], y: ys[yi] };
      v = boxes.some(box => segmentHitsBoxInterior(a, b, box)) ? 1 : 0;
      hBlocked[key] = v;
    }
    return v === 1;
  };
  const isVBlocked = (yi: number, xi: number): boolean => {
    const key = yi * nx + xi;
    let v = vBlocked[key];
    if (v === -1) {
      const a = { x: xs[xi], y: ys[yi] };
      const b = { x: xs[xi], y: ys[yi + 1] };
      v = boxes.some(box => segmentHitsBoxInterior(a, b, box)) ? 1 : 0;
      vBlocked[key] = v;
    }
    return v === 1;
  };

  const total = nx * ny;
  const gScore = new Float64Array(total).fill(Infinity);
  const cameFrom = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const startIdx = startYi * nx + startXi;
  const goalIdx = goalYi * nx + goalXi;
  const heuristic = (xi: number, yi: number) =>
    Math.abs(xs[xi] - tgt.top.x) + Math.abs(ys[yi] - tgt.top.y);

  // Heap binario mínimo por f-score.
  const heapF: number[] = [];
  const heapI: number[] = [];
  const heapPush = (f: number, idx: number): void => {
    heapF.push(f);
    heapI.push(idx);
    let i = heapF.length - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (heapF[parent] <= heapF[i]) break;
      [heapF[parent], heapF[i]] = [heapF[i], heapF[parent]];
      [heapI[parent], heapI[i]] = [heapI[i], heapI[parent]];
      i = parent;
    }
  };
  const heapPop = (): number => {
    const top = heapI[0];
    const lastF = heapF.pop() as number;
    const lastI = heapI.pop() as number;
    if (heapF.length > 0) {
      heapF[0] = lastF;
      heapI[0] = lastI;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heapF.length && heapF[left] < heapF[smallest]) smallest = left;
        if (right < heapF.length && heapF[right] < heapF[smallest]) smallest = right;
        if (smallest === i) break;
        [heapF[smallest], heapF[i]] = [heapF[i], heapF[smallest]];
        [heapI[smallest], heapI[i]] = [heapI[i], heapI[smallest]];
        i = smallest;
      }
    }
    return top;
  };

  gScore[startIdx] = 0;
  heapPush(heuristic(startXi, startYi), startIdx);
  const dirs: Array<[number, number]> = [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ];
  let expansions = 0;
  let found = false;
  while (heapF.length > 0) {
    const current = heapPop();
    if (closed[current]) continue;
    closed[current] = 1;
    if (current === goalIdx) {
      found = true;
      break;
    }
    expansions += 1;
    if (expansions > MAX_ASTAR_EXPANSIONS) return undefined;
    const curXi = current % nx;
    const curYi = Math.floor(current / nx);
    const curPt = { x: xs[curXi], y: ys[curYi] };
    for (const [dxi, dyi] of dirs) {
      if (current === startIdx && !(dxi === 0 && dyi === 1)) continue;
      const nXi = curXi + dxi;
      const nYi = curYi + dyi;
      if (nXi < 0 || nXi >= nx || nYi < 0 || nYi >= ny) continue;
      const nIdx = nYi * nx + nXi;
      if (closed[nIdx]) continue;
      if (nIdx === goalIdx && !(curXi === goalXi && curYi === goalYi - 1)) continue;
      const blocked =
        dxi !== 0
          ? isHBlocked(curYi, Math.min(curXi, nXi))
          : isVBlocked(Math.min(curYi, nYi), curXi);
      if (blocked) continue;
      const nPt = { x: xs[nXi], y: ys[nYi] };
      const stepLen = Math.hypot(nPt.x - curPt.x, nPt.y - curPt.y);
      const cost = stepPenalized(prior, curPt, nPt) ? stepLen * 3 + 40 : stepLen;
      const tentative = gScore[current] + cost;
      if (tentative < gScore[nIdx]) {
        gScore[nIdx] = tentative;
        cameFrom[nIdx] = current;
        heapPush(tentative + heuristic(nXi, nYi), nIdx);
      }
    }
  }
  if (!found) return undefined;

  const path: Pt[] = [];
  let cursor: number | undefined = goalIdx;
  while (cursor !== undefined && cursor >= 0) {
    path.push({ x: xs[cursor % nx], y: ys[Math.floor(cursor / nx)] });
    if (cursor === startIdx) break;
    cursor = cameFrom[cursor] >= 0 ? cameFrom[cursor] : undefined;
  }
  // La rejilla agrupa coordenadas casi idénticas. Verificar el índice de
  // origen y restaurar los handles exactos, sin comparar floats por igualdad.
  if (path.length < 2 || cursor !== startIdx) return undefined;
  path[0] = tgt.top;
  path[path.length - 1] = src.bottom;
  path.reverse();
  return simplify(path);
}

function pairKey(a: string, b: string): string {
  return a <= b ? `${a}\0${b}` : `${b}\0${a}`;
}

/**
 * Calcula una polilínea ortogonal por arista, en coordenadas absolutas de
 * React Flow, desde el centro inferior de la tarjeta origen hasta el centro
 * superior de la tarjeta destino. El resultado está alineado por índice con
 * `edges`: `undefined` cuando no hay ruta válida (el padre usa smoothstep).
 * Intentos por arista: sección ELK con offset de carril si hay paralelas o
 * bidireccionales, sección ELK sin offset y, por último, A* evitando cajas.
 */
export function routeEdges(
  layout: ElkNode,
  nodes: ArchFlowNode[],
  edges: ArchFlowEdge[]
): Array<Array<{ x: number; y: number }> | undefined> {
  const edgeList = Array.isArray(edges) ? edges : [];
  const results: Array<Pt[] | undefined> = edgeList.map(() => undefined);
  if (edgeList.length === 0) return results;

  const cards = buildCards(Array.isArray(nodes) ? nodes : []);
  const boxes = [...cards.values()].map(card => card.box);
  const elkEdges = collectElkEdges(layout);

  type Resolved = { src: Card; tgt: Card; srcId: string; tgtId: string };
  const resolved: Array<Resolved | undefined> = edgeList.map(edge => {
    const srcId = edge?.source || edge?.data?.edge?.from;
    const tgtId = edge?.target || edge?.data?.edge?.to;
    if (!srcId || !tgtId) return undefined;
    const src = cards.get(srcId);
    const tgt = cards.get(tgtId);
    if (!src || !tgt) return undefined;
    return { src, tgt, srcId, tgtId };
  });

  const groupCounts = new Map<string, number>();
  for (const r of resolved) {
    if (!r) continue;
    const key = pairKey(r.srcId, r.tgtId);
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }
  const groupCursor = new Map<string, number>();
  const laneOffsetOf = (r: Resolved): number => {
    const key = pairKey(r.srcId, r.tgtId);
    const count = groupCounts.get(key) ?? 1;
    const index = groupCursor.get(key) ?? 0;
    groupCursor.set(key, index + 1);
    return count > 1 ? (index - (count - 1) / 2) * LANE_STEP : 0;
  };

  const prior: PriorLines = { h: new Map(), v: new Map() };
  const groupRouteKeys = new Map<string, Set<string>>();

  for (let i = 0; i < edgeList.length; i += 1) {
    const r = resolved[i];
    if (!r) continue;
    const offset = laneOffsetOf(r);
    const gkey = pairKey(r.srcId, r.tgtId);
    const seen = groupRouteKeys.get(gkey) ?? new Set<string>();
    const accepts = (pts: Pt[] | undefined): pts is Pt[] =>
      !!pts && validateRoute(pts, r.src, r.tgt, boxes);

    let elkPlain: Pt[] | undefined;
    const entry = elkEdges.get(`elk-edge-${i}`);
    if (entry) {
      const sourcesOk =
        !entry.edge.sources?.length || entry.edge.sources.includes(r.srcId);
      const targetsOk =
        !entry.edge.targets?.length || entry.edge.targets.includes(r.tgtId);
      if (sourcesOk && targetsOk) {
        const raw = extractRawPoints(entry);
        if (raw) elkPlain = adaptElkRoute(raw, r.src, r.tgt);
      }
    }
    const elkOffset =
      elkPlain && offset !== 0 ? offsetRoute(elkPlain, offset, r.src, r.tgt) : undefined;

    let chosen: Pt[] | undefined;
    for (const candidate of [elkOffset, elkPlain]) {
      if (accepts(candidate) && !seen.has(ptKey(candidate))) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      const fallback = astarRoute(r.src, r.tgt, boxes, prior, offset);
      if (accepts(fallback)) {
        chosen = fallback;
      } else if (accepts(elkPlain)) {
        chosen = elkPlain;
      } else if (accepts(elkOffset)) {
        chosen = elkOffset;
      }
    }

    if (chosen) {
      results[i] = chosen;
      seen.add(ptKey(chosen));
      groupRouteKeys.set(gkey, seen);
      addPrior(prior, chosen);
    }
  }

  return results;
}
