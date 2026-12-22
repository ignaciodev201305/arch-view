import { describe, expect, it, vi } from 'vitest';
import {
  buildHarnessSystemPrompt,
  buildSynthesisInstruction,
  classifyResponse,
  compactConversationMemory,
  executeHarnessTool,
  normalizeAssistantContent,
  normalizeFinishReason,
  runHarnessTurn,
  type HarnessContext,
  type HarnessResult,
  type HarnessToolExecutors,
  type TurnTrace,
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

/** Narrowing helper: falla la prueba si el resultado es un fallo tipado. */
function expectSuccess(result: HarnessResult): Extract<HarnessResult, { ok: true }> {
  if (!result.ok) {
    throw new Error(`Se esperaba éxito, se recibió fallo ${result.error.kind}: ${result.error.message}`);
  }
  return result;
}

/** Narrowing helper: falla la prueba si el resultado es exitoso. */
function expectFailure(result: HarnessResult): Extract<HarnessResult, { ok: false }> {
  if (result.ok) {
    throw new Error(`Se esperaba fallo, se recibió éxito: ${result.answer}`);
  }
  return result;
}

function makeToolCallResponse(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
      ...(usage ? { usage } : {}),
    }),
  };
}

function makeTextResponse(
  content: string | null,
  finishReason = 'stop',
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      choices: [{ finish_reason: finishReason, message: { content } }],
      ...(usage ? { usage } : {}),
    }),
  };
}

/** Respuesta cruda con un `message` arbitrario (bloques, campos de razonamiento…). */
function makeRawResponse(
  message: Record<string, unknown>,
  finishReason = 'stop'
): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      choices: [{ finish_reason: finishReason, message }],
    }),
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
      .mockResolvedValueOnce(
        makeToolCallResponse(
          [{ id: 'call_1', name: 'search_code', args: { query: 'login' } }],
          { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        )
      )
      .mockResolvedValueOnce(
        makeTextResponse('La función `login` está en `src/auth.ts:1`.', 'stop', {
          prompt_tokens: 140,
          completion_tokens: 30,
          total_tokens: 170,
        })
      );

    const result = expectSuccess(
      await runHarnessTurn({
        question: '¿Dónde está login?',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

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
      .mockResolvedValueOnce(makeTextResponse('Respuesta directa.'));

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Resume el proyecto',
        model: 'some-openrouter-model',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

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
      return makeTextResponse('Respuesta saneada.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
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
      })
    );

    expect(result.answer).toBe('Respuesta saneada.');
    const roles = sentMessages.map((message) => message.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    for (let i = 1; i < roles.length; i++) {
      expect(roles[i] === 'user' && roles[i - 1] === 'user').toBe(false);
    }
    expect(sentMessages[1].content).toBe('segundo mensaje consecutivo');
    expect(sentMessages[3].content).toBe('pregunta nueva');
  });

  it('HTTP 422 en ronda 2 devuelve fallo tipado http_error sin fallback', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 1, text: 'export function login() {}' },
      ]),
      readFile: vi.fn(),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeToolCallResponse([{ id: 'call_1', name: 'search_code', args: { query: 'login' } }])
      )
      .mockResolvedValueOnce({ status: 422, body: 'unprocessable en ronda 2' });

    const result = expectFailure(
      await runHarnessTurn({
        question: '¿Dónde está login?',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

    expect(result.error.kind).toBe('http_error');
    expect(result.error.message).toContain('HTTP 422');
    expect(result.trace.usedFallback).toBe(false);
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
      .mockImplementationOnce(async () =>
        makeToolCallResponse([{ id: 'call_1', name: 'search_code', args: { query: 'login' } }])
      )
      .mockImplementationOnce(async (payload: Record<string, unknown>) => {
        secondPayloadMessages = payload.messages as Array<{
          role: string;
          content: unknown;
          tool_calls?: unknown;
        }>;
        return makeTextResponse('Respuesta final.');
      });

    const result = expectSuccess(
      await runHarnessTurn({
        question: '¿Dónde está login?',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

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
      return makeTextResponse('Respuesta sin referencias.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Resume el proyecto',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext({ referencesByFile: {} }),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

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

    const transport = vi.fn().mockResolvedValue(
      makeTextResponse('- login en src/auth.ts\n- DB en SQLite')
    );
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

// ---------------------------------------------------------------------------
// Fase 1 · Diagnóstico por petición y clasificación
// ---------------------------------------------------------------------------

describe('normalizeFinishReason', () => {
  it('normaliza valores conocidos y desconocidos', () => {
    expect(normalizeFinishReason('stop')).toBe('stop');
    expect(normalizeFinishReason('length')).toBe('length');
    expect(normalizeFinishReason('tool_calls')).toBe('tool_calls');
    expect(normalizeFinishReason('content_filter')).toBe('content_filter');
    expect(normalizeFinishReason('algo_raro')).toBe('unknown');
    expect(normalizeFinishReason(null)).toBe('unknown');
    expect(normalizeFinishReason(undefined)).toBe('unknown');
  });
});

describe('classifyResponse', () => {
  it('texto útil sin acciones → answer', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: true,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'stop',
      })
    ).toBe('answer');
  });

  it('texto útil con finish_reason length → answer_partial', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: true,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'length',
      })
    ).toBe('answer_partial');
  });

  it('llamadas válidas durante investigación → tool_calls (aun con texto vacío)', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 2,
        toolsAllowed: true,
        finishReason: 'tool_calls',
      })
    ).toBe('tool_calls');
  });

  it('mensaje válido sin texto ni acciones → provider_empty', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'stop',
      })
    ).toBe('provider_empty');
  });

  it('corte por longitud sin texto → provider_empty (recuperable)', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'length',
      })
    ).toBe('provider_empty');
  });

  it('llamadas durante el cierre → tools_out_of_phase', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 1,
        toolsAllowed: false,
        finishReason: 'tool_calls',
      })
    ).toBe('tools_out_of_phase');
  });

  it('filtro de contenido → blocked', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'content_filter',
      })
    ).toBe('blocked');
  });

  it('sin primera opción o sin mensaje → protocol_error', () => {
    expect(
      classifyResponse({
        hasChoice: false,
        hasMessage: false,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'unknown',
      })
    ).toBe('protocol_error');
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: false,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: true,
        finishReason: 'unknown',
      })
    ).toBe('protocol_error');
  });
});

