// Core engine exports for Diagram Projects

export * from './scoring';
export * from './source-index';
export * from './source-excerpt';
export * from './graph-schema';
export * from './mistral-client';
export * from './subgraph';
export * from './path-scope';
export * from './mermaid-compiler';
export * from './mermaid-security';
export * from './elk-layout';
export * from './arch-health';

export type { Locale } from '../i18n/types';

// Re-export new functions explicitly for clarity
export { generateSubsystemWiki } from './mistral-client';
export { computeElkLayout } from './elk-layout';
export type {
  ArchGroupNodeData,
  ArchComponentNodeData,
  ArchEdgeData,
  ArchFlowLayoutResult,
} from './elk-layout';
export { selectCandidatePathsForIndex } from './scoring';
export { redactSecrets } from './source-excerpt';
export {
  normalizeFlowKey,
  selectFilesForFlow,
  validateAndCleanSequence,
  compileSequenceToMermaid,
  generateSequenceDiagram,
  SequenceDiagramSchema,
  buildSequenceSystemPrompt,
  buildSequenceUserPrompt,
} from './sequence-diagram';
export {
  formatNodeContextForAgent,
  formatProjectContextForAgent,
  formatSequenceContextForAgent,
  formatSubsystemContextForAgent,
} from './agent-context';