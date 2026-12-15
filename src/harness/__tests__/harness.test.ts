import { describe, expect, it, vi } from 'vitest';
import {
  buildHarnessSystemPrompt,
  compactConversationMemory,
  executeHarnessTool,
  runHarnessTurn,
  type HarnessContext,
  type HarnessToolExecutors,
} from '../index';

function makeContext(overrides: Partial<HarnessContext> = {}): HarnessContext {
  return {
    projectPath: '/tmp/demo',
    projectName: 'demo-app',
    knownPaths: ['src/main.ts', 'src/auth.ts'],
    graph: null,
    explanation: 'Aplicación de demostración.',
    referencesByFile: {
      'src/main.ts': ['src/auth.ts'],
    },
    ...overrides,
  };
}

describe('harness tools', () => {
  it('redacta secretos en search_code y read_file', async () => {
    const fakeToken = ['ghp', '_1234567890abcdefghijklmnopqrstuvwxyz1234'].join('');
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 3, text: `const token = "${fakeToken}";` },
      ]),
      readFile: vi.fn().mockResolvedValue(`line1\nconst key = "${fakeToken}";\nline3`),
    };
    const ctx = makeContext();

    const searchRes = await executeHarnessTool('search_code', { query: 'token' }, ctx, executors);
    expect(searchRes.trace.ok).toBe(true);
    expect(searchRes.redactedCount).toBeGreaterThan(0);
    expect(searchRes.output).not.toContain(fakeToken);

    const readRes = await executeHarnessTool(
      'read_file',
      { path: 'src/auth.ts', start_line: 1, end_line: 3 },
      ctx,
      executors
    );
    expect(readRes.trace.ok).toBe(true);
    expect(readRes.fileRead).toBe('src/auth.ts');
    expect(readRes.redactedCount).toBeGreaterThan(0);
    expect(readRes.output).not.toContain(fakeToken);
  });

  it('read_file excluye fragmentos de un bloque PEM cuando el rango empieza dentro', async () => {
    const content = [
      'export function boot() {',
      '-----BEGIN RSA PRIVATE KEY-----',
      'SYNTHETICBODYLINE-uno',
      'SYNTHETICBODYLINE-dos',
      '-----END RSA PRIVATE KEY-----',
      '}',
    ].join('\n');
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn(),
      readFile: vi.fn().mockResolvedValue(content),
    };
    const ctx = makeContext();

    const insideRes = await executeHarnessTool(
      'read_file',
      { path: 'src/auth.ts', start_line: 3, end_line: 5 },
      ctx,
      executors
    );
    expect(insideRes.trace.ok).toBe(true);
    expect(insideRes.output).not.toContain('SYNTHETICBODYLINE');
    expect(insideRes.output).not.toContain('BEGIN RSA PRIVATE KEY');
    const inside = JSON.parse(insideRes.output);
    expect(inside.start_line).toBe(3);
    expect(inside.content.split('\n')[0]).toMatch(/^3: /);

    const fullRes = await executeHarnessTool(
      'read_file',
      { path: 'src/auth.ts', start_line: 1, end_line: 6 },
      ctx,
      executors
    );
    const full = JSON.parse(fullRes.output);
    expect(fullRes.output).not.toContain('SYNTHETICBODYLINE');
    expect(full.content).toContain('2: [REDACTED_SECRET]');
    expect(full.content).toContain('6: }');
    expect(fullRes.redactedCount).toBeGreaterThan(0);
  });

  it('search_code conserva el marcador y la línea de fragmentos ya redactados en origen', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 3, text: '[REDACTED_SECRET]' },
      ]),
      readFile: vi.fn(),
    };
    const res = await executeHarnessTool('search_code', { query: 'SYNTHETICBODYLINE' }, makeContext(), executors);
    expect(res.trace.ok).toBe(true);
    expect(res.redactedCount).toBeGreaterThan(0);
    const parsed = JSON.parse(res.output);
    expect(parsed.hits[0].line).toBe(3);
    expect(parsed.hits[0].text).toBe('[REDACTED_SECRET]');
  });

  it('rechaza read_file para rutas fuera de knownPaths', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn(),
      readFile: vi.fn(),
    };
    const res = await executeHarnessTool('read_file', { path: '../.env' }, makeContext(), executors);
    expect(res.trace.ok).toBe(false);
    expect(executors.readFile).not.toHaveBeenCalled();
  });

  it('devuelve referencias salientes y entrantes con get_references', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn(),
      readFile: vi.fn(),
    };
    const res = await executeHarnessTool(
      'get_references',
      { path: 'src/auth.ts' },
      makeContext(),
      executors
    );
    expect(res.trace.ok).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.imported_by).toEqual(['src/main.ts']);
  });
});