describe('runHarnessTurn · diagnóstico de intentos', () => {
  it('registra cada envío con fase, ronda, finish_reason, texto y tokens', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([
        { path: 'src/auth.ts', line: 1, text: 'export function login() {}' },
      ]),
      readFile: vi.fn(),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeToolCallResponse(
          [{ id: 'call_1', name: 'search_code', args: { query: 'login' } }],
          { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        )
      )
      .mockResolvedValueOnce(
        makeTextResponse('La función está en `src/auth.ts:1`.', 'stop', {
          prompt_tokens: 140,
          completion_tokens: 30,
          total_tokens: 170,
        })
      );

    const result = await runHarnessTurn({
      question: '¿Dónde está login?',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors,
      transport,
    });

    const attempts = result.trace.attempts;
    expect(attempts).toHaveLength(2);

    expect(attempts![0].phase).toBe('investigation');
    expect(attempts![0].requestIndex).toBe(1);
    expect(attempts![0].round).toBe(1);
    expect(attempts![0].httpStatus).toBe(200);
    expect(attempts![0].finishReason).toBe('tool_calls');
    expect(attempts![0].hasText).toBe(false);
    expect(attempts![0].toolCallsRequested).toBe(1);
    expect(attempts![0].toolCallsExecuted).toBe(1);
    expect(attempts![0].promptTokens).toBe(100);
    expect(attempts![0].completionTokens).toBe(20);

    expect(attempts![1].phase).toBe('investigation');
    expect(attempts![1].requestIndex).toBe(2);
    expect(attempts![1].round).toBe(2);
    expect(attempts![1].finishReason).toBe('stop');
    expect(attempts![1].hasText).toBe(true);
    expect(attempts![1].toolCallsRequested).toBe(0);
    expect(attempts![1].toolCallsExecuted).toBe(0);

    expect(result.trace.outcome).toBe('answered');
    expect(result.trace.recoveryCount).toBe(0);
    expect(result.trace.closeCause).toBeTruthy();
  });

  it('distingue dato ausente de cero en tokens', async () => {
    const transport = vi.fn().mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'Respuesta sin usage.' } }],
      }),
    });

    const result = await runHarnessTurn({
      question: 'Hola',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.trace.attempts).toHaveLength(1);
    expect(result.trace.attempts![0].promptTokens).toBeNull();
    expect(result.trace.attempts![0].completionTokens).toBeNull();
    expect(result.trace.promptTokens).toBe(0);
    expect(result.trace.totalTokens).toBe(0);
  });

  it('registra el envío rechazado y el fallback como intentos separados', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ status: 400, body: 'tools not supported' })
      .mockResolvedValueOnce(makeTextResponse('Respuesta directa.'));

    const result = await runHarnessTurn({
      question: 'Resume el proyecto',
      model: 'some-openrouter-model',
      history: [],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.trace.usedFallback).toBe(true);
    expect(result.trace.attempts).toHaveLength(2);
    expect(result.trace.attempts![0].phase).toBe('investigation');
    expect(result.trace.attempts![0].httpStatus).toBe(400);
    expect(result.trace.attempts![1].phase).toBe('fallback');
    expect(result.trace.attempts![1].httpStatus).toBe(200);
    expect(result.trace.attempts![1].hasText).toBe(true);
  });

  it('marca answered_partial cuando finish_reason es length con texto', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse('Respuesta truncada por longitud.', 'length'));

    const result = await runHarnessTurn({
      question: 'Explica todo',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    expect(result.trace.outcome).toBe('answered_partial');
    expect(result.trace.attempts![0].finishReason).toBe('length');
    expect(result.trace.closeCause).toContain('parcial');
  });

  it('las trazas antiguas sin campos nuevos siguen abriendo (compatibilidad)', () => {
    const legacyTraceJson = JSON.stringify({
      model: 'mistral-large-latest',
      rounds: 2,
      durationMs: 1500,
      toolCalls: [{ name: 'search_code', args: { query: 'x' }, durationMs: 10, ok: true, summary: '1 hit' }],
      filesRead: ['src/auth.ts'],
      redactedCount: 0,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usedFallback: false,
    });
    const parsed = JSON.parse(legacyTraceJson) as TurnTrace;
    expect(parsed.model).toBe('mistral-large-latest');
    expect(parsed.attempts).toBeUndefined();
    expect(parsed.outcome).toBeUndefined();
    expect(parsed.closeCause).toBeUndefined();
    expect(parsed.recoveryCount).toBeUndefined();
    const newTrace: TurnTrace = {
      ...parsed,
      attempts: [],
      outcome: 'answered',
      closeCause: 'Respuesta final del modelo.',
      recoveryCount: 0,
    };
    const roundTripped = JSON.parse(JSON.stringify(newTrace)) as TurnTrace;
    expect(roundTripped.outcome).toBe('answered');
    expect(roundTripped.attempts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Fase 2 · Síntesis bilingüe, recuperación única y fallos tipados
// ---------------------------------------------------------------------------

describe('buildSynthesisInstruction', () => {
  it('devuelve la instrucción en español por defecto', () => {
    const instruction = buildSynthesisInstruction('es');
    expect(instruction).toContain('Responde ahora a la pregunta original');
    expect(instruction).toContain('No solicites más herramientas');
  });

  it('devuelve la instrucción en inglés para locale en', () => {
    const instruction = buildSynthesisInstruction('en');
    expect(instruction).toContain('Answer the original question now');
    expect(instruction).toContain('Do not request more tools');
  });
});

describe('runHarnessTurn · síntesis y recuperación (Fase 2)', () => {
  it('agrega la instrucción de síntesis al agotar rondas y cierra sin herramientas', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      // ronda 1: tool call; síntesis: texto final
      if (payloads.length === 1) {
        return makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }]);
      }
      return makeTextResponse('Conclusión de síntesis.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga y resume',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        maxRounds: 1,
      })
    );

    expect(result.answer).toBe('Conclusión de síntesis.');
    // La síntesis se envió sin herramientas
    expect(payloads[1]).not.toHaveProperty('tools');
    // El system prompt de la síntesis incluye la instrucción de cierre
    const systemMsg = (payloads[1].messages as Array<{ role: string; content: string }>)[0];
    expect(systemMsg.content).toContain('Responde ahora a la pregunta original');
    // La instrucción solo se agrega una vez
    expect(systemMsg.content.split('Responde ahora').length - 1).toBe(1);
  });

  it('recuperación única: primer vacío → reintento de cierre → texto recuperado', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse('   ')) // vacío en investigación
      .mockResolvedValueOnce(makeTextResponse('Respuesta recuperada tras el reintento.'));

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.answer).toBe('Respuesta recuperada tras el reintento.');
    expect(result.trace.recoveryCount).toBe(1);
    expect(result.trace.outcome).toBe('recovered');
    expect(result.trace.attempts).toHaveLength(2);
    // El segundo envío es de recuperación, sin herramientas
    expect(result.trace.attempts![1].phase).toBe('recovery');
    // El mensaje vacío no se añadió al historial: solo hay system + user
    const recoveryPayload = transport.mock.calls[1][0] as Record<string, unknown>;
    const recoveryMessages = recoveryPayload.messages as Array<{ role: string }>;
    expect(recoveryMessages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  it('dos vacíos consecutivos → fallo tipado empty_after_recovery con conteo de archivos', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn().mockResolvedValue('contenido del archivo'),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeToolCallResponse([{ id: 'c1', name: 'read_file', args: { path: 'src/auth.ts' } }])
      )
      .mockResolvedValueOnce(makeTextResponse(null)) // síntesis vacía
      .mockResolvedValueOnce(makeTextResponse('')) // recuperación vacía
      .mockResolvedValueOnce(makeTextResponse(null)); // por si acaso

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        maxRounds: 1,
      })
    );

    expect(result.error.kind).toBe('empty_after_recovery');
    expect(result.error.message).toContain('Revisé 1 archivo');
    expect(result.error.message).toContain('no devolvió texto tras el reintento');
    expect(result.trace.recoveryCount).toBe(1);
    expect(result.trace.outcome).toBe('empty_after_recovery');
  });

  it('dos vacíos sin archivos omiten la frase de conteo', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse(null))
      .mockResolvedValueOnce(makeTextResponse(''));

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.error.kind).toBe('empty_after_recovery');
    expect(result.error.message).not.toContain('Revisé');
    expect(result.error.message).toContain('no devolvió texto tras el reintento');
  });

  it('herramientas durante el cierre con texto → respuesta parcial sin ejecutar', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }])
      )
      // En síntesis (sin tools), el modelo pide otra herramienta PERO aporta texto
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: 'Texto parcial con hallazgo.',
                tool_calls: [
                  {
                    id: 'c2',
                    type: 'function',
                    function: { name: 'search_code', arguments: '{"query":"y"}' },
                  },
                ],
              },
            },
          ],
        }),
      });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        maxRounds: 1,
      })
    );

    expect(result.answer).toBe('Texto parcial con hallazgo.');
    expect(result.trace.outcome).toBe('answered_partial');
    // La herramienta fuera de fase NO se ejecutó
    expect(executors.searchCode).toHaveBeenCalledTimes(1);
    expect(result.trace.toolCalls).toHaveLength(1);
  });

  it('herramientas durante el cierre sin texto → recuperación única', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'c1',
                    type: 'function',
                    function: { name: 'search_code', arguments: '{"query":"x"}' },
                  },
                ],
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce(makeTextResponse('Respuesta de recuperación.'));

    // maxRounds=0 fuerza que la primera petición ya sea de síntesis (sin tools)
    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
        maxRounds: 0,
      })
    );

    expect(result.answer).toBe('Respuesta de recuperación.');
    expect(result.trace.recoveryCount).toBe(1);
  });

  it('content_filter devuelve fallo tipado blocked', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse(null, 'content_filter'));

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Algo sensibile',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.error.kind).toBe('blocked');
    expect(result.trace.outcome).toBe('blocked');
    expect(result.trace.attempts![0].finishReason).toBe('content_filter');
  });

  it('JSON inválido devuelve fallo tipado protocol_error differentiated del vacío', async () => {
    const transport = vi.fn().mockResolvedValueOnce({
      status: 200,
      body: 'esto no es JSON {{{',
    });

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.error.kind).toBe('protocol_error');
    expect(result.error.message).toContain('JSON inválida');
    expect(result.trace.outcome).toBe('protocol_error');
  });

  it('respuesta sin choices devuelve fallo tipado protocol_error', async () => {
    const transport = vi.fn().mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ choices: [] }),
    });

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.error.kind).toBe('protocol_error');
    expect(result.trace.outcome).toBe('protocol_error');
  });

  it('HTTP 500 devuelve fallo tipado http_error (no activa fallback)', async () => {
    const transport = vi.fn().mockResolvedValueOnce({
      status: 500,
      body: 'internal server error',
    });

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.error.kind).toBe('http_error');
    expect(result.error.message).toContain('HTTP 500');
    expect(result.trace.usedFallback).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('el fallback por HTTP 400 incluye la instrucción de cierre en el system prompt', async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      if (payloads.length === 1) {
        return { status: 400, body: 'tools not supported' };
      }
      return makeTextResponse('Respuesta directa con cierre.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Resume',
        model: 'modelo-simulado',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.answer).toBe('Respuesta directa con cierre.');
    expect(result.trace.usedFallback).toBe(true);
    // El payload del fallback (segundo envío) lleva la instrucción de síntesis
    const fallbackSystem = (payloads[1].messages as Array<{ role: string; content: string }>)[0];
    expect(fallbackSystem.content).toContain('Responde ahora a la pregunta original');
  });

  it('la respuesta directa en ronda 1 no lleva instrucción de síntesis', async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      return makeTextResponse('Respuesta inmediata.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
      })
    );

    expect(result.answer).toBe('Respuesta inmediata.');
    expect(transport).toHaveBeenCalledTimes(1);
    const systemMsg = (payloads[0].messages as Array<{ role: string; content: string }>)[0];
    expect(systemMsg.content).not.toContain('Responde ahora a la pregunta original');
  });
});

