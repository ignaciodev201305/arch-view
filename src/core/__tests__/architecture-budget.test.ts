import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchitectureGraph } from '../../types';
import { generateArchitectureGraph } from '../mistral-client';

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
    const { properties } = firstRequestBody(fetchMock).response_format.json_schema.schema;
    expect(properties.nodes.maxItems).toBe(25);
    expect(properties.edges.maxItems).toBe(45);
    expect(properties.groups.maxItems).toBe(15);
    expect(properties.nodes.items.properties.summary.maxLength).toBe(600);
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
