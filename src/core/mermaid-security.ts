import DOMPurify from 'dompurify';

/**
 * Configuración común de sanitización SVG
 */
const SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  ALLOWED_TAGS: [
    'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'tref', 'textPath', 'defs', 'marker', 'clipPath', 'mask',
    'pattern', 'linearGradient', 'radialGradient', 'stop', 'filter', 'feGaussianBlur',
    'feOffset', 'feBlend', 'feMerge', 'feMergeNode', 'feColorMatrix', 'feComponentTransfer',
    'feFuncR', 'feFuncG', 'feFuncB', 'feFuncA', 'title', 'desc', 'metadata', 'style',
    'use', 'symbol', 'view', 'switch',
  ],
  ALLOWED_ATTR: [
    'xmlns', 'version', 'width', 'height', 'viewBox', 'preserveAspectRatio',
    'id', 'class', 'style', 'transform', 'fill', 'stroke', 'stroke-width',
    'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-opacity',
    'fill-opacity', 'opacity', 'font-family', 'font-size', 'font-weight',
    'font-style', 'text-anchor', 'dominant-baseline', 'alignment-baseline',
    'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
    'points', 'd', 'pathLength', 'vector-effect', 'marker-start', 'marker-mid',
    'marker-end', 'clip-path', 'mask', 'filter', 'gradientTransform',
    'gradientUnits', 'spreadMethod', 'offset', 'stop-color', 'stop-opacity',
    'href', 'xlink:href', 'role', 'aria-label', 'aria-describedby',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'video', 'audio', 'source', 'track'],
  FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  KEEP_CONTENT: false,
  RETURN_DOM: false,
  RETURN_DOM_FRAGMENT: false,
  RETURN_TRUSTED_TYPE: false,
};

/**
 * Sanitización básica de SVG para entornos sin DOM (ej. tests en Node)
 */
function basicSvgSanitize(svg: string): string {
  return svg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/\s(on\w+)\s*=\s*["'][^"']*["']/gi, '')
    .replace(/javascript:/gi, 'blocked:')
    .replace(/(href|src)\s*=\s*["']data:[^"']*["']/gi, '$1="blocked:"')
    .replace(/<(iframe|object|embed|video|audio|source|track)\b[^>]*>/gi, '')
    .replace(/<\/(iframe|object|embed|video|audio|source|track)>/gi, '');
}

/**
 * Sanitiza SVG generado por Mermaid para prevenir XSS.
 * En navegador/WebView usa DOMPurify directamente; en Node cae a sanitización básica.
 */
export function sanitizeMermaidSvg(svg: string): string {
  if (typeof window !== 'undefined' && DOMPurify.isSupported) {
    return String(DOMPurify.sanitize(svg, SANITIZE_CONFIG));
  }
  return basicSvgSanitize(svg);
}

export function sanitizeMermaidSvgBrowser(svg: string): string {
  return sanitizeMermaidSvg(svg);
}