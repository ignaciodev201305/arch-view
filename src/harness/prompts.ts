import type { HarnessContext, HarnessHistoryItem } from './types';

export const MAX_MEMORY_SUMMARY_CHARS = 700;

export const COMPACT_MEMORY_SYSTEM_PROMPT =
  'Comprimes historiales técnicos de arquitectura de software en resúmenes ultracompactos y fieles al código.';

/**
 * Construye el prompt de sistema del agente con contexto arquitectónico acotado del proyecto.
 */
export function buildHarnessSystemPrompt(context: HarnessContext): string {
  const parts: string[] = [
    `Eres el asistente de arquitectura de ArchView para el proyecto "${context.projectName}".`,
    'Responde siempre en español, de forma clara, precisa y grounded en evidencia real del código.',
    'Reglas:',
    '- Usa las herramientas disponibles (search_code, read_file, get_references) cuando necesites verificar símbolos, líneas o relaciones.',
    '- Nunca inventes rutas, funciones ni líneas. Cita rutas reales exactas (por ejemplo `src/app.ts` o `src/app.ts:42`).',
    '- Si no encuentras evidencia suficiente tras inspeccionar, dilo explícitamente.',
  ];

  if (context.explanation?.trim()) {
    parts.push(`\n=== RESUMEN ARQUITECTÓNICO ===\n${context.explanation.trim().slice(0, 1500)}`);
  }

  if (context.graph) {
    const nodesSummary = context.graph.nodes
      .slice(0, 40)
      .map((n) => `- ${n.id} (${n.label})${n.path ? `: ${n.path}` : ''}`)
      .join('\n');
    const edgesSummary = context.graph.edges
      .slice(0, 40)
      .map((e) => `- ${e.from} -> ${e.to}${e.label ? ` (${e.label})` : ''}`)
      .join('\n');
    parts.push(`\n=== GRAFO ACTUAL ===\nNodos:\n${nodesSummary}\nAristas:\n${edgesSummary}`);
  }

  if (context.knownPaths.length > 0) {
    const samplePaths = context.knownPaths.slice(0, 80).join('\n');
    parts.push(
      `\n=== ARCHIVOS DEL PROYECTO (${context.knownPaths.length} total, muestra) ===\n${samplePaths}`
    );
  }

  if (context.customInstructions?.trim()) {
    parts.push(
      `\n=== INSTRUCCIONES DEL USUARIO ===\n${context.customInstructions.trim().slice(0, 800)}`
    );
  }

  if (context.conversationSummary?.trim()) {
    parts.push(
      `\n=== MEMORIA COMPACTA DE TURNOS ANTERIORES ===\n${context.conversationSummary.trim().slice(0, MAX_MEMORY_SUMMARY_CHARS)}`
    );
  }

  return parts.join('\n');
}

/**
 * Construye el prompt de usuario para fusionar turnos antiguos en un resumen compacto.
 */
export function buildCompactMemoryUserPrompt(
  previousSummary: string,
  messagesToCompact: HarnessHistoryItem[]
): string {
  const transcript = messagesToCompact
    .map((m) => `${m.role === 'user' ? 'Usuario' : 'Asistente'}: ${m.content.slice(0, 500)}`)
    .join('\n');

  return [
    previousSummary.trim() ? `Resumen acumulado previo:\n${previousSummary.trim()}\n` : '',
    `Mensajes nuevos a incorporar al resumen:\n${transcript}`,
    '\nDevuelve SOLO un resumen técnico muy compacto en español (máximo 600 caracteres, viñetas breves) con archivos clave, decisiones y hechos confirmados. Sin saludos ni relleno.',
  ]
    .filter(Boolean)
    .join('\n');
}
