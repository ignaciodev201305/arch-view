import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppConfig,
  ArchitectureGraph,
  CachedDiagram,
  ProjectScan,
  ProjectSummary,
} from "../../types";
import { GENERATION_VERSION } from "../../core/mistral-client";
import { useDiagram, type UseDiagramResult } from "../use-diagram";
import { installFakeDom } from "./fake-dom";

/**
 * Prueba de render del hook real `useDiagram` (sin jsdom en el proyecto):
 * se instala el DOM mínimo compartido (fake-dom.ts), se mockea
 * `@tauri-apps/api/core` con un backend sintético en memoria y se monta un
 * componente sonda que solo usa el hook y devuelve null. Cubre el cableado
 * de las fases 2 y 4: vista de vecindad derivada para el canvas, cobertura
 * viva sobre archivos (sin directorios) y reinicio del foco al cambiar de
 * proyecto. Transporte simulado; sin red ni claves reales.
 */

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: Record<string, unknown>) =>
    mocks.invoke(command, args),
}));

const fakeDocument = installFakeDom();

const PROJECT_A = "/tmp/view-proyecto-a";
const PROJECT_B = "/tmp/view-proyecto-b";

const projectA: ProjectSummary = {
  name: "proyecto-a",
  path: PROJECT_A,
  cacheStatus: "fresh",
  updatedAt: 1,
};
const projectB: ProjectSummary = {
  name: "proyecto-b",
  path: PROJECT_B,
  cacheStatus: "none",
  updatedAt: null,
};

const config: AppConfig = {
  rootDir: "/tmp/root",
  provider: "mistral",
  model: "modelo-simulado",
  editorCmd: "",
  hasApiKey: true,
  apiKeyLast4: null,
};

/** Cadena n1->n2->...->n6: la vecindad de n3 a 2 saltos es {n1..n5}. */
function chainGraph(): ArchitectureGraph {
  const nodes = Array.from({ length: 6 }, (_, i) => ({
    id: `n${i + 1}`,
    label: `Nodo ${i + 1}`,
    groupId: "core",
    shape: "box" as const,
    path: `src/f${i + 1}.ts`,
    summary: `Componente ${i + 1} de la cadena.`,
  }));
  const edges = Array.from({ length: 5 }, (_, i) => ({
    from: `n${i + 1}`,
    to: `n${i + 2}`,
    label: "usa",
    style: "solid" as const,
    evidencePath: null,
  }));
  return {
    explanation: "Cadena de seis componentes para la prueba de vista.",
    groups: [{ id: "core", label: "Core" }],
    nodes,
    edges,
  };
}

function scanOf(projectPath: string, treeHash: string, contentHash: string, files: ProjectScan["files"]): ProjectScan {
  return {
    projectPath,
    projectName: projectPath === PROJECT_A ? "proyecto-a" : "proyecto-b",
    treeHash,
    contentHash,
    scanHash: `scan-${treeHash}`,
    files,
    readme: null,
    readmePath: null,
    excludedSensitiveCount: 0,
    totalFilesScanned: files.length,
  };
}

// 6 archivos con nodo + 2 archivos extra + 1 directorio: la cobertura viva
// debe contar 8 archivos (el directorio no cuenta).
const filesA: ProjectScan["files"] = [
  { path: "src", size: 0, isDir: true },
  ...Array.from({ length: 6 }, (_, i) => ({ path: `src/f${i + 1}.ts`, size: 100, isDir: false })),
  { path: "src/extra1.ts", size: 100, isDir: false },
  { path: "src/extra2.ts", size: 100, isDir: false },
];

const scanA = scanOf(PROJECT_A, "tree-a", "content-a", filesA);
const scanB = scanOf(PROJECT_B, "tree-b", "content-b", [
  { path: "src", size: 0, isDir: true },
  { path: "src/main.ts", size: 100, isDir: false },
]);

const graphA = chainGraph();

// quality persistido con knownCount 99 a propósito: la cobertura viva con el
// escaneo vigente debe ganar (total 8, no 99).
const cachedA: CachedDiagram = {
  projectPath: PROJECT_A,
  treeHash: "tree-a",
  contentHash: "content-a",
  model: "modelo-simulado",
  explanation: graphA.explanation,
  graphJson: JSON.stringify({
    ...graphA,
    quality: {
      report: {
        nodeCount: 6,
        rawEdgeCount: 5,
        validEdgeCount: 5,
        droppedEdgeCount: 0,
        isolatedNodeCount: 0,
        isolatedRatio: 0,
        connectedComponents: 1,
        evidenceCoverage: 0,
        errors: [],
        warnings: [],
      },
      coverage: { coveredPaths: [], missingPaths: {}, coverageRatio: 0, knownCount: 99 },
      attempts: 1,
      tier: 0,
      generationVersion: GENERATION_VERSION,
    },
  }),
  mermaidCode: "",
  sourcePathsJson: "[]",
  updatedAt: 1,
};

function backendInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  switch (command) {
    case "config_get":
      return Promise.resolve(config);
    case "list_projects":
      return Promise.resolve([projectA, projectB]);
    case "scan_project":
      return Promise.resolve(args?.projectPath === PROJECT_A ? scanA : scanB);
    case "cache_get":
      return Promise.resolve(args?.projectPath === PROJECT_A ? cachedA : null);
    case "instructions_get":
      return Promise.resolve("");
    case "subsystem_wiki_list":
      return Promise.resolve([]);
    case "sequence_flow_list":
      return Promise.resolve([]);
    case "read_project_files":
      return Promise.resolve({});
    default:
      return Promise.reject(new Error(`comando no simulado en la prueba: ${command}`));
  }
}

interface RenderedDiagram {
  latest: () => UseDiagramResult;
  unmount: () => Promise<void>;
}

async function renderDiagram(): Promise<RenderedDiagram> {
  const { createRoot } = await import("react-dom/client");
  let current: UseDiagramResult | null = null;
  function Probe(): null {
    current = useDiagram();
    return null;
  }
  const container = fakeDocument.createElement("div");
  fakeDocument.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(Probe));
  });
  return {
    latest: () => {
      if (!current) throw new Error("el hook aún no renderizó");
      return current;
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

let rendered: RenderedDiagram | null = null;

beforeEach(() => {
  mocks.invoke.mockImplementation(backendInvoke);
});

afterEach(async () => {
  if (rendered) {
    await rendered.unmount();
    rendered = null;
  }
  vi.clearAllMocks();
});

async function mountAndLoad(): Promise<void> {
  rendered = await renderDiagram();
  await act(async () => {
    await rendered!.latest().loadConfig();
  });
}

async function selectProject(project: ProjectSummary): Promise<void> {
  await act(async () => {
    await rendered!.latest().selectProject(project);
  });
}

describe("useDiagram renderizado: grafo cacheado y cobertura viva", () => {
  it("carga el grafo cacheado y calcula la cobertura solo sobre archivos", async () => {
    await mountAndLoad();
    await selectProject(projectA);

    const d = rendered!.latest();
    expect(d.status).toBe("ready");
    expect(d.stale).toBe(false);
    expect(d.graph).not.toBeNull();
    expect(d.graph!.nodes).toHaveLength(6);
    // Universo de archivos: 6 con nodo + 2 extra = 8; el directorio no cuenta
    // y la cobertura viva gana a la persistida (knownCount 99).
    expect(d.coverage).toEqual({ covered: 6, total: 8 });
    // Sin foco de vecindad el canvas recibe el grafo base tal cual.
    expect(d.neighborhoodFocus).toBe(false);
    expect(d.displayGraph).toBe(d.graph);
    expect(d.displayMermaidCode).toBe(d.mermaidCode);
  });
});

describe("useDiagram renderizado: vista de vecindad para el canvas", () => {
  it("deriva la vecindad de 2 saltos sin tocar el grafo base y restaura al desactivar", async () => {
    await mountAndLoad();
    await selectProject(projectA);

    await act(async () => {
      rendered!.latest().selectNode("n3");
    });
    await act(async () => {
      rendered!.latest().toggleNeighborhoodFocus();
    });

    const focused = rendered!.latest();
    expect(focused.neighborhoodFocus).toBe(true);
    // El grafo base sigue completo; solo el canvas recibe el derivado.
    expect(focused.graph!.nodes).toHaveLength(6);
    expect(focused.displayGraph).not.toBe(focused.graph);
    expect(focused.displayGraph!.nodes.map((n) => n.id).sort()).toEqual([
      "n1",
      "n2",
      "n3",
      "n4",
      "n5",
    ]);
    // Mermaid recompilado localmente para el derivado (n6 queda fuera).
    expect(focused.displayMermaidCode).not.toBe(focused.mermaidCode);
    expect(focused.displayMermaidCode).toContain("node_n5");
    expect(focused.displayMermaidCode).not.toContain("node_n6");
    expect(focused.mermaidCode).toContain("node_n6");

    await act(async () => {
      rendered!.latest().toggleNeighborhoodFocus();
    });
    const restored = rendered!.latest();
    expect(restored.neighborhoodFocus).toBe(false);
    expect(restored.displayGraph).toBe(restored.graph);
    expect(restored.displayMermaidCode).toBe(restored.mermaidCode);
  });

  it("reinicia el foco y la selección al cambiar de proyecto", async () => {
    await mountAndLoad();
    await selectProject(projectA);
    await act(async () => {
      rendered!.latest().selectNode("n3");
    });
    await act(async () => {
      rendered!.latest().toggleNeighborhoodFocus();
    });
    expect(rendered!.latest().neighborhoodFocus).toBe(true);

    await selectProject(projectB);
    const d = rendered!.latest();
    expect(d.neighborhoodFocus).toBe(false);
    expect(d.selectedNodeId).toBeNull();
    // Proyecto B sin caché: sin grafo ni cobertura.
    expect(d.graph).toBeNull();
    expect(d.coverage).toBeNull();
    expect(d.status).toBe("idle");
  });
});
