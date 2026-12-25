import type { ArchitectureGraph, DiagramNode, DiagramEdge } from '../types';

/**
 * Sanitiza un identificador para uso en Mermaid: allowlist estricto [a-zA-Z0-9_],
 * debe comenzar con letra y nunca puede quedar vacío. Previene inyección de
 * directivas Mermaid (%%{init}%%, saltos de línea, rompedores de comillas, etc.)
 * a través de IDs crudos de nodos, grupos o edges.
 */
export function sanitizeMermaidId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_]/g, '_');
  if (sanitized.length === 0) return 'n_unnamed';
  return /^[a-zA-Z]/.test(sanitized) ? sanitized : `n_${sanitized}`;
}

/**
 * Sanitiza labels para cadenas entre comillas dobles en Mermaid con htmlLabels: false.
 * Con htmlLabels: false, Mermaid no decodifica entidades HTML (como &#40;), por lo que
 * los paréntesis/corchetes dentro de "..." se mantienen literales y solo se reemplazan
 * los caracteres que rompen el lexer de comillas dobles.
 */
function escapeMermaidLabel(label: string): string {
  return label
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, "'")
    .replace(/`/g, "'")
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Basename de un path, truncado a 26 caracteres si es muy largo.
 */
function fileBasename(path: string): string {
  const name = path.split('/').pop() || path;
  return name.length > 26 ? `${name.slice(0, 23)}...` : name;
}

function createIdResolver() {
  const rawToSafe = new Map<string, string>();
  const used = new Set<string>();
  return (rawId: string): string => {
    const existing = rawToSafe.get(rawId);
    if (existing !== undefined) return existing;
    const base = sanitizeMermaidId(rawId);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    rawToSafe.set(rawId, candidate);
    used.add(candidate);
    return candidate;
  };
}

/**
 * Genera la definición de un nodo según su shape.
 * Si el nodo tiene path, añade una segunda línea con el basename del archivo
 * (con htmlLabels: false Mermaid renderiza el salto de línea real como línea nueva).
 */
function compileNode(node: DiagramNode, resolveNodeId: (id: string) => string): string {
  const id = `node_${resolveNodeId(node.id)}`;
  let label = escapeMermaidLabel(node.label);
  if (node.path) {
    label = `${label}\n${escapeMermaidLabel(fileBasename(node.path))}`;
  }

  switch (node.shape) {
    case 'box':
      return `  ${id}["${label}"]`;
    case 'database':
      return `  ${id}[("${label}")]`;
    case 'queue':
      return `  ${id}[["${label}"]]`;
    case 'document':
      return `  ${id}[/"${label}"/]`;
    case 'circle':
      return `  ${id}(("${label}"))`;
    case 'hexagon':
      return `  ${id}{{"${label}"}}`;
    default:
      return `  ${id}["${label}"]`;
  }
}

/**
 * Genera la definición de un edge
 */
function compileEdge(edge: DiagramEdge, resolveNodeId: (id: string) => string): string {
  const fromId = `node_${resolveNodeId(edge.from)}`;
  const toId = `node_${resolveNodeId(edge.to)}`;
  const label = edge.label ? `|"${escapeMermaidLabel(edge.label)}"|` : '';
  const style = edge.style === 'dashed' ? '-.->' : '-->';
  return `  ${fromId} ${style} ${label} ${toId}`;
}

/**
 * Genera definiciones de clase CSS para tonos por grupo
 */
function compileClassDefs(groups: Array<{ id: string; label: string }>): string[] {
  const tones = [
    'tone0', 'tone1', 'tone2', 'tone3', 'tone4', 'tone5',
    'tone6', 'tone7', 'tone8', 'tone9',
  ];

  const classDefs: string[] = [];
  const toneColors = [
    { fill: '#1e3a5f', stroke: '#3b82f6', color: '#e0e7ff' },   // tone0 - azul oscuro
    { fill: '#14532d', stroke: '#22c55e', color: '#dcfce7' },   // tone1 - verde
    { fill: '#7c2d12', stroke: '#f97316', color: '#ffedd5' },   // tone2 - naranja
    { fill: '#4c1d95', stroke: '#a855f7', color: '#f3e8ff' },   // tone3 - púrpura
    { fill: '#831843', stroke: '#ec4899', color: '#fce7f3' },   // tone4 - rosa
    { fill: '#134e4a', stroke: '#14b8a6', color: '#ccfbf1' },   // tone5 - teal
    { fill: '#3f3f3f', stroke: '#a3a3a3', color: '#f5f5f5' },   // tone6 - gris
    { fill: '#7f1d1d', stroke: '#ef4444', color: '#fef2f2' },   // tone7 - rojo
    { fill: '#713f12', stroke: '#eab308', color: '#fef9c3' },   // tone8 - ámbar
    { fill: '#0c4a6e', stroke: '#06b6d4', color: '#cffafe' },   // tone9 - cyan
  ];

  for (let i = 0; i < groups.length; i++) {
    const tone = tones[i % tones.length];
    const colors = toneColors[i % toneColors.length];
    classDefs.push(
      `  classDef ${tone} fill:${colors.fill},stroke:${colors.stroke},color:${colors.color},stroke-width:2px;`
    );
  }

  return classDefs;
}

/**
 * Compila el grafo arquitectónico a Mermaid flowchart TD
 */
export function compileGraphToMermaid(graph: ArchitectureGraph): string {
  const lines: string[] = [];
  const resolveGroupId = createIdResolver();
  const resolveNodeId = createIdResolver();

  // Header
  lines.push('flowchart TD');
  lines.push('');

  // Subgraphs (grupos)
  const groupMap = new Map<string, { id: string; label: string }>();
  for (const group of graph.groups) {
    groupMap.set(group.id, group);
    resolveGroupId(group.id);
  }

  // Agrupar nodos por groupId
  const nodesByGroup = new Map<string | null, DiagramNode[]>();
  for (const node of graph.nodes) {
    resolveNodeId(node.id);
    const key = node.groupId;
    const arr = nodesByGroup.get(key) || [];
    arr.push(node);
    nodesByGroup.set(key, arr);
  }

  // Emitir subgraphs
  for (const [groupId, nodes] of nodesByGroup.entries()) {
    if (groupId && groupMap.has(groupId)) {
      const group = groupMap.get(groupId)!;
      const subgraphId = `group_${resolveGroupId(group.id)}`;
      const subgraphLabel = escapeMermaidLabel(group.label);
      lines.push(`  subgraph ${subgraphId}["${subgraphLabel}"]`);
      lines.push(`    direction TB`);
      for (const node of nodes) {
        lines.push(`    ${compileNode(node, resolveNodeId)}`);
      }
      lines.push('  end');
      lines.push('');
    } else {
      // Nodos sin grupo (o grupo inexistente - ya validado)
      for (const node of nodes) {
        lines.push(`  ${compileNode(node, resolveNodeId)}`);
      }
      lines.push('');
    }
  }

  // Edges
  for (const edge of graph.edges) {
    lines.push(`  ${compileEdge(edge, resolveNodeId)}`);
  }
  lines.push('');

  // Class assignments (aplicar tono a nodos por grupo)
  for (const [groupId, nodes] of nodesByGroup.entries()) {
    if (groupId && groupMap.has(groupId)) {
      const tone = `tone${Array.from(groupMap.keys()).indexOf(groupId) % 10}`;
      for (const node of nodes) {
        lines.push(`  class node_${resolveNodeId(node.id)} ${tone};`);
      }
    }
  }
  lines.push('');

  // ClassDefs
  const classDefs = compileClassDefs(graph.groups);
  lines.push(...classDefs);
  lines.push('');

  // Clickable nodes: agregar clase para interceptar clics (no URLs externas)
  // Usamos un comentario Mermaid para marcar nodos clicables
  lines.push('  %% Clickable nodes: node_<id> for frontend interception');
  for (const node of graph.nodes) {
    const safeId = resolveNodeId(node.id);
    lines.push(`  click node_${safeId} callback "${safeId}"`);
  }

  return lines.join('\n');
}