describe('runHarnessTurn', () => {
  it('ejecuta un ciclo multi-ronda con herramienta y registra la traza completa', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 1, text: 'export function login() {}' },
      ]),
      readFile: vi.fn(),
    };

    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'search_code',
                      arguments: JSON.stringify({ query: 'login' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: 'La función `login` está en `src/auth.ts:1`.',
              },
            },
          ],
          usage: { prompt_tokens: 140, completion_tokens: 30, total_tokens: 170 },
        }),
      });

    const result = await runHarnessTurn({
      question: '¿Dónde está login?',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors,
      transport,
    });

    expect(result.answer).toContain('src/auth.ts:1');
    expect(result.trace.rounds).toBe(2);
    expect(result.trace.toolCalls).toHaveLength(1);
    expect(result.trace.toolCalls[0].name).toBe('search_code');
    expect(result.trace.totalTokens).toBe(290);
    expect(result.trace.usedFallback).toBe(false);
  });

  it('hace fallback a modo directo si el proveedor rechaza tools con HTTP 400', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ status: 400, body: 'tools not supported' })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: 'Respuesta directa.' } }],
        }),
      });

    const result = await runHarnessTurn({
      question: 'Resume el proyecto',
      model: 'some-openrouter-model',
      history: [],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.answer).toBe('Respuesta directa.');
    expect(result.trace.usedFallback).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1][0]).not.toHaveProperty('tools');
  });

  it('respeta AbortSignal antes de iniciar', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        signal: controller.signal,
        transport: vi.fn(),
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('incluye nombre de proyecto y resumen en buildHarnessSystemPrompt', () => {
    const prompt = buildHarnessSystemPrompt(makeContext());
    expect(prompt).toContain('demo-app');
    expect(prompt).toContain('Aplicación de demostración.');
  });

  it('sanea el historial con mensajes user consecutivos antes de enviarlo', async () => {
    let sentMessages: Array<{ role: string; content: unknown }> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      sentMessages = payload.messages as Array<{ role: string; content: unknown }>;
      return {
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: 'Respuesta saneada.' } }],
        }),
      };
    });

    const result = await runHarnessTurn({
      question: 'pregunta nueva',
      model: 'mistral-large-latest',
      history: [
        { role: 'user', content: 'primer mensaje' },
        { role: 'user', content: 'segundo mensaje consecutivo' },
        { role: 'assistant', content: 'respuesta intermedia' },
        { role: 'user', content: 'tercer mensaje' },
        { role: 'user', content: 'cuarto mensaje final del historial' },
      ],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.answer).toBe('Respuesta saneada.');
    const roles = sentMessages.map((message) => message.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    for (let i = 1; i < roles.length; i++) {
      expect(roles[i] === 'user' && roles[i - 1] === 'user').toBe(false);
    }
    expect(sentMessages[1].content).toBe('segundo mensaje consecutivo');
    expect(sentMessages[3].content).toBe('pregunta nueva');
  });

  it('no dispara el fallback sin tools si HTTP 422 ocurre en ronda 2', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 1, text: 'export function login() {}' },
      ]),
      readFile: vi.fn(),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'search_code',
                      arguments: JSON.stringify({ query: 'login' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce({ status: 422, body: 'unprocessable en ronda 2' });

    await expect(
      runHarnessTurn({
        question: '¿Dónde está login?',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    ).rejects.toThrow('HTTP 422');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('envía content vacío en el mensaje assistant con tool_calls', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 1, text: 'export function login() {}' },
      ]),
      readFile: vi.fn(),
    };
    let secondPayloadMessages: Array<{ role: string; content: unknown; tool_calls?: unknown }> =
      [];
    const transport = vi
      .fn()
      .mockImplementationOnce(async () => ({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'search_code',
                      arguments: JSON.stringify({ query: 'login' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      }))
      .mockImplementationOnce(async (payload: Record<string, unknown>) => {
        secondPayloadMessages = payload.messages as Array<{
          role: string;
          content: unknown;
          tool_calls?: unknown;
        }>;
        return {
          status: 200,
          body: JSON.stringify({
            choices: [{ message: { content: 'Respuesta final.' } }],
          }),
        };
      });

    const result = await runHarnessTurn({
      question: '¿Dónde está login?',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors,
      transport,
    });

    expect(result.answer).toBe('Respuesta final.');
    const assistantMessage = secondPayloadMessages.find(
      (message) => message.role === 'assistant' && message.tool_calls
    );
    expect(assistantMessage?.content).toBe('');
    expect(assistantMessage?.content).not.toBeNull();
  });

  it('omite get_references en payload.tools cuando referencesByFile está vacío', async () => {
    let sentTools: Array<{ function: { name: string } }> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      sentTools = (payload.tools ?? []) as Array<{ function: { name: string } }>;
      return {
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: 'Respuesta sin referencias.' } }],
        }),
      };
    });

    const result = await runHarnessTurn({
      question: 'Resume el proyecto',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext({ referencesByFile: {} }),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.answer).toBe('Respuesta sin referencias.');
    const toolNames = sentTools.map((tool) => tool.function.name);
    expect(toolNames).not.toContain('get_references');
    expect(toolNames).toContain('search_code');
    expect(toolNames).toContain('read_file');
  });

  it('lanza el error de tiempo agotado cuando el transport supera timeoutMs', async () => {
    const transport = vi.fn(
      (_payload: Record<string, unknown>, signal?: AbortSignal) =>
        new Promise<{ status: number; body: string }>((_resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('el transporte no debió completarse'));
          }, 200);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true }
          );
        })
    );
    const turnOptions = {
      question: 'Hola',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
      timeoutMs: 20,
    } as unknown as Parameters<typeof runHarnessTurn>[0];

    await expect(runHarnessTurn(turnOptions)).rejects.toThrow(
      'Tiempo de espera agotado al consultar el modelo.'
    );
    await expect(runHarnessTurn(turnOptions)).rejects.not.toMatchObject({
      name: 'AbortError',
    });
  });

  it('inyecta conversationSummary en el system prompt y compacta turnos antiguos', async () => {
    const prompt = buildHarnessSystemPrompt(
      makeContext({ conversationSummary: '- auth vive en src/auth.ts' })
    );
    expect(prompt).toContain('MEMORIA COMPACTA DE TURNOS ANTERIORES');
    expect(prompt).toContain('auth vive en src/auth.ts');

    const transport = vi.fn().mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: '- login en src/auth.ts\n- DB en SQLite' } }],
      }),
    });
    const summary = await compactConversationMemory({
      previousSummary: '- login en src/auth.ts',
      messagesToCompact: [
        { role: 'user', content: '¿Qué DB usa?' },
        { role: 'assistant', content: 'Usa SQLite.' },
      ],
      model: 'mistral-large-latest',
      transport,
    });
    expect(summary).toContain('SQLite');
  });
});
