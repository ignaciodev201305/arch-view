import type { ArchitectureGraph, DiagramNode, SequenceDiagram } from "../types";
import type { Locale } from "../i18n/types";

/**
 * Encabezados/secciones del contexto copiado por locale. El defecto es
 * español (`'es'`) para conservar el formato histórico; con `'en'` los
 * encabezados se emiten en inglés.
 */
const LABELS: Record<
  Locale,
  {
    projectTitle: (projectName: string) => string;
    components: string;
    other: string;
    mainFlows: string;
    componentTitle: (label: string) => string;
    file: string;
    subsystem: string;
    type: string;
    receivesFrom: string;
    sendsOrCalls: string;
    subsystemTitle: (groupLabel: string) => string;
    subsystemComponents: string;
    connections: string;
    sequenceTitle: (title: string) => string;
    query: string;
    participants: string;
    external: string;
    steps: string;
  }
> = {
  es: {
    projectTitle: (projectName) => `# Contexto de arquitectura: ${projectName}`,
    components: "## Componentes",
    other: "### Otros",
    mainFlows: "## Flujos principales",
    componentTitle: (label) => `# Componente: ${label}`,
    file: "Archivo",
    subsystem: "Subsistema",
    type: "Tipo",
    receivesFrom: "## Recibe de",
    sendsOrCalls: "## Envía / llama a",
    subsystemTitle: (groupLabel) => `# Subsistema: ${groupLabel}`,
    subsystemComponents: "## Componentes del subsistema",
    connections: "## Conexiones",
    sequenceTitle: (title) => `# Flujo de secuencia: ${title}`,
    query: "Consulta",
    participants: "## Participantes",
    external: "(externo)",
    steps: "## Pasos",
  },
  en: {
    projectTitle: (projectName) => `# Architecture context: ${projectName}`,
    components: "## Components",
    other: "### Other",
    mainFlows: "## Main flows",
    componentTitle: (label) => `# Component: ${label}`,
    file: "File",
    subsystem: "Subsystem",
    type: "Type",
    receivesFrom: "## Receives from",
    sendsOrCalls: "## Sends / calls",
    subsystemTitle: (groupLabel) => `# Subsystem: ${groupLabel}`,
    subsystemComponents: "## Subsystem components",
    connections: "## Connections",
    sequenceTitle: (title) => `# Sequence flow: ${title}`,
    query: "Query",
    participants: "## Participants",
    external: "(external)",
    steps: "## Steps",
  },
};

function labelsFor(locale?: Locale) {
  return LABELS[locale ?? "es"];
}

/**
 * Formatea el contexto arquitectónico completo del proyecto en Markdown compacto
 * listo para pegar en un agente de coding externo.
 */
export function formatProjectContextForAgent(params: {
  projectName: string;
  graph: ArchitectureGraph;
  explanation?: string | null;
  locale?: Locale;
}): string {
  const { projectName, graph, explanation } = params;
  const labels = labelsFor(params.locale);
  const lines: string[] = [labels.projectTitle(projectName)];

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
    lines.push("", labels.components);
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
      if (graph.groups.length > 0) lines.push(labels.other);
      for (const n of ungrouped) {
        const pathPart = n.path ? ` (\`${n.path}\`)` : "";
        lines.push(`- **${n.label}**${pathPart}: ${n.summary}`);
      }
    }
  }

  if (graph.edges.length > 0) {
    const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
    lines.push("", labels.mainFlows);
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
  locale?: Locale;
}): string {
  const { node, graph } = params;
  const labels = labelsFor(params.locale);
  const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
  const groupLabel = node.groupId
    ? graph.groups.find((g) => g.id === node.groupId)?.label
    : null;

  const lines: string[] = [labels.componentTitle(node.label)];
  if (node.path) lines.push(`- **${labels.file}:** \`${node.path}\``);
  if (groupLabel) lines.push(`- **${labels.subsystem}:** ${groupLabel}`);
  lines.push(`- **${labels.type}:** ${node.shape}`);
  if (node.summary) {
    lines.push("", node.summary);
  }

  const incoming = graph.edges.filter((e) => e.to === node.id);
  if (incoming.length > 0) {
    lines.push("", labels.receivesFrom);
    for (const e of incoming) {
      const evidence = e.evidencePath ? ` [\`${e.evidencePath}\`]` : "";
      lines.push(`- ${labelOf(e.from)} → (${e.label})${evidence}`);
    }
  }

  const outgoing = graph.edges.filter((e) => e.from === node.id);
  if (outgoing.length > 0) {
    lines.push("", labels.sendsOrCalls);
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
  locale?: Locale;
}): string {
  const { groupLabel, markdown, graph } = params;
  const labels = labelsFor(params.locale);
  const lines: string[] = [labels.subsystemTitle(groupLabel)];

  if (markdown.trim()) {
    lines.push("", markdown.trim());
  }

  if (graph.nodes.length > 0) {
    lines.push("", labels.subsystemComponents);
    for (const n of graph.nodes) {
      const pathPart = n.path ? ` (\`${n.path}\`)` : "";
      lines.push(`- **${n.label}**${pathPart}: ${n.summary}`);
    }
  }

  if (graph.edges.length > 0) {
    const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label ?? id;
    lines.push("", labels.connections);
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
  locale?: Locale;
}): string {
  const { sequence, query } = params;
  const labels = labelsFor(params.locale);
  const participantLabels = new Map(sequence.participants.map((p) => [p.id, p.label]));
  const lines: string[] = [
    labels.sequenceTitle(sequence.title),
    `> ${labels.query}: ${query}`,
  ];

  if (sequence.summary.trim()) {
    lines.push("", sequence.summary.trim());
  }

  if (sequence.participants.length > 0) {
    lines.push("", labels.participants);
    for (const p of sequence.participants) {
      const pathPart = p.path ? ` (\`${p.path}\`)` : ` ${labels.external}`;
      lines.push(`- **${p.label}**${pathPart}`);
    }
  }

  if (sequence.steps.length > 0) {
    lines.push("", labels.steps);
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