// ---------------------------------------------------------------------------
// Fase 3 · Seis rondas con presupuestos globales
// ---------------------------------------------------------------------------

describe('runHarnessTurn · presupuestos globales (Fase 3)', () => {
  it('el máximo predeterminado de rondas es 6 (no 3)', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const transport = vi.fn().mockImplementation(async () => {
      sendCount++;
      // Las primeras 6 respuestas piden herramientas; la 7ª (síntesis) responde
      if (sendCount <= 6) {
        return makeToolCallResponse([
          { id: `c${sendCount}`, name: 'search_code', args: { query: `q${sendCount}` } },
        ]);
      }
      return makeTextResponse('Respuesta tras 6 rondas.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga a fondo',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

    expect(result.answer).toBe('Respuesta tras 6 rondas.');
    // 6 rondas de investigación + 1 síntesis = 7 envíos
    expect(transport).toHaveBeenCalledTimes(7);
    expect(result.trace.rounds).toBe(6);
    expect(result.trace.toolCalls).toHaveLength(6);
  });

  it('respeta valores menores de maxRounds en configuración', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const transport = vi.fn().mockImplementation(async () => {
      sendCount++;
      if (sendCount <= 2) {
        return makeToolCallResponse([
          { id: `c${sendCount}`, name: 'search_code', args: { query: `q${sendCount}` } },
        ]);
      }
      return makeTextResponse('Respuesta tras 2 rondas.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        maxRounds: 2,
      })
    );

    expect(result.answer).toBe('Respuesta tras 2 rondas.');
    // 2 rondas + 1 síntesis = 3 envíos
    expect(transport).toHaveBeenCalledTimes(3);
    expect(result.trace.rounds).toBe(2);
  });

  it('capa maxRounds en 6 aunque se configure un valor mayor', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const transport = vi.fn().mockImplementation(async () => {
      sendCount++;
      if (sendCount <= 6) {
        return makeToolCallResponse([
          { id: `c${sendCount}`, name: 'search_code', args: { query: `q${sendCount}` } },
        ]);
      }
      return makeTextResponse('Respuesta tras el tope.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        maxRounds: 20,
      })
    );

    // Con maxRounds=20 pero tope en 6: 6 rondas + 1 síntesis = 7 envíos
    expect(transport).toHaveBeenCalledTimes(7);
    expect(result.trace.rounds).toBe(6);
  });

  it('el techo global de herramientas (12) fuerza la síntesis al agotarse', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const transport = vi.fn().mockImplementation(async () => {
      sendCount++;
      // Cada ronda pide 4 herramientas (el máximo por ronda)
      if (sendCount <= 3) {
        return makeToolCallResponse([
          { id: `c${sendCount}a`, name: 'search_code', args: { query: 'a' } },
          { id: `c${sendCount}b`, name: 'search_code', args: { query: 'b' } },
          { id: `c${sendCount}c`, name: 'search_code', args: { query: 'c' } },
          { id: `c${sendCount}d`, name: 'search_code', args: { query: 'd' } },
        ]);
      }
      return makeTextResponse('Síntesis tras agotar herramientas.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga todo',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

    // 3 rondas × 4 herramientas = 12 (techo alcanzado) → síntesis en el 4º envío
    expect(result.trace.toolCalls).toHaveLength(12);
    expect(result.answer).toBe('Síntesis tras agotar herramientas.');
    // No se ejecutan más de 12 herramientas aunque el modelo siga pidiendo
    expect(executors.searchCode).toHaveBeenCalledTimes(12);
  });

  it('el techo global de envíos (8) detiene el turno', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    // El modelo siempre pide herramientas; nunca responde texto
    const transport = vi.fn().mockImplementation(async () =>
      makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }])
    );

    const result = await runHarnessTurn({
      question: 'Investiga sin fin',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors,
      transport,
      maxRounds: 6,
      maxTotalToolCalls: 100, // techo alto para aislar el límite de envíos
    });

    // Con maxRounds=6: 6 investigación + 1 síntesis + 1 recuperación = 8 envíos máximo.
    // La síntesis y la recuperación también piden herramientas (fuera de fase),
    // lo que consume la recuperación y luego falla.
    expect(transport.mock.calls.length).toBeLessThanOrEqual(8);
    expect(result.ok).toBe(false);
  });

  it('respeta un maxSends configurado menor', async () => {
    const transport = vi.fn().mockImplementation(async () =>
      makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }])
    );

    const result = await runHarnessTurn({
      question: 'Investiga',
      model: 'mistral-large-latest',
      history: [],
      context: makeContext(),
      executors: {
        searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
        readFile: vi.fn(),
      },
      transport,
      maxSends: 3,
    });

    expect(transport).toHaveBeenCalledTimes(3);
    expect(result.ok).toBe(false);
  });

  it('el corte de investigación por tiempo pasa a síntesis sin agotar rondas', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      sendCount++;
      if (sendCount === 1) {
        return makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }]);
      }
      return makeTextResponse('Síntesis por corte de tiempo.');
    });

    const result = expectSuccess(
      await runHarnessTurn({
        question: 'Investiga',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
        // Corte inmediato: la investigación se cierra antes de la 2ª ronda
        investigationCutoffMs: 0,
      })
    );

    expect(result.answer).toBe('Síntesis por corte de tiempo.');
    // El segundo envío es síntesis (sin tools) aunque no se agotaron las rondas
    expect(payloads[1]).not.toHaveProperty('tools');
    expect(result.trace.rounds).toBeLessThan(6);
  });

  it('la recuperación no se admite sin el tiempo mínimo restante', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse(null)); // vacío en investigación

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Hola',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors: { searchCode: vi.fn(), readFile: vi.fn() },
        transport,
        timeoutMs: 1000,
        // Exigir 2s restantes para recuperar con un timeout de 1s: imposible
        minRecoveryRemainingMs: 2000,
      })
    );

    // El primer vacío intenta pasar a recuperación, pero no queda tiempo suficiente.
    // Como el chequeo de tiempo ocurre al inicio del loop, la recuperación se
    // rechaza y el turno termina acotado.
    expect(result.error.kind).toBe('budget_exhausted');
    expect(result.trace.recoveryCount).toBe(0);
    // Solo se hizo un envío: no hubo recuperación
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('seis rondas + síntesis vacía + recuperación: máximo 8 envíos', async () => {
    const executors: HarnessToolExecutors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    let sendCount = 0;
    const transport = vi.fn().mockImplementation(async () => {
      sendCount++;
      if (sendCount <= 6) {
        // 6 rondas de investigación con herramientas
        return makeToolCallResponse([
          { id: `c${sendCount}`, name: 'search_code', args: { query: `q${sendCount}` } },
        ]);
      }
      // Síntesis (7º) y recuperación (8º): ambas vacías
      return makeTextResponse(null);
    });

    const result = expectFailure(
      await runHarnessTurn({
        question: 'Investiga a fondo',
        model: 'mistral-large-latest',
        history: [],
        context: makeContext(),
        executors,
        transport,
      })
    );

    // 6 investigación + 1 síntesis + 1 recuperación = 8 envíos exactos
    expect(transport).toHaveBeenCalledTimes(8);
    expect(result.error.kind).toBe('empty_after_recovery');
    expect(result.trace.recoveryCount).toBe(1);
    expect(result.trace.toolCalls).toHaveLength(6);
    // Ninguna lectura se repite por el reintento
    expect(executors.searchCode).toHaveBeenCalledTimes(6);
  });
});

