import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_WIKI_MARKDOWN_CHARS,
  buildSubsystemWikiJsonSchema,
  generateSubsystemWiki,
  parseSubsystemWiki,
} from '../mistral-client';

const knownPaths = new Set(['src/main.ts', 'src/db.ts']);

function validGraph() {
  return {
    explanation: 'Subsystem graph used for security tests.',
    groups: [{ id: 'core', label: 'Core' }],
    nodes: [
      {
        id: 'main', label: 'Main', groupId: 'core', shape: 'box',
        path: 'src/main.ts', summary: 'Entry point of the application.',
      },
      {
        id: 'db', label: 'DB', groupId: 'core', shape: 'database',
        path: 'src/db.ts', summary: 'Database access layer.',
      },
    ],
    edges: [
      { from: 'main', to: 'db', label: 'reads', style: 'solid', evidencePath: 'src/main.ts' },
    ],
  };
}

describe('parseSubsystemWiki markdown bounds', () => {
  it('accepts normal markdown', () => {
    const result = parseSubsystemWiki(
      { markdown: '## Propósito\nDocumentación normal del subsistema.', graph: validGraph() },
      knownPaths
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.markdown).toContain('Propósito');
      expect(result.graph.nodes).toHaveLength(2);
    }
  });

  it('accepts markdown exactly at the cap', () => {
    const result = parseSubsystemWiki(
      { markdown: 'a'.repeat(MAX_WIKI_MARKDOWN_CHARS), graph: validGraph() },
      knownPaths
    );
    expect(result.ok).toBe(true);
  });

  it('rejects markdown over MAX_WIKI_MARKDOWN_CHARS with a clear validation error', () => {
    const oversized = 'a'.repeat(MAX_WIKI_MARKDOWN_CHARS + 1);
    const result = parseSubsystemWiki({ markdown: oversized, graph: validGraph() }, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const joined = result.errors.join('; ');
      expect(joined).toContain('markdown');
      expect(joined).toContain(String(MAX_WIKI_MARKDOWN_CHARS));
    }
  });

  it('rejects wildly oversized markdown (over 100KB) without throwing', () => {
    const huge = 'x'.repeat(500_000);
    const result = parseSubsystemWiki({ markdown: huge, graph: validGraph() }, knownPaths, 'en');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join('; ')).toContain('exceeds the maximum');
    }
  });
});

describe('buildSubsystemWikiJsonSchema bounds', () => {
  it('includes maxLength on the markdown property', () => {
    const schema = buildSubsystemWikiJsonSchema() as {
      schema: { properties: { markdown: { type: string; maxLength?: number } } };
    };
    expect(schema.schema.properties.markdown.type).toBe('string');
    expect(schema.schema.properties.markdown.maxLength).toBe(MAX_WIKI_MARKDOWN_CHARS);
    expect(schema.schema.properties.markdown.maxLength).toBe(100_000);
  });
});

describe('generateSubsystemWiki repair prompt bounds', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const wikiParams = {
    apiKey: 'test-key',
    model: 'test-model',
    projectName: 'demo',
    groupLabel: 'Services',
    focusPaths: ['src/main.ts'],
    treeText: 'src/main.ts\nsrc/db.ts',
    sourceFilesText: 'src/main.ts: contenido',
    knownPaths,
  };

  function mistralResponse(payload: unknown) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
      text: async () => '',
    };
  }

  function requestBodyAt(fetchMock: ReturnType<typeof vi.fn>, index: number) {
    const calls = (fetchMock as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const init = calls[index][1] as { body: string };
    return JSON.parse(init.body) as { messages: Array<{ content: string }> };
  }

  it('truncates an oversized failed response before embedding it in the repair prompt', async () => {
    // ~300KB de markdown con líneas distinguibles para verificar el corte.
    const hugeMarkdown = Array.from(
      { length: 3000 },
      (_, i) => `LINEA_${i}_${'y'.repeat(90)}`
    ).join('\n');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mistralResponse({ markdown: hugeMarkdown, graph: validGraph() }))
      .mockResolvedValueOnce(
        mistralResponse({ markdown: '## Propósito\nRespuesta válida.', graph: validGraph() })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateSubsystemWiki(wikiParams);

    expect(result.markdown).toBe('## Propósito\nRespuesta válida.');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const repairPrompt = requestBodyAt(fetchMock, 1).messages[1].content;
    expect(repairPrompt).toContain('INTENTO ANTERIOR FALLIDO');
    expect(repairPrompt).toContain('ERRORES DE VALIDACIÓN');
    // La respuesta fallida enorme no se reenvía verbo a verbo: queda acotada.
    expect(repairPrompt).toContain('truncated');
    expect(repairPrompt.length).toBeLessThan(25_000);
    // El inicio del markdown cabe; el contenido más allá del tope no aparece.
    expect(repairPrompt).toContain('LINEA_0_');
    expect(repairPrompt).not.toContain('LINEA_2000_');
    expect(repairPrompt).not.toContain(hugeMarkdown);
  });

  it('keeps small failed responses intact in the repair prompt', async () => {
    const smallInvalid = { markdown: '   ', graph: { ...validGraph(), nodes: [] } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mistralResponse(smallInvalid))
      .mockResolvedValueOnce(
        mistralResponse({ markdown: '## Propósito\nRespuesta válida.', graph: validGraph() })
      );
    vi.stubGlobal('fetch', fetchMock);

    await generateSubsystemWiki(wikiParams);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const repairPrompt = requestBodyAt(fetchMock, 1).messages[1].content;
    expect(repairPrompt).toContain('INTENTO ANTERIOR FALLIDO');
    expect(repairPrompt).not.toContain('truncated');
    expect(repairPrompt).toContain('"markdown"');
  });
});
