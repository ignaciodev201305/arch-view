import type { ArchitectureGraph, DiagramNode, SequenceDiagram } from "../types";

/**
 * Formatea el contexto arquitectónico completo del proyecto en Markdown compacto
 * listo para pegar en un agente de coding externo.
 */
export function formatProjectContextForAgent(params: {
  projectName: string;
  graph: ArchitectureGraph;
  explanation?: string | null;
}): string {
  const { projectName, graph, explanation } = params;
  const lines: string[] = [`# Contexto de arquitectura: ${projectName}`];

  const overview = (explanation ?? graph.explanation ?? "").trim();
  if (overview) {
    lines.push("", overview);
  }

  const groupLabels = new Map(graph.groups.map((g) => [g.id, g.label]));
  const nodesByGroup = new Map<string, DiagramNode[]>();
  const ungrouped: DiagramNode[] = [];

  for (const node of graph.nodes) {
    if (node.groupId && groupLabels.has(node.groupId)) {
      const list = nodesByGroup.get(node.groupId) ?? [];
      list.push(node);
      nodesByGroup.set(node.groupId, list);
    } else {
      ungrouped.push(node);
    }
  }

  if (graph.nodes.length > 0) {
    lines.push("", "## Componentes");
    for (const group of graph.groups) {
      const nodes = nodesByGroup.get(group.id);
      if (!nodes?.length) continue;
      lines.push(`### ${group.label}`);
      for (const n of nodes) {
        const pathPart = n.path ? ` (\`${n.path}\`)` : "";
        lines.push(`- **${n.label}**${pathPart}: ${n.summary}`);
      }
    }
    if (ungrouped.length > 0) {
      if (graph.groups.length > 0) lines.push("### Otros");
      for (const n of ungrouped) {
        const pathPart = n.path ? ` (\`${n.path}\`)` : "";
        lines.push(`- **${n.label}**${pathPart}: ${n.summary}`);
      }
    }
  }

  if (graph.edges.length > 0) {
    const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
    lines.push("", "## Flujos principales");
    for (const e of graph.edges) {
      const arrow = e.style === "dashed" ? "⇢" : "→";
      const evidence = e.evidencePath ? ` [\`${e.evidencePath}\`]` : "";
      lines.push(`- ${labelOf(e.from)} ${arrow} ${labelOf(e.to)} (${e.label})${evidence}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formatea el contexto de un nodo concreto y sus conexiones entrantes/salientes.
 */
export function formatNodeContextForAgent(params: {
  node: DiagramNode;
  graph: ArchitectureGraph;
}): string {
  const { node, graph } = params;
  const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
  const groupLabel = node.groupId
    ? graph.groups.find((g) => g.id === node.groupId)?.label
    : null;

  const lines: string[] = [`# Componente: ${node.label}`];
  if (node.path) lines.push(`- **Archivo:** \`${node.path}\``);
  if (groupLabel) lines.push(`- **Subsistema:** ${groupLabel}`);
  lines.push(`- **Tipo:** ${node.shape}`);
  if (node.summary) {
    lines.push("", node.summary);
  }

  const incoming = graph.edges.filter((e) => e.to === node.id);
  if (incoming.length > 0) {
    lines.push("", "## Recibe de");
    for (const e of incoming) {
      const evidence = e.evidencePath ? ` [\`${e.evidencePath}\`]` : "";
      lines.push(`- ${labelOf(e.from)} → (${e.label})${evidence}`);
    }
  }

  const outgoing = graph.edges.filter((e) => e.from === node.id);
  if (outgoing.length > 0) {
    lines.push("", "## Envía / llama a");
    for (const e of outgoing) {
      const arrow = e.style === "dashed" ? "⇢" : "→";
      const evidence = e.evidencePath ? ` [\`${e.evidencePath}\`]` : "";
      lines.push(`- ${arrow} ${labelOf(e.to)} (${e.label})${evidence}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formatea la mini-wiki y componentes de un subsistema.
 */
export function formatSubsystemContextForAgent(params: {
  groupLabel: string;
  markdown: string;
  graph: ArchitectureGraph;
}): string {
  const { groupLabel, markdown, graph } = params;
  const lines: string[] = [`# Subsistema: ${groupLabel}`];

  if (markdown.trim()) {
    lines.push("", markdown.trim());
  }

  if (graph.nodes.length > 0) {
    lines.push("", "## Componentes del subsistema");
    for (const n of graph.nodes) {
      const pathPart = n.path ? ` (\`${n.path}\`)` : "";
      lines.push(`- **${n.label}**${pathPart}: ${n.summary}`);
    }
  }

  if (graph.edges.length > 0) {
    const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
    lines.push("", "## Conexiones");
    for (const e of graph.edges) {
      const arrow = e.style === "dashed" ? "⇢" : "→";
      const evidence = e.evidencePath ? ` [\`${e.evidencePath}\`]` : "";
      lines.push(`- ${labelOf(e.from)} ${arrow} ${labelOf(e.to)} (${e.label})${evidence}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formatea un diagrama de secuencia (participantes + pasos) para un agente externo.
 */
export function formatSequenceContextForAgent(params: {
  sequence: SequenceDiagram;
  query: string;
}): string {
  const { sequence, query } = params;
  const participantLabels = new Map(sequence.participants.map((p) => [p.id, p.label]));
  const lines: string[] = [
    `# Flujo de secuencia: ${sequence.title}`,
    `> Consulta: ${query}`,
  ];

  if (sequence.summary.trim()) {
    lines.push("", sequence.summary.trim());
  }

  if (sequence.participants.length > 0) {
    lines.push("", "## Participantes");
    for (const p of sequence.participants) {
      const pathPart = p.path ? ` (\`${p.path}\`)` : " (externo)";
      lines.push(`- **${p.label}**${pathPart}`);
    }
  }

  if (sequence.steps.length > 0) {
    lines.push("", "## Pasos");
    sequence.steps.forEach((step, idx) => {
      const from = participantLabels.get(step.from) ?? step.from;
      const to = participantLabels.get(step.to) ?? step.to;
      const arrow = step.style === "dashed" ? "⇢" : "→";
      const evidence = step.evidencePath ? ` [\`${step.evidencePath}\`]` : "";
      lines.push(`${idx + 1}. ${from} ${arrow} ${to}: ${step.message}${evidence}`);
    });
  }

  return lines.join("\n");
}
