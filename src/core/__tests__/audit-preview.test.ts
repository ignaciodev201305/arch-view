import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAuditPreview,
  effectiveCustomInstructions,
  isAuditApprovalCurrent,
} from '../source-excerpt';
import {
  buildArchitectureSystemPrompt,
  buildUserPrompt,
  callMistralApi,
  generateArchitectureGraph,
  MISTRAL_API_URL,
  OPENROUTER_API_URL,
} from '../mistral-client';
import type { AiProvider, ArchitectureGraph, ProjectScan } from '../../types';

/**
 * Regresión del punto 5: la vista previa aprobada y el envío inicial deben
 * salir del mismo snapshot (proveedor, modelo, prompts) y cualquier cambio
 * posterior debe invalidar la aprobación. Transporte simulado vía el proxy
 * `mistral_chat` mockeado; sin red ni claves reales.
 */

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => mocks.invoke(command, args),
}));

const scan: ProjectScan = {
  projectPath: '/synthetic/demo',
  projectName: 'demo',
  treeHash: 'treehash-v1',
  files: [],
  readme: '# Demo sintético',
  readmePath: 'README.md',
  excludedSensitiveCount: 1,
  totalFilesScanned: 3,
};

const treeText = 'src/main.ts\nsrc/db.ts';
const sourceFilesText = '=== src/main.ts ===\ncontenido sintético';
const knownPaths = new Set(['src/main.ts', 'src/db.ts']);

const validGraph: ArchitectureGraph = {
  explanation: 'Grafo sintético válido para la prueba de transporte.',
  groups: [{ id: 'core', label: 'Core' }],
  nodes: [
    { id: 'main', label: 'Main', groupId: 'core', shape: 'box', path: 'src/main.ts', summary: 'Entrada' },
    { id: 'database', label: 'Database', groupId: 'core', shape: 'database', path: 'src/db.ts', summary: 'Datos' },
  ],
  edges: [
    { from: 'main', to: 'database', label: 'queries', style: 'solid', evidencePath: 'src/main.ts' },
  ],
};

interface PreparedScenario {
  provider: AiProvider;
  model: string;
  rawInstructions: string;
  systemPrompt: string;
  userPrompt: string;
  preview: ReturnType<typeof buildAuditPreview>;
}

/** Construye el snapshot igual que `prepare()` en use-diagram.ts. */
function prepareScenario(
  provider: AiProvider,
  model: string,
  rawInstructions: string,
  overrides: { scanOverride?: ProjectScan; excerptOverride?: string } = {}
): PreparedScenario {
  const effectiveScan = overrides.scanOverride ?? scan;
  const systemPrompt = buildArchitectureSystemPrompt();
  const userPrompt = buildUserPrompt({
    projectName: effectiveScan.projectName,
    treeText,
    readme: '# Demo sintético',
    sourceFilesText,
    customInstructions: rawInstructions,
  });
  const preview = buildAuditPreview(
    effectiveScan,
    ['src/main.ts'],
    ['src/db.ts'],
    ['src/main.ts'],
    1234,
    {
      redactedSecretCount: 0,
      payloadTree: treeText,
      payloadReadme: '# Demo sintético',
      payloadIndex: 'índice sintético',
      payloadExcerpts: overrides.excerptOverride ?? sourceFilesText,
      provider,
      model,
      customInstructions: rawInstructions,
      systemPrompt,
      userPrompt,
    }
  );
  return { provider, model, rawInstructions, systemPrompt, userPrompt, preview };
}

function proxyCallAt(index: number) {
  const calls = mocks.invoke.mock.calls as Array<[string, Record<string, unknown>]>;
  const [command, args] = calls[index];
  return { command, args: args as { body: Record<string, unknown>; provider: string | null } };
}

