import { describe, expect, it, vi } from "vitest";
import {
  compactConversationMemory,
  runHarnessTurn,
  type ChatMemoryRecord,
  type ChatMessageRecord,
  type HarnessContext,
} from "../../harness";
import {
  memoryForSession,
  messagesForSession,
  persistedHistoryForTurn,
  sameChatSession,
  type ChatSession,
} from "../chat-session";

const PROJECT_A = "/tmp/proyecto-a";
const PROJECT_B = "/tmp/proyecto-b";

function message(
  overrides: Partial<ChatMessageRecord> & { id: number },
): ChatMessageRecord {
  return {
    projectPath: PROJECT_A,
    role: "user",
    content: `mensaje ${overrides.id}`,
    traceJson: null,
    createdAt: 1000 + overrides.id,
    conversationGeneration: 0,
    ...overrides,
  };
}

function memory(overrides: Partial<ChatMemoryRecord> = {}): ChatMemoryRecord {
  return {
    projectPath: PROJECT_A,
    summary: "- memoria de A",
    summarizedUntilId: 2,
    updatedAt: 2000,
    conversationGeneration: 0,
    ...overrides,
  };
}

describe("sesión de chat por proyecto y generación", () => {
  it("filtra historial y memoria al proyecto y generación activos", () => {
    const sessionA: ChatSession = { projectPath: PROJECT_A, generation: 0, epoch: 1 };
    const messages = [
      message({ id: 1, content: "de A" }),
      message({ id: 2, projectPath: PROJECT_B, content: "de B" }),
      message({ id: 3, conversationGeneration: 7, content: "de A generación vieja" }),
      message({ id: -5, content: "optimista sin persistir" }),
    ];

    expect(messagesForSession(messages, sessionA).map((m) => m.id)).toEqual([1, -5]);
    // El historial del turno solo usa persistidos (id > 0) de la sesión.
    expect(persistedHistoryForTurn(messages, sessionA, 6)).toEqual([
      { role: "user", content: "de A" },
    ]);
    expect(memoryForSession(memory(), sessionA)?.summary).toBe("- memoria de A");
    expect(memoryForSession(memory({ projectPath: PROJECT_B }), sessionA)).toBeNull();
    expect(
      memoryForSession(memory({ conversationGeneration: 7 }), sessionA),
    ).toBeNull();
    // Sin generation explícita se trata como generación 0 (migración legacy).
    const legacy = message({ id: 9 });
    delete legacy.conversationGeneration;
    expect(messagesForSession([legacy], sessionA)).toHaveLength(1);
  });

  it("con dos proyectos sintéticos el envío solo contiene datos del activo", async () => {
    const sessionB: ChatSession = { projectPath: PROJECT_B, generation: 3, epoch: 2 };
    const allMessages = [
      message({ id: 1, content: "historial secreto de A" }),
      message({
        id: 2,
        projectPath: PROJECT_B,
        conversationGeneration: 3,
        content: "pregunta de B",
      }),
      message({
        id: 3,
        projectPath: PROJECT_B,
        role: "assistant",
        conversationGeneration: 3,
        content: "respuesta de B",
      }),
    ];
    const allMemory = memory({
      projectPath: PROJECT_B,
      summary: "- memoria de B",
      conversationGeneration: 3,
    });

    let sentPayload: Record<string, unknown> | null = null;
    const transport = vi.fn(async (payload: Record<string, unknown>) => {
      sentPayload = payload;
      return {
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: "Respuesta de B." } }],
        }),
      };
    });

    const context: HarnessContext = {
      projectPath: PROJECT_B,
      projectName: "proyecto-b",
      knownPaths: ["src/b.ts"],
      graph: null,
      conversationSummary:
        memoryForSession(allMemory, sessionB)?.summary ?? undefined,
    };
    const result = await runHarnessTurn({
      question: "¿pregunta nueva de B?",
      model: "modelo-simulado",
      history: persistedHistoryForTurn(allMessages, sessionB, 6),
      context,
      executors: { searchCode: vi.fn(), readFile: vi.fn() },
      transport,
    });

    if (!result.ok) throw new Error(`Se esperaba éxito: ${result.error.message}`);
    expect(result.answer).toBe("Respuesta de B.");
    const sent = JSON.stringify(sentPayload);
    expect(sent).toContain("memoria de B");
    expect(sent).toContain("pregunta de B");
    expect(sent).not.toContain("historial secreto de A");
    expect(sent).not.toContain("memoria de A");
  });

  it("una compactación que termina tras cambiar de sesión no se publica", async () => {
    const sessionBeforeClear: ChatSession = {
      projectPath: PROJECT_A,
      generation: 0,
      epoch: 1,
    };
    const sessionAfterClear: ChatSession = {
      projectPath: PROJECT_A,
      generation: 1,
      epoch: 2,
    };

    let finishTransport: ((value: { status: number; body: string }) => void) | null =
      null;
    const transport = vi.fn(
      () =>
        new Promise<{ status: number; body: string }>((resolve) => {
          finishTransport = resolve;
        }),
    );

    const compaction = compactConversationMemory({
      previousSummary: "",
      messagesToCompact: [{ role: "user", content: "turno viejo de A" }],
      model: "modelo-simulado",
      transport,
    });

    // El usuario borra (o cambia de proyecto) mientras tanto: la sesión
    // capturada deja de ser la activa antes de que la compactación termine.
    const stillCurrent = sameChatSession(sessionAfterClear, sessionBeforeClear);
    finishTransport!({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: "- resumen tardío que no debe publicarse" } }],
      }),
    });
    const summary = await compaction;

    // La guarda que usa el hook antes de chat_memory_set/setMemory:
    expect(stillCurrent).toBe(false);
    expect(summary).toContain("resumen tardío");
    expect(transport).toHaveBeenCalledTimes(1);

    // Y aunque el resumen llegara a construirse, pertenece a la generación
    // anterior: la sesión activa lo filtraría en memoria y SQLite lo rechaza.
    const lateRecord: ChatMemoryRecord = {
      projectPath: PROJECT_A,
      summary,
      summarizedUntilId: 1,
      updatedAt: 3000,
      conversationGeneration: sessionBeforeClear.generation,
    };
    expect(memoryForSession(lateRecord, sessionAfterClear)).toBeNull();
  });

  it("la misma generación en otro proyecto tampoco es la sesión activa", () => {
    const a: ChatSession = { projectPath: PROJECT_A, generation: 0, epoch: 5 };
    const b: ChatSession = { projectPath: PROJECT_B, generation: 0, epoch: 6 };
    const cleared: ChatSession = { projectPath: PROJECT_A, generation: 1, epoch: 5 };
    expect(sameChatSession(a, b)).toBe(false);
    expect(sameChatSession(a, cleared)).toBe(false);
    expect(sameChatSession(a, { ...a })).toBe(true);
  });
});
