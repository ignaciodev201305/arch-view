import { describe, expect, it } from "vitest";
import type { ArchitectureGraph, SequenceDiagram } from "../../types";
import {
  formatNodeContextForAgent,
  formatProjectContextForAgent,
  formatSequenceContextForAgent,
  formatSubsystemContextForAgent,
} from "../agent-context";

const sampleGraph: ArchitectureGraph = {
  explanation: "App local con frontend React y backend Rust.",
  groups: [
    { id: "ui", label: "Interfaz" },
    { id: "backend", label: "Backend" },
  ],
  nodes: [
    {
      id: "app",
      label: "App",
      groupId: "ui",
      shape: "box",
      path: "src/App.tsx",
      summary: "Orquesta la vista principal.",
    },
    {
      id: "cache",
      label: "Cache SQLite",
      groupId: "backend",
      shape: "database",
      path: "src-tauri/src/cache.rs",
      summary: "Persiste diagramas y chat.",
    },
  ],
  edges: [
    {
      from: "app",
      to: "cache",
      label: "lee caché",
      style: "solid",
      evidencePath: "src/hooks/use-diagram.ts",
    },
  ],
};

describe("agent-context formatters", () => {
  it("formats project overview with groups, paths, and edges", () => {
    const out = formatProjectContextForAgent({
      projectName: "ArchView",
      graph: sampleGraph,
    });
    expect(out).toContain("# Contexto de arquitectura: ArchView");
    expect(out).toContain("### Interfaz");
    expect(out).toContain("**App** (`src/App.tsx`): Orquesta la vista principal.");
    expect(out).toContain("App → Cache SQLite (lee caché) [`src/hooks/use-diagram.ts`]");
  });

  it("formats selected node with incoming and outgoing edges", () => {
    const out = formatNodeContextForAgent({
      node: sampleGraph.nodes[1],
      graph: sampleGraph,
    });
    expect(out).toContain("# Componente: Cache SQLite");
    expect(out).toContain("- **Subsistema:** Backend");
    expect(out).toContain("## Recibe de");
    expect(out).toContain("App → (lee caché)");
  });

  it("formats subsystem wiki context", () => {
    const out = formatSubsystemContextForAgent({
      groupLabel: "Backend",
      markdown: "## Propósito\nGestiona persistencia local.",
      graph: sampleGraph,
    });
    expect(out).toContain("# Subsistema: Backend");
    expect(out).toContain("Gestiona persistencia local.");
    expect(out).toContain("## Componentes del subsistema");
  });

  it("formats sequence flow context", () => {
    const seq: SequenceDiagram = {
      title: "Generar diagrama",
      summary: "Escanea el proyecto y compila Mermaid.",
      participants: [
        { id: "ui", label: "UI", path: "src/App.tsx" },
        { id: "rust", label: "Scanner", path: "src-tauri/src/scanner.rs" },
      ],
      steps: [
        {
          from: "ui",
          to: "rust",
          message: "scan_project",
          style: "solid",
          evidencePath: "src/hooks/use-diagram.ts",
        },
      ],
    };
    const out = formatSequenceContextForAgent({
      sequence: seq,
      query: "flujo de escaneo",
    });
    expect(out).toContain("# Flujo de secuencia: Generar diagrama");
    expect(out).toContain("1. UI → Scanner: scan_project [`src/hooks/use-diagram.ts`]");
  });
});
