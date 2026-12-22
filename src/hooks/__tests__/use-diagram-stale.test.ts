import { describe, expect, it, vi } from 'vitest';
import type { ArchitectureGraph, CachedDiagram, ProjectScan } from '../../types';
import { GENERATION_VERSION } from '../../core/mistral-client';
import { isCachedGraphStale } from '../use-diagram';

// El hook importa el proxy de Tauri; no se invoca en estas pruebas puras.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const scan: ProjectScan = {
  projectPath: '/synthetic/demo',
  projectName: 'demo',
  treeHash: 'tree-1',
  contentHash: 'content-1',
  files: [],
  readme: null,
  readmePath: null,
  excludedSensitiveCount: 0,
  totalFilesScanned: 0,
};

function cachedItem(graph: ArchitectureGraph, overrides: Partial<CachedDiagram> = {}): CachedDiagram {
  return {
    projectPath: scan.projectPath,
    treeHash: scan.treeHash,
    contentHash: scan.contentHash,
    model: 'm',
    explanation: graph.explanation,
    graphJson: JSON.stringify(graph),
    mermaidCode: '',
    sourcePathsJson: '[]',
    updatedAt: 1,
    ...overrides,
  };
}

function graphWithQuality(quality?: ArchitectureGraph['quality']): ArchitectureGraph {
  return {
    explanation: 'Grafo sintético para frescura de caché',
    groups: [],
    nodes: [],
    edges: [],
    ...(quality ? { quality } : {}),
  };
}

describe('isCachedGraphStale (frescura del grafo cacheado)', () => {
  it('un grafo legacy sin quality no se invalida por versión', () => {
    const item = cachedItem(graphWithQuality());
    expect(isCachedGraphStale(item, scan)).toBe(false);
  });

  it('generationVersion distinta marca obsoleto aunque los hashes coincidan', () => {
    const item = cachedItem(
      graphWithQuality({
        report: {
          nodeCount: 0, rawEdgeCount: 0, validEdgeCount: 0, droppedEdgeCount: 0,
          isolatedNodeCount: 0, isolatedRatio: 0, connectedComponents: 0,
          evidenceCoverage: 0, errors: [], warnings: [],
        },
        coverage: { coveredPaths: [], missingPaths: {}, coverageRatio: 0, knownCount: 0 },
        attempts: 1,
        tier: 0,
        generationVersion: GENERATION_VERSION + 1,
      }),
    );
    expect(isCachedGraphStale(item, scan)).toBe(true);
  });

  it('generationVersion actual con hashes iguales sigue vigente', () => {
    const item = cachedItem(
      graphWithQuality({
        report: {
          nodeCount: 0, rawEdgeCount: 0, validEdgeCount: 0, droppedEdgeCount: 0,
          isolatedNodeCount: 0, isolatedRatio: 0, connectedComponents: 0,
          evidenceCoverage: 0, errors: [], warnings: [],
        },
        coverage: { coveredPaths: [], missingPaths: {}, coverageRatio: 0, knownCount: 0 },
        attempts: 1,
        tier: 0,
        generationVersion: GENERATION_VERSION,
      }),
    );
    expect(isCachedGraphStale(item, scan)).toBe(false);
  });

  it('contentHash distinto marca obsoleto (flujo existente)', () => {
    const item = cachedItem(graphWithQuality(), { contentHash: 'content-0' });
    expect(isCachedGraphStale(item, scan)).toBe(true);
  });

  it('sin contentHash compara treeHash (artefacto legacy)', () => {
    const item = cachedItem(graphWithQuality(), { contentHash: undefined, treeHash: 'tree-0' });
    expect(isCachedGraphStale(item, scan)).toBe(true);
    const vigente = cachedItem(graphWithQuality(), { contentHash: undefined });
    expect(isCachedGraphStale(vigente, scan)).toBe(false);
  });
});