describe('snapshot de auditoría (punto 5)', () => {
  it('guarda proveedor, modelo, instrucciones efectivas y prompts exactos', () => {
    const s = prepareScenario('openrouter', 'anthropic/claude-sonnet-4', '  Enfócate en src/main.ts  ');
    expect(s.preview.projectPath).toBe('/synthetic/demo');
    expect(s.preview.provider).toBe('openrouter');
    expect(s.preview.model).toBe('anthropic/claude-sonnet-4');
    expect(s.preview.customInstructions).toBe('Enfócate en src/main.ts');
    expect(s.preview.systemPrompt).toBe(s.systemPrompt);
    expect(s.preview.userPrompt).toBe(s.userPrompt);
    expect(s.preview.userPrompt).toContain('INSTRUCCIONES PERSONALIZADAS DEL USUARIO');
    expect(s.preview.userPrompt).toContain('Enfócate en src/main.ts');
    expect(s.preview.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('la huella es determinista y cambia ante cualquier cambio del snapshot', () => {
    const base = prepareScenario('mistral', 'mistral-large-latest', 'instrucciones A');
    const same = prepareScenario('mistral', 'mistral-large-latest', 'instrucciones A');
    expect(same.preview.fingerprint).toBe(base.preview.fingerprint);

    const variants: Array<[string, PreparedScenario]> = [
      ['proveedor', prepareScenario('openrouter', 'mistral-large-latest', 'instrucciones A')],
      ['modelo', prepareScenario('mistral', 'codestral-latest', 'instrucciones A')],
      ['instrucciones', prepareScenario('mistral', 'mistral-large-latest', 'instrucciones B')],
      [
        'proyecto',
        prepareScenario('mistral', 'mistral-large-latest', 'instrucciones A', {
          scanOverride: { ...scan, projectPath: '/synthetic/other' },
        }),
      ],
      [
        'árbol',
        prepareScenario('mistral', 'mistral-large-latest', 'instrucciones A', {
          scanOverride: { ...scan, treeHash: 'treehash-v2' },
        }),
      ],
      [
        'contenido',
        prepareScenario('mistral', 'mistral-large-latest', 'instrucciones A', {
          excerptOverride: 'otro contenido',
        }),
      ],
    ];
    for (const [label, variant] of variants) {
      expect(variant.preview.fingerprint, label).not.toBe(base.preview.fingerprint);
    }
  });

  it('la aprobación solo sigue vigente si nada cambió', () => {
    const s = prepareScenario('openrouter', 'anthropic/claude-sonnet-4', '  instrucciones A  ');
    const current = {
      projectPath: '/synthetic/demo',
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4',
      customInstructions: 'instrucciones A',
      treeHash: 'treehash-v1',
    };
    expect(isAuditApprovalCurrent(s.preview, current)).toBe(true);
    expect(isAuditApprovalCurrent(s.preview, { ...current, projectPath: '/synthetic/other' })).toBe(false);
    expect(isAuditApprovalCurrent(s.preview, { ...current, provider: 'mistral' })).toBe(false);
    expect(isAuditApprovalCurrent(s.preview, { ...current, model: 'openai/gpt-4.1-mini' })).toBe(false);
    expect(isAuditApprovalCurrent(s.preview, { ...current, customInstructions: 'instrucciones B' })).toBe(false);
    expect(isAuditApprovalCurrent(s.preview, { ...current, treeHash: 'treehash-v2' })).toBe(false);
    // Sin treeHash aportado no se compara el árbol.
    expect(isAuditApprovalCurrent(s.preview, { ...current, treeHash: undefined })).toBe(true);
  });

  it('las instrucciones efectivas se recortan igual en prompt y en vista previa', () => {
    expect(effectiveCustomInstructions('   ')).toBe('');
    expect(effectiveCustomInstructions(undefined)).toBe('');
    const long = 'x'.repeat(1500);
    expect(effectiveCustomInstructions(long)).toHaveLength(1000);
    const s = prepareScenario('mistral', 'mistral-large-latest', long);
    expect(s.preview.customInstructions).toHaveLength(1000);
    expect(s.userPrompt).toContain('x'.repeat(1000));
    expect(s.userPrompt).not.toContain('x'.repeat(1001));
    // Cambiar solo lo que quedaría truncado no altera lo aprobado.
    expect(
      isAuditApprovalCurrent(s.preview, {
        projectPath: '/synthetic/demo',
        provider: 'mistral',
        model: 'mistral-large-latest',
        customInstructions: `${'x'.repeat(1000)}-resto-distinto`,
      })
    ).toBe(true);
  });
});

describe('envío inicial desde el snapshot aprobado (transporte simulado)', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.invoke.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: JSON.stringify(validGraph) } }],
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['mistral', 'mistral-large-latest'],
    ['openrouter', 'anthropic/claude-sonnet-4'],
  ] as Array<[AiProvider, string]>)(
    'con %s el destino y el contexto capturados coinciden con lo aprobado',
    async (provider, model) => {
      const s = prepareScenario(provider, model, 'Prioriza src/main.ts');

      const graph = await generateArchitectureGraph({
        apiKey: '__TAURI_PROXY__',
        provider: s.preview.provider,
        model: s.preview.model,
        systemPrompt: s.preview.systemPrompt,
        userPrompt: s.preview.userPrompt,
        projectName: scan.projectName,
        treeText,
        readme: '# Demo sintético',
        sourceFilesText,
        customInstructions: s.preview.customInstructions,
        knownPaths,
      });

      expect(graph.nodes).toHaveLength(2);
      expect(mocks.invoke).toHaveBeenCalledTimes(1);
      const { command, args } = proxyCallAt(0);
      expect(command).toBe('mistral_chat');
      expect(args.provider).toBe(provider);
      const body = args.body as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.model).toBe(model);
      expect(body.messages[0]).toEqual({ role: 'system', content: s.preview.systemPrompt });
      expect(body.messages[1]).toEqual({ role: 'user', content: s.preview.userPrompt });
      expect(body.messages[1].content).toContain('Prioriza src/main.ts');
    }
  );

  it('sin prompts del snapshot, el fallback construye el mismo prompt con instrucciones', async () => {
    await generateArchitectureGraph({
      apiKey: '__TAURI_PROXY__',
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4',
      projectName: scan.projectName,
      treeText,
      readme: null,
      sourceFilesText,
      customInstructions: 'Solo módulos core',
      knownPaths,
    });
    const { args } = proxyCallAt(0);
    expect(args.provider).toBe('openrouter');
    const body = args.body as { messages: Array<{ content: string }> };
    expect(body.messages[0].content).toBe(buildArchitectureSystemPrompt());
    expect(body.messages[1].content).toContain('Solo módulos core');
  });

  it('la llamada directa usa la URL del proveedor indicado', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchMock);

    await callMistralApi('synthetic-key', 'm1', 'sys', 'user', {}, undefined, 'openrouter');
    await callMistralApi('synthetic-key', 'm2', 'sys', 'user', {}, undefined, 'mistral');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const fetchCalls = fetchMock.mock.calls as unknown[][];
    expect(String(fetchCalls[0][0])).toBe(OPENROUTER_API_URL);
    expect(String(fetchCalls[1][0])).toBe(MISTRAL_API_URL);
  });
});
