/**
 * Shared contract between Tauri Rust backend (IPC), TS core engine, and React UI.
 * Rust structs use `#[serde(rename_all = "camelCase")]` to match these exact keys.
 */

import type { GraphQualityMetadata } from './core/graph-quality';

export type AiProvider = "mistral" | "openrouter";

export interface AppConfig {
  rootDir: string;
  provider: AiProvider;
  model: string;
  editorCmd: string;
  hasApiKey: boolean;
  apiKeyLast4: string | null;
  /** Only populated when saving a new key from SettingsModal; never returned by config_get. */
  mistralApiKey?: string;
}

export type CacheStatus = "fresh" | "stale" | "none";

export interface ProjectSummary {
  name: string;
  path: string;
  cacheStatus: CacheStatus;
  updatedAt: number | null;
}

export interface FileEntry {
  path: string; // POSIX relative path from project root (e.g. "src/main.ts")
  size: number;
  isDir: boolean;
  /** Nanoseconds since Unix epoch; used for optimistic write reviews. */
  mtimeNs?: number;
  /** SHA-256 of file content; never source text. */
  contentHash?: string;
}

export interface ProjectScan {
  projectPath: string;
  projectName: string;
  treeHash: string;
  /** Content-only project fingerprint used by new cache generations. */
  contentHash?: string;
  /** Content + precise metadata fingerprint used to detect concurrent edits. */
  scanHash?: string;
  files: FileEntry[];
  readme: string | null;
  readmePath: string | null;
  excludedSensitiveCount: number;
  totalFilesScanned: number;
}

export type NodeShape =
  | "box"
  | "database"
  | "queue"
  | "document"
  | "circle"
  | "hexagon";

export interface DiagramGroup {
  id: string;
  label: string;
}

export interface DiagramNode {
  id: string;
  label: string;
  groupId: string | null;
  shape: NodeShape;
  path: string | null;
  summary: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label: string;
  style: "solid" | "dashed";
  evidencePath: string | null;
}

export interface ArchitectureGraph {
  explanation: string;
  groups: DiagramGroup[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** Calidad y cobertura al generarse; ausente en grafos cacheados legacy (válido). */
  quality?: GraphQualityMetadata;
}

export interface CacheReview {
  baseGeneration?: number;
  baseUpdatedAt?: number;
  baseTreeHash?: string;
  baseGraphHash?: string;
  expectedArtifactsHash?: string;
  expectedTreeHash?: string;
  expectedContentHash?: string;
  expectedScanHash?: string;
}

export interface CacheStatusReport {
  projectPath: string;
  exists: boolean;
  status: "fresh" | "stale" | "none";
  updatedAt: number | null;
  generation?: number;
  currentTreeHash: string;
  currentContentHash: string;
  currentScanHash: string;
  snapshotAvailable: boolean;
  baselineRequired: boolean;
  review: CacheReview;
}

export interface CachedDiagram {
  projectPath: string;
  treeHash: string;
  model: string;
  explanation: string;
  graphJson: string;
  mermaidCode: string;
  sourcePathsJson: string;
  updatedAt: number;
  generation?: number;
  contentHash?: string;
  scanHash?: string;
  /** Optimistic review metadata captured with the cached base row. */
  baseGeneration?: number;
  baseUpdatedAt?: number;
  baseTreeHash?: string;
  baseGraphHash?: string;
  expectedArtifactsHash?: string;
}

export interface SubsystemWiki {
  projectPath: string;
  groupId: string;
  treeHash: string;
  model: string;
  markdown: string;
  graphJson: string;
  mermaidCode: string;
  updatedAt: number;
  invalidated?: boolean;
  contentHash?: string;
}

export interface SequenceParticipant {
  id: string;
  label: string;
  path: string | null;
}

export interface SequenceStep {
  from: string;
  to: string;
  message: string;
  style: "solid" | "dashed";
  evidencePath: string | null;
}

export interface SequenceDiagram {
  title: string;
  summary: string;
  participants: SequenceParticipant[];
  steps: SequenceStep[];
}

export interface SequenceFlowRecord {
  projectPath: string;
  flowKey: string;
  query: string;
  treeHash: string;
  model: string;
  sequenceJson: string;
  mermaidCode: string;
  updatedAt: number;
  invalidated?: boolean;
  contentHash?: string;
}

export interface AuditPreview {
  projectPath: string;
  projectName: string;
  treeHash: string;
  provider: AiProvider;
  model: string;
  /** Instrucciones personalizadas efectivamente incluidas en el prompt (recortadas). */
  customInstructions: string;
  /** Prompt de sistema exacto que se enviará. */
  systemPrompt: string;
  /** Prompt de usuario exacto que se enviará (construido desde los payloads). */
  userPrompt: string;
  /** Huella determinista del snapshot aprobado (proyecto, proveedor, modelo y contenido). */
  fingerprint: string;
  excerptFiles: string[];
  referenceFiles: string[];
  excludedSensitiveCount: number;
  redactedSecretCount: number;
  estimatedChars: number;
  estimatedTokens: number;
  coreModules: string[];
  payloadTree: string;
  payloadReadme: string;
  payloadIndex: string;
  payloadExcerpts: string;
}

export type GenerationStage =
  | "idle"
  | "scanning"
  | "indexing"
  | "generating"
  | "validating"
  | "repairing"
  | "compiling"
  | "ready"
  | "error";
