import { useCallback, useEffect, useRef, useState } from "react";

export interface ViewportState {
  x: number;
  y: number;
  scale: number;
  fitScale: number;
}

const DRAG_THRESHOLD_PX = 4;
const MIN_SCALE = 0.05;
const MAX_SCALE = 8;
const FIT_PADDING = 0.92;

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export interface UseViewportResult {
  viewport: ViewportState;
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Handlers de puntero para el contenedor desplazable. */
  bind: {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => void;
  };
  /** Indica si la última interacción fue un arrastre para ignorar el clic. */
  consumeSuppressClick: () => boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  /** Ajusta la vista a escala legible o mapa completo si overview es true (tecla 0). */
  fit: (overview?: boolean) => void;
  /** Centra y acerca un elemento DOM/SVG concreto dentro del lienzo. */
  focusElement: (el: Element) => void;
  setViewport: React.Dispatch<React.SetStateAction<ViewportState>>;
}

export function useViewport(): UseViewportResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<ViewportState>({
    x: 0,
    y: 0,
    scale: 1,
    fitScale: 1,
  });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const suppressClickRef = useRef(false);
  const dragRef = useRef({
    pointerId: null as number | null,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
    moved: false,
  });
  const pinchRef = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    startDist: number;
    originScale: number;
    originX: number;
    originY: number;
    startMidX: number;
    startMidY: number;
  } | null>(null);

  const consumeSuppressClick = useCallback(() => {
    const suppressed = suppressClickRef.current;
    suppressClickRef.current = false;
    return suppressed;
  }, []);

  const measureContent = useCallback((): { width: number; height: number } | null => {
    const container = containerRef.current;
    if (!container) return null;
    const svg = container.querySelector("svg");
    if (!svg) return null;
    const vb = svg.viewBox?.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      return { width: vb.width, height: vb.height };
    }
    const rect = svg.getBoundingClientRect();
    const scale = viewportRef.current.scale || 1;
    if (rect.width > 0 && rect.height > 0) {
      return { width: rect.width / scale, height: rect.height / scale };
    }
    const w = Number(svg.getAttribute("width"));
    const h = Number(svg.getAttribute("height"));
    if (w > 0 && h > 0) return { width: w, height: h };
    return null;
  }, []);

  const fit = useCallback((overview = false) => {
    const container = containerRef.current;
    const content = measureContent();
    if (!container || !content) return;
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    if (cw <= 0 || ch <= 0 || content.width <= 0 || content.height <= 0) return;
    const fitScale = clampScale(
      Math.min(cw / content.width, ch / content.height) * FIT_PADDING,
    );
    // overview=true shows the full map ("0" shortcut). Otherwise: medium diagrams
    // (fitScale >= 0.55) are shown complete; very large ones start at a readable
    // scale clamped to at least 0.72, anchored to the top.
    const targetScale = overview
      ? fitScale
      : fitScale < 0.55
        ? clampScale(Math.max(fitScale, 0.72))
        : fitScale;
    const scaledW = content.width * targetScale;
    const scaledH = content.height * targetScale;
    setViewport({
      scale: targetScale,
      fitScale,
      x: (cw - scaledW) / 2,
      y: scaledH > ch ? 64 : (ch - scaledH) / 2,
    });
  }, [measureContent]);

  const focusElement = useCallback((el: Element) => {
    const container = containerRef.current;
    if (!container) return;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (cRect.width <= 0 || cRect.height <= 0 || eRect.width <= 0 || eRect.height <= 0) {
      return;
    }
    const cur = viewportRef.current;
    // Convierte el centro del elemento a coordenadas sin transformar del SVG.
    const elemCenterScreenX = eRect.left + eRect.width / 2 - cRect.left;
    const elemCenterScreenY = eRect.top + eRect.height / 2 - cRect.top;
    const contentX = (elemCenterScreenX - cur.x) / cur.scale;
    const contentY = (elemCenterScreenY - cur.y) / cur.scale;

    const targetScale = clampScale(Math.min(1.6, Math.max(cur.scale, 1.15)));
    setViewport((v) => ({
      ...v,
      scale: targetScale,
      x: cRect.width / 2 - contentX * targetScale,
      y: cRect.height / 2 - contentY * targetScale,
    }));
  }, []);

  const zoomAt = useCallback((clientX: number, clientY: number, factor: number) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    setViewport((v) => {
      const newScale = clampScale(v.scale * factor);
      const ratio = newScale / v.scale;
      return {
        ...v,
        scale: newScale,
        x: mx - (mx - v.x) * ratio,
        y: my - (my - v.y) * ratio,
      };
    });
  }, []);

  const zoomIn = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.2);
  }, [zoomAt]);

  const zoomOut = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / 1.2);
  }, [zoomAt]);

  // Bloquea el zoom nativo del WebView (pinch del touchpad / Ctrl+rueda / gesture*)
  // y redirige el gesto al zoom % del lienzo.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const onWheel = (e: WheelEvent) => {
      const insideCanvas = container.contains(e.target as Node | null);
      if (e.ctrlKey || e.metaKey) {
        // Evita el zoom global de la app en WebKitGTK / Chromium.
        e.preventDefault();
        if (insideCanvas) {
          const factor = Math.exp(-e.deltaY * 0.01);
          zoomAt(e.clientX, e.clientY, factor);
        }
        return;
      }
      if (insideCanvas) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0015);
        zoomAt(e.clientX, e.clientY, factor);
      }
    };

    // Eventos gesture* de WebKit (trackpad pinch nativo en WebKitGTK / macOS).
    let lastGestureScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      lastGestureScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const ge = e as Event & { scale?: number; clientX?: number; clientY?: number };
      if (typeof ge.scale !== "number" || ge.scale <= 0) return;
      const factor = ge.scale / lastGestureScale;
      lastGestureScale = ge.scale;
      const rect = container.getBoundingClientRect();
      const cx = typeof ge.clientX === "number" ? ge.clientX : rect.left + rect.width / 2;
      const cy = typeof ge.clientY === "number" ? ge.clientY : rect.top + rect.height / 2;
      zoomAt(cx, cy, factor);
    };
    const onGestureEnd = (e: Event) => {
      e.preventDefault();
      lastGestureScale = 1;
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("gesturestart", onGestureStart, { passive: false });
    window.addEventListener("gesturechange", onGestureChange, { passive: false });
    window.addEventListener("gestureend", onGestureEnd, { passive: false });
    return () => {
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("gesturestart", onGestureStart);
      window.removeEventListener("gesturechange", onGestureChange);
      window.removeEventListener("gestureend", onGestureEnd);
    };
  }, [zoomAt]);

  // Atajos de teclado: +/- zoom, 0 mapa completo.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        fit(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zoomIn, zoomOut, fit]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as Element | null)?.closest?.("button, a, input, select, textarea")) {
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const point = { x: e.clientX, y: e.clientY };
    if (!pinchRef.current) {
      pinchRef.current = {
        pointers: new Map([[e.pointerId, point]]),
        startDist: 0,
        originScale: viewportRef.current.scale,
        originX: viewportRef.current.x,
        originY: viewportRef.current.y,
        startMidX: e.clientX,
        startMidY: e.clientY,
      };
    } else {
      pinchRef.current.pointers.set(e.pointerId, point);
    }
    const pointers = pinchRef.current.pointers;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchRef.current.startDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchRef.current.startMidX = (a.x + b.x) / 2;
      pinchRef.current.startMidY = (a.y + b.y) / 2;
      pinchRef.current.originScale = viewportRef.current.scale;
      pinchRef.current.originX = viewportRef.current.x;
      pinchRef.current.originY = viewportRef.current.y;
      dragRef.current.pointerId = null;
      return;
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: viewportRef.current.x,
      originY: viewportRef.current.y,
      moved: false,
    };
    suppressClickRef.current = false;
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const pinch = pinchRef.current;
    if (pinch) {
      pinch.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch.pointers.size === 2) {
        const [a, b] = [...pinch.pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const container = containerRef.current;
        if (!container || pinch.startDist <= 0) return;
        const rect = container.getBoundingClientRect();
        const newScale = clampScale(pinch.originScale * (dist / pinch.startDist));
        const ratio = newScale / pinch.originScale;
        const localStartMidX = pinch.startMidX - rect.left;
        const localStartMidY = pinch.startMidY - rect.top;
        const localMidX = midX - rect.left;
        const localMidY = midY - rect.top;
        setViewport((v) => ({
          ...v,
          scale: newScale,
          x: localMidX - (localStartMidX - pinch.originX) * ratio,
          y: localMidY - (localStartMidY - pinch.originY) * ratio,
        }));
        return;
      }
    }
    const drag = dragRef.current;
    if (drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    if (!drag.moved) {
      drag.moved = true;
      try {
        containerRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer cannot be captured
      }
    }
    setViewport((v) => ({ ...v, x: drag.originX + dx, y: drag.originY + dy }));
  }, []);

  const endPointer = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const pinch = pinchRef.current;
    if (pinch) {
      pinch.pointers.delete(e.pointerId);
      if (pinch.pointers.size < 2) {
        pinchRef.current = null;
        // Reinicia el arrastre desde el puntero restante para continuidad.
        const remaining = [...pinch.pointers.values()][0];
        if (remaining) {
          dragRef.current = {
            pointerId: [...pinch.pointers.keys()][0],
            startX: remaining.x,
            startY: remaining.y,
            originX: viewportRef.current.x,
            originY: viewportRef.current.y,
            moved: true,
          };
        }
      }
    }
    const drag = dragRef.current;
    if (drag.pointerId === e.pointerId) {
      try {
        if (containerRef.current?.hasPointerCapture(e.pointerId)) {
          containerRef.current.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
      if (drag.moved) suppressClickRef.current = true;
      dragRef.current = {
        pointerId: null,
        startX: 0,
        startY: 0,
        originX: 0,
        originY: 0,
        moved: false,
      };
    }
  }, []);

  return {
    viewport,
    containerRef,
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endPointer,
      onPointerCancel: endPointer,
    },
    consumeSuppressClick,
    zoomIn,
    zoomOut,
    fit,
    focusElement,
    setViewport,
  };
}
