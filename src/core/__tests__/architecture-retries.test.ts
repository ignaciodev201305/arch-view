import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateArchitectureGraph } from '../mistral-client';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const params = {
  apiKey: '__TAURI_PROXY__',
  model: 'test-model',
  projectName: 'demo',
  treeText: 'main.ts',
  sourceFilesText: '',
  readme: null,
  userPrompt: 'Contexto aprobado',
  knownPaths: new Set(['main.ts']),
};

function graph(count = 1) {
  return {
    explanation: 'Arquitectura de prueba',
    groups: [],
    nodes: Array.from({ length: count }, (_, i) => ({
      id: `node_${i}`, label: 'Entrada', groupId: null, shape: 'box',
      path: 'main.ts', summary: 'Controla la aplicación.',
    })),
    edges: [],
  };
}

function reply(content: string, finishReason?: string) {
  invoke.mockResolvedValueOnce({
    status: 200,
    body: JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }] }),
  });
}

afterEach(() => invoke.mockReset());

describe('reintentos de arquitectura por el proxy de escritorio', () => {
  it('reduce los límites ante exceso y truncamiento sin repetir el JSON fallido', async () => {
    reply(JSON.stringify({ ...graph(61), explanation: 'MARCADOR_PRIVADO' }));
    reply('{"edges": [{"label":"MARCADOR_TRUNCADO', 'length');
    reply(JSON.stringify(graph()), 'stop');
    const onStage = vi.fn();
    await expect(generateArchitectureGraph({ ...params, onStage })).resolves.toEqual(graph());
    expect(onStage).toHaveBeenCalledWith('repairing', expect.stringContaining('truncada'));
    expect(invoke).toHaveBeenCalledTimes(3);
    const budgets = invoke.mock.calls.map(([, { body }], index) => {
      expect(body.messages[1].content).toBe(params.userPrompt);
      expect(JSON.stringify(body)).not.toContain('MARCADOR_');
      // Los tokens del tier no degradan entre intentos.
      expect(body.max_tokens).toBe(16384);
      const { nodes, edges } = body.response_format.json_schema.schema.properties;
      if (index > 0) {
        expect(body.messages[0].content).not.toContain('14-22');
        expect(body.messages[0].content).toContain(`${nodes.maxItems} nodos y ${edges.maxItems} conexiones`);
      }
      return [nodes.maxItems, edges.maxItems];
    });
    expect(budgets).toEqual([[25, 45], [18, 32], [11, 20]]);
  });

  it('preserva texto JSON válido y limpia rutas y conexiones sin evidencia real', async () => {
    const valid = graph();
    valid.explanation = 'Ejemplo de sintaxis ```json [1,]``` en el texto.';
    reply(JSON.stringify({
      ...valid,
      nodes: [{ ...valid.nodes[0], path: 'inventado.ts' }],
      edges: [{ from: 'node_0', to: 'missing', label: 'llama' }],
    }));
    await expect(generateArchitectureGraph(params)).resolves.toEqual({
      ...valid, nodes: [{ ...valid.nodes[0], path: null }],
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('conserva json_object tras un rechazo y aplica los límites localmente', async () => {
    invoke.mockResolvedValueOnce({ status: 422, body: 'unsupported schema' });
    reply(JSON.stringify(graph(26)));
    reply(JSON.stringify({ ...graph(), edges: Array(33).fill({ from: 'node_0', to: 'node_0' }) }));
    reply(JSON.stringify(graph()));
    await expect(generateArchitectureGraph({ ...params, locale: 'en' })).resolves.toEqual(graph());
    expect(invoke.mock.calls.map(([, { body }]) => body.response_format.type))
      .toEqual(['json_schema', 'json_object', 'json_object', 'json_object']);
    expect(invoke.mock.calls[3][1].body.messages[0].content).toContain('11 nodes and 20 edges');
  });

  it('distingue JSON inválido, límite de tokens y errores estructurales al agotar los intentos', async () => {
    reply('{"edges":[{"label":"NO_MOSTRAR');
    reply(JSON.stringify(graph()), 'length');
    reply(JSON.stringify({ ...graph(), explanation: '' }));
    const result = generateArchitectureGraph(params);
    await expect(result).rejects.toThrow(/JSON inválido.*truncada.*explanation/);
    await expect(result).rejects.not.toThrow(/NO_MOSTRAR/);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});

describe('reparación de relaciones sin reconstruir los nodos', () => {
  const base = graph(16);
  base.nodes.forEach((node, i) => { node.path = 'src/' + i + '.ts'; });
  const edge = (i: number) => ({
    from: 'node_' + i, to: 'node_' + (i+1), label: 'importa', style: 'solid', evidencePath: base.nodes[i].path,
  });
  const edges = Array.from({ length: 15 }, (_, i) => edge(i));
  const paths = base.nodes.map(node => node.path);
  const context = {
    ...params, knownPaths: new Set(paths), userPrompt: paths.join('\n'),
    relations: [{ fromPath: paths[0], toPath: paths[1], kind: 'import' as const }],
  };

  it.each([
    ['vacío', []], ['IDs inválidos', [{ ...edge(0), from: 'inventado' }]],
    ['solo bucles', [{ ...edge(0), to: 'node_0' }]],
    ['claves incorrectas', [{ source: 'node_0', target: 'node_1' }]],
    ['nodos aislados con referencias conocidas', [edge(5)]],
  ] as const)('repara un grafo con %s', async (_, initial) => {
    reply(JSON.stringify({ ...base, edges: initial }));
    reply(JSON.stringify({ edges, independent: false }));
    const onQuality = vi.fn();
    const out = await generateArchitectureGraph({ ...context, onQuality });
    expect(out.nodes).toEqual(base.nodes);
    expect(out.edges).toEqual(expect.arrayContaining(edges));
    expect(invoke).toHaveBeenCalledTimes(2);
    const { body } = invoke.mock.calls[1][1];
    const props = body.response_format.json_schema.schema.properties;
    expect(props.nodes).toBeUndefined();
    expect(props.edges.items.properties.from.enum).toEqual(base.nodes.map(n => n.id));
    expect(body.messages[1].content).toBe(context.userPrompt);
    expect(body.messages[0].content).toContain('"kind":"import"');
    expect(onQuality.mock.calls[1][0]).toMatchObject({ repair: true, isolatedNodeCount: 0, connectedComponents: 1 });
    expect(JSON.stringify(onQuality.mock.calls)).not.toContain('src/');
  });

  it('impide guardar un falso conjunto independiente y respeta el tope global', async () => {
    reply(JSON.stringify(base));
    reply(JSON.stringify({ independent: true, edges: [] }));
    reply(JSON.stringify({ independent: false, edges: [{ ...edge(0), evidencePath: 'inventada.ts' }] }));
    await expect(generateArchitectureGraph(context)).rejects.toThrow('Conexiones insuficientes');
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('admite herramientas independientes tras confirmación sin referencias contradictorias', async () => {
    reply(JSON.stringify(base));
    reply(JSON.stringify({ independent: true, edges: [] }));
    await expect(generateArchitectureGraph({ ...context, relations: [] })).resolves.toEqual(base);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('no acepta cero nodos y conserva las relaciones válidas al reparar descartes', async () => {
    reply(JSON.stringify(graph(0)));
    reply(JSON.stringify({ ...base, edges: [edge(0), {}, {}] }));
    reply(JSON.stringify({ independent: false, edges: edges.slice(1) }));
    const onQuality = vi.fn();
    const out = await generateArchitectureGraph({ ...context, onQuality });
    expect(out.edges).toEqual(edges);
    expect(onQuality.mock.calls[1][0]).toMatchObject({ invalidEndpoints: 2, droppedEdgeCount: 2 });
  });
});

it('conecta dos islas sin huérfanos en una sola respuesta usando solo referencias aprobadas', async () => {
  const base = graph(4);
  const paths = base.nodes.map((n, i) => n.path = 'src/' + i + '.ts');
  const edges = [0, 2].map(i => ({
    from: 'node_' + i, to: 'node_' + (i + 1), label: 'usa', style: 'solid', evidencePath: paths[i],
  }));
  reply(JSON.stringify({...base, edges}));
  const onQuality = vi.fn();
  const out = await generateArchitectureGraph({
    ...params, knownPaths: new Set(paths), userPrompt: paths.slice(0, 3).join('\n'), onQuality,
    relations: [
      { fromPath: paths[1], toPath: paths[2], kind: 'import' },
      { fromPath: paths[3], toPath: paths[0], kind: 'call' },
    ],
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(out.edges).toHaveLength(3);
  expect(out.edges[2]).toMatchObject({ from:'node_1', to:'node_2', evidencePath:paths[1] });
  expect(onQuality.mock.calls[0][0]).toMatchObject({connectedComponents:1, droppedEdgeCount:0});
});
