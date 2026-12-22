import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchitectureGraph } from '../../types';
import {
  buildArchitectureSystemPrompt,
  generateArchitectureGraph,
  graphBudgetLadder,
  graphTierBudget,
} from '../mistral-client';

const validGraph: ArchitectureGraph = {
  explanation: 'Grafo pequeño válido para probar los límites de arquitectura.',
  groups: [{ id: 'core', label: 'Core' }],
  nodes: [
    {
      id: 'main',
      label: 'Main',
      groupId: 'core',
      shape: 'box',
      path: 'src/main.ts',
      summary: 'Punto de entrada.',
    },
    {
      id: 'database',
      label: 'Database',
      groupId: 'core',
      shape: 'database',
      path: 'src/db.ts',
      summary: 'Acceso a datos.',
    },
  ],
  edges: [
    {
      from: 'main',
      to: 'database',
      label: 'consultas',
      style: 'solid',
      evidencePath: 'src/main.ts',
    },
  ],
};

const params = {
  apiKey: 'test-key',
  model: 'test-model',
  projectName: 'demo',
  treeText: 'src/main.ts\nsrc/db.ts',
  readme: null,
  sourceFilesText: 'Contenido sintético.',
  knownPaths: new Set(['src/main.ts', 'src/db.ts']),
};

interface RequestBody {
  max_tokens?: number;
  response_format: {
    json_schema: {
      schema: {
        properties: {
          nodes: {
            maxItems?: number;
            items: { properties: { summary: { maxLength?: number } } };
          };
          edges: { maxItems?: number };
          groups: { maxItems?: number };
        };
      };
    };
  };
}

function firstRequestBody(fetchMock: unknown): RequestBody {
  const calls = (fetchMock as { mock: { calls: unknown[][] } }).mock.calls;
  const init = calls[0][1] as { body: string };
  return JSON.parse(init.body) as RequestBody;
}

function successfulResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(validGraph) } }],
    }),
    text: async () => '',
  };
}

describe('generateArchitectureGraph architecture budget', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('envía los límites del schema y acepta un grafo pequeño válido', async () => {
    const fetchMock = vi.fn(async () => successfulResponse());
    vi.stubGlobal('fetch', fetchMock);

    const graph = await generateArchitectureGraph(params);

    expect(graph).toEqual(validGraph);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = firstRequestBody(fetchMock);
    const { properties } = body.response_format.json_schema.schema;
    expect(properties.nodes.maxItems).toBe(25);
    expect(properties.edges.maxItems).toBe(45);
    expect(properties.groups.maxItems).toBe(15);
    expect(properties.nodes.items.properties.summary.maxLength).toBe(600);
    expect(body.max_tokens).toBe(16384);
  });

  it('escala schema y tokens al tier mediano (51-150 rutas)', async () => {
    const fetchMock = vi.fn(async () => successfulResponse());
    vi.stubGlobal('fetch', fetchMock);
    const knownPaths = new Set(Array.from({ length: 120 }, (_, i) => `src/f${i}.ts`));

    await generateArchitectureGraph({ ...params, knownPaths });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = firstRequestBody(fetchMock);
    const { properties } = body.response_format.json_schema.schema;
    expect(properties.nodes.maxItems).toBe(40);
    expect(properties.edges.maxItems).toBe(75);
    expect(properties.groups.maxItems).toBe(20);
    expect(body.max_tokens).toBe(24576);
  });

  it('escala schema y tokens al tier grande (>150 rutas)', async () => {
    const fetchMock = vi.fn(async () => successfulResponse());
    vi.stubGlobal('fetch', fetchMock);
    const knownPaths = new Set(Array.from({ length: 200 }, (_, i) => `src/f${i}.ts`));

    await generateArchitectureGraph({ ...params, knownPaths });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = firstRequestBody(fetchMock);
    const { properties } = body.response_format.json_schema.schema;
    expect(properties.nodes.maxItems).toBe(60);
    expect(properties.edges.maxItems).toBe(110);
    expect(properties.groups.maxItems).toBe(25);
    expect(body.max_tokens).toBe(32768);
  });

  it('degrada la escalera 100/70/45 por tier y mantiene los tokens en todos los intentos', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'no es json válido' } }] }),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const knownPaths = new Set(Array.from({ length: 120 }, (_, i) => `src/f${i}.ts`));

    await expect(generateArchitectureGraph({ ...params, knownPaths })).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const calls = fetchMock.mock.calls as unknown[][];
    const rungs = calls.map((call) => {
      const body = JSON.parse((call[1] as { body: string }).body) as RequestBody;
      const p = body.response_format.json_schema.schema.properties;
      return [p.nodes.maxItems, p.edges.maxItems, p.groups.maxItems, body.max_tokens];
    });
    expect(rungs).toEqual([
      [40, 75, 20, 24576],
      [28, 53, 14, 24576],
      [18, 34, 9, 24576],
    ]);
  });

  it('propaga AbortError sin reintentar', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const fetchMock = vi.fn(async () => {
      throw abortError;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateArchitectureGraph(params)).rejects.toBe(abortError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('tiers de presupuesto por tamaño de proyecto', () => {
  it('graphTierBudget respeta los límites 50/150', () => {
    expect(graphTierBudget(0)).toEqual({ nodes: 25, edges: 45, groups: 15, tokens: 16384 });
    expect(graphTierBudget(50)).toEqual({ nodes: 25, edges: 45, groups: 15, tokens: 16384 });
    expect(graphTierBudget(51)).toEqual({ nodes: 40, edges: 75, groups: 20, tokens: 24576 });
    expect(graphTierBudget(150)).toEqual({ nodes: 40, edges: 75, groups: 20, tokens: 24576 });
    expect(graphTierBudget(151)).toEqual({ nodes: 60, edges: 110, groups: 25, tokens: 32768 });
  });

  it('graphBudgetLadder degrada 100/70/45 redondeado y mantiene los tokens', () => {
    const rungs = (n: number) =>
      graphBudgetLadder(graphTierBudget(n)).map((b) => [b.nodes, b.edges, b.groups]);
    expect(rungs(10)).toEqual([[25, 45, 15], [18, 32, 11], [11, 20, 7]]);
    expect(rungs(120)).toEqual([[40, 75, 20], [28, 53, 14], [18, 34, 9]]);
    expect(rungs(500)).toEqual([[60, 110, 25], [42, 77, 18], [27, 50, 11]]);
    expect(graphBudgetLadder(graphTierBudget(500)).every((b) => b.tokens === 32768)).toBe(true);
  });

  it('el texto objetivo del prompt escala con el tier (~55-80% del máximo)', () => {
    expect(buildArchitectureSystemPrompt('en', graphTierBudget(10))).toContain(
      'Aim for 14 to 20 nodes (maximum 25)',
    );
    expect(buildArchitectureSystemPrompt('en', graphTierBudget(120))).toContain(
      'Aim for 22 to 32 nodes (maximum 40)',
    );
    expect(buildArchitectureSystemPrompt('en', graphTierBudget(500))).toContain(
      'Aim for 33 to 48 nodes (maximum 60)',
    );
    expect(buildArchitectureSystemPrompt('es', graphTierBudget(120))).toContain('(máx 20)');
    expect(buildArchitectureSystemPrompt('es', graphTierBudget(500))).toContain(
      'Apunta a 33-48 nodos (máximo 60)',
    );
  });
});