describe('límites y respuestas inesperadas del proveedor', () => {
  const base = { question: 'consulta', model: 'demo', history: [], context: makeContext() };
  const tool = makeToolCallResponse([{ id: 'a', name: 'search_code', args: { query: 'demo' } }]);

  // `content: []` ya no es protocol_error: es provider_empty recuperable
  // (ver la matriz del plan chat-reasoning más abajo).
  it.each([null, { choices: [{ message: null }] },
    { choices: [{ message: { tool_calls: [null] } }] }])('rechaza una estructura no válida %#', async body => {
    const transport = vi.fn().mockResolvedValue({ status: 200, body: JSON.stringify(body) });
    const result = expectFailure(await runHarnessTurn({ ...base, transport }));
    expect(result.error.kind).toBe('protocol_error');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('no reintenta un rechazo explícito', async () => {
    const transport = vi.fn().mockResolvedValue({
      status: 200, body: JSON.stringify({ choices: [{ message: { refusal: 'Bloqueado' } }] }),
    });
    const result = expectFailure(await runHarnessTurn({ ...base, transport }));
    expect(result.error.kind).toBe('blocked');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('el modo directo no puede saltarse el presupuesto ni ejecutar herramientas', async () => {
    const transport = vi.fn().mockResolvedValueOnce({ status: 422, body: '' });
    const limited = expectFailure(await runHarnessTurn({ ...base, transport, maxSends: 1 }));
    expect(limited.error.kind).toBe('budget_exhausted');
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockResolvedValueOnce({ status: 400, body: '' }).mockResolvedValueOnce(tool)
      .mockResolvedValueOnce(makeTextResponse('ok'));
    const executors = { searchCode: vi.fn(), readFile: vi.fn() };
    const result = expectSuccess(await runHarnessTurn({ ...base, transport, executors }));
    expect(result.trace.attempts?.map(a => a.phase)).toEqual(['investigation', 'fallback', 'recovery']);
    expect(executors.searchCode).not.toHaveBeenCalled();
  });

  it('cierra aunque la lectura siga pendiente, sin dejar llamadas huérfanas', async () => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn().mockResolvedValueOnce(tool).mockResolvedValueOnce(makeTextResponse('parcial'));
      const executors = { searchCode: vi.fn(() => new Promise<never>(() => {})), readFile: vi.fn() };
      const turn = runHarnessTurn({ ...base, transport, executors });
      await vi.advanceTimersByTimeAsync(35_001);
      const result = expectSuccess(await turn);
      expect(executors.searchCode).toHaveBeenCalledOnce();
      expect(result.trace.outcome).toBe('answered_partial');
      expect(transport.mock.calls[1][0].messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
      expect(transport.mock.calls[1][0]).not.toHaveProperty('tools');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Plan chat-reasoning · Fase 1: contrato de respuesta y observabilidad
// ---------------------------------------------------------------------------

describe('normalizeAssistantContent', () => {
  it('extrae el texto visible de bloques y nunca el razonamiento', () => {
    const normalized = normalizeAssistantContent({
      content: [
        { type: 'thinking', thinking: 'razonamiento privado del modelo' },
        { type: 'text', text: 'Respuesta visible.' },
      ],
    });
    expect(normalized.text).toBe('Respuesta visible.');
    expect(normalized.text).not.toContain('razonamiento privado');
    expect(normalized.reasoningPresent).toBe(true);
    expect(normalized.contentShape).toBe('array');
  });

  it('marca reasoning_only cuando solo hay un campo de razonamiento separado', () => {
    const normalized = normalizeAssistantContent({
      content: '',
      reasoning_content: 'pensando en voz alta',
    });
    expect(normalized.text).toBe('');
    expect(normalized.reasoningPresent).toBe(true);
    expect(normalized.contentShape).toBe('reasoning_only');
  });

  it('distingue cadena vacía, cadena con texto y forma desconocida', () => {
    expect(normalizeAssistantContent({ content: '  ' }).contentShape).toBe('string_empty');
    expect(normalizeAssistantContent({ content: 'hola' }).contentShape).toBe('string_text');
    expect(normalizeAssistantContent({ content: 42 }).contentShape).toBe('unknown');
    expect(normalizeAssistantContent(null).contentShape).toBe('unknown');
  });
});

describe('runHarnessTurn · modelos de razonamiento (plan chat-reasoning)', () => {
  const baseOptions = {
    question: 'Explica el módulo',
    model: 'modelo-razonamiento',
    history: [],
    context: makeContext(),
    executors: { searchCode: vi.fn(), readFile: vi.fn() },
  };

  it('un arreglo de bloques de texto produce respuesta sin recuperación', async () => {
    const transport = vi.fn().mockResolvedValueOnce(
      makeRawResponse({
        content: [
          { type: 'text', text: 'Hola desde ' },
          { type: 'output_text', text: 'los bloques.' },
        ],
      })
    );

    const result = expectSuccess(await runHarnessTurn({ ...baseOptions, transport }));

    expect(result.answer).toBe('Hola desde los bloques.');
    expect(result.trace.recoveryCount).toBe(0);
    expect(result.trace.attempts![0].contentShape).toBe('array');
    expect(result.trace.attempts![0].reasoningPresent).toBe(false);
    expect(result.trace.attempts![0].contentLength).toBe(result.answer.length);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('arreglo solo con razonamiento → reasoning_only y recuperación sin exponerlo', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeRawResponse({
          content: [{ type: 'reasoning', text: 'secreto-razonamiento-123' }],
        })
      )
      .mockResolvedValueOnce(makeTextResponse('Respuesta recuperada.'));

    const result = expectSuccess(await runHarnessTurn({ ...baseOptions, transport }));

    expect(result.answer).toBe('Respuesta recuperada.');
    expect(result.answer).not.toContain('secreto-razonamiento-123');
    expect(result.trace.outcome).toBe('recovered');
    expect(result.trace.attempts![0].contentShape).toBe('reasoning_only');
    expect(result.trace.attempts![0].reasoningPresent).toBe(true);
    expect(result.trace.attempts![0].finishReason).toBe('stop');

    // La recuperación usa un contrato distinto: contexto reducido y sin herramientas
    const recoveryPayload = transport.mock.calls[1][0] as Record<string, unknown>;
    const recoveryMessages = recoveryPayload.messages as Array<{ role: string; content: string }>;
    expect(recoveryPayload).not.toHaveProperty('tools');
    expect(recoveryMessages).toHaveLength(2);
    expect(recoveryMessages[0].content).toContain('texto final');
    expect(recoveryMessages[1].content).toContain('Explica el módulo');
    expect(recoveryMessages[1].content).toContain('Evidencia');
  });

  it('campo de razonamiento separado con cadena vacía → provider_empty recuperable', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeRawResponse({ content: '', reasoning_content: 'pensando' })
      )
      .mockResolvedValueOnce(makeTextResponse('Texto tras el reintento.'));

    const result = expectSuccess(await runHarnessTurn({ ...baseOptions, transport }));

    expect(result.answer).toBe('Texto tras el reintento.');
    expect(result.trace.attempts![0].contentShape).toBe('reasoning_only');
    expect(result.trace.attempts![0].reasoningPresent).toBe(true);
  });

  it('cadena vacía con stop → provider_empty (string_empty) y un reintento', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeTextResponse('', 'stop', {
        prompt_tokens: 10,
        completion_tokens: 134,
        total_tokens: 144,
      }))
      .mockResolvedValueOnce(makeTextResponse('Respuesta al segundo intento.'));

    const result = expectSuccess(await runHarnessTurn({ ...baseOptions, transport }));

    expect(result.trace.attempts![0].contentShape).toBe('string_empty');
    expect(result.trace.attempts![0].reasoningPresent).toBe(false);
    expect(result.trace.attempts![0].completionTokens).toBe(134);
    expect(result.trace.recoveryCount).toBe(1);
  });

  it('arreglo vacío → sin texto visible, recuperable (no error de protocolo)', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(makeRawResponse({ content: [] }))
      .mockResolvedValueOnce(makeTextResponse('Respuesta tras el arreglo vacío.'));

    const result = expectSuccess(await runHarnessTurn({ ...baseOptions, transport }));

    expect(result.answer).toBe('Respuesta tras el arreglo vacío.');
    expect(result.trace.attempts![0].contentShape).toBe('array');
  });

  it('dos fallos consecutivos entregan fallback determinista con evidencia y sin razonamiento', async () => {
    const executors = {
      searchCode: vi.fn(),
      readFile: vi.fn().mockResolvedValue('contenido leído'),
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        makeToolCallResponse([{ id: 'c1', name: 'read_file', args: { path: 'src/auth.ts' } }])
      )
      .mockResolvedValueOnce(makeTextResponse(null))
      .mockResolvedValueOnce(
        makeRawResponse({
          content: [{ type: 'thinking', thinking: 'secreto-razonamiento-999' }],
        })
      );

    const result = expectFailure(
      await runHarnessTurn({
        ...baseOptions,
        executors,
        transport,
        maxRounds: 1,
      })
    );

    expect(result.error.kind).toBe('empty_after_recovery');
    expect(result.error.message).toContain('Revisé 1 archivo');
    expect(result.error.message).toContain('src/auth.ts');
    expect(result.error.message).toContain('read_file');
    expect(result.error.message).toContain('reasoning_only');
    expect(result.error.message).not.toContain('secreto-razonamiento-999');
    expect(result.error.message).not.toContain('contenido leído');
  });

  // Matriz simulada por modelo: el mismo contrato de respuesta aplica sin
  // reglas por nombre de modelo (DeepSeek, GLM y un control sin razonamiento).
  it.each(['deepseek-v4-1-flash-1017', 'glm-5.4', 'mistral-large-latest'])(
    '%s normaliza bloques de texto y de razonamiento igual que los demás',
    async (model) => {
      const transport = vi.fn().mockResolvedValueOnce(
        makeRawResponse({
          content: [
            { type: 'reasoning', text: 'razonamiento interno no visible' },
            { type: 'text', text: 'Respuesta visible del modelo.' },
          ],
        })
      );

      const result = expectSuccess(
        await runHarnessTurn({ ...baseOptions, model, transport })
      );

      expect(result.answer).toBe('Respuesta visible del modelo.');
      expect(result.answer).not.toContain('razonamiento interno');
      expect(result.trace.attempts![0].model).toBe(model);
      expect(result.trace.attempts![0].contentShape).toBe('array');
      expect(result.trace.attempts![0].reasoningPresent).toBe(true);
      expect(result.trace.recoveryCount).toBe(0);
    }
  );

  it('la reserva de envíos fuerza el cierre antes de agotar el presupuesto', async () => {
    const executors = {
      searchCode: vi.fn().mockResolvedValue([{ path: 'src/auth.ts', line: 1, text: 'x' }]),
      readFile: vi.fn(),
    };
    const transport = vi.fn().mockImplementation(async () =>
      makeToolCallResponse([{ id: 'c1', name: 'search_code', args: { query: 'x' } }])
    );

    const result = await runHarnessTurn({
      ...baseOptions,
      executors,
      transport,
      maxSends: 3,
    });

    expect(result.ok).toBe(false);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(result.trace.attempts?.map((a) => a.phase)).toEqual([
      'investigation',
      'synthesis',
      'recovery',
    ]);
  });
});

describe('classifyResponse · formas insuficientes diferenciadas', () => {
  it('sin texto y con razonamiento → reasoning_only', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: false,
        finishReason: 'stop',
        reasoningPresent: true,
      })
    ).toBe('reasoning_only');
  });

  it('sin texto y sin razonamiento → provider_empty', () => {
    expect(
      classifyResponse({
        hasChoice: true,
        hasMessage: true,
        hasText: false,
        toolCallsRequested: 0,
        toolsAllowed: false,
        finishReason: 'stop',
        reasoningPresent: false,
        contentShape: 'string_empty',
      })
    ).toBe('provider_empty');
  });
});
