import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatMemoryRecord,
  ChatMessageRecord,
  LlmChatResponse,
} from "../../harness";
import { useProjectChat, type UseProjectChatResult } from "../use-project-chat";

/**
 * Prueba determinista del hook real `useProjectChat` (sin jsdom disponible en
 * el proyecto): se instala un DOM mínimo suficiente para que react-dom
 * renderice un componente sonda que solo usa hooks y devuelve null, se mockea
 * `@tauri-apps/api/core` con un backend sintético en memoria que reproduce la
 * semántica de generaciones de SQLite, y cada respuesta del proveedor
 * (`mistral_chat`) queda diferida hasta que la prueba decide resolverla.
 */

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: Record<string, unknown>) =>
    mocks.invoke(command, args),
}));

// ---------------------------------------------------------------------------
// DOM mínimo para react-dom (el árbol renderizado no crea nodos host)
// ---------------------------------------------------------------------------

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  data = "";
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    return index >= 0 && index + 1 < siblings.length ? siblings[index + 1] : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = this.childNodes.indexOf(ref);
    if (index < 0) throw new Error("insertBefore: referencia no encontrada");
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child);
    if (index < 0) throw new Error("removeChild: nodo no encontrado");
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  replaceChild(child: FakeNode, old: FakeNode): FakeNode {
    this.insertBefore(child, old);
    this.removeChild(old);
    return old;
  }

  contains(node: FakeNode | null): boolean {
    let current: FakeNode | null = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }

  cloneNode(): FakeNode {
    throw new Error("cloneNode no implementado en el DOM mínimo de prueba");
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this.data;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.data = value;
      this.nodeValue = value;
      return;
    }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) {
      const text = new FakeText(value, this.ownerDocument);
      this.appendChild(text);
    }
  }
}

class FakeText extends FakeNode {
  constructor(data: string, ownerDocument: FakeDocument | null) {
    super(3, "#text", ownerDocument);
    this.data = data;
    this.nodeValue = data;
  }
}

class FakeComment extends FakeNode {
  constructor(data: string, ownerDocument: FakeDocument | null) {
    super(8, "#comment", ownerDocument);
    this.data = data;
    this.nodeValue = data;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  private attributes: Record<string, string> = {};

  constructor(tagName: string, ownerDocument: FakeDocument | null) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name] : null;
  }

  hasAttribute(name: string): boolean {
    return name in this.attributes;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  setAttributeNS(_namespace: string, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttributeNS(_namespace: string, name: string): string | null {
    return this.getAttribute(name);
  }

  removeAttributeNS(_namespace: string, name: string): void {
    this.removeAttribute(name);
  }

  focus(): void {}
  blur(): void {}

  getBoundingClientRect(): Record<string, number> {
    return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  activeElement: FakeNode | null;
  compatMode = "CSS1Compat";
  defaultView: unknown = null;
  title = "";

  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.activeElement = this.body;
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createElementNS(namespace: string, tagName: string): FakeElement {
    const element = new FakeElement(tagName, this);
    element.namespaceURI = namespace;
    return element;
  }

  createTextNode(data: string): FakeText {
    return new FakeText(data, this);
  }

  createComment(data: string): FakeComment {
    return new FakeComment(data, this);
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, "#document-fragment", this);
  }

  getElementById(): FakeElement | null {
    return null;
  }

  querySelector(): FakeElement | null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

class FakeMutationObserver {
  observe(): void {}
  disconnect(): void {}
  takeRecords(): unknown[] {
    return [];
  }
}

function setGlobal(name: string, value: unknown): void {
  try {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  } catch {
    // Algunos globales de Node son de solo lectura; ya traen un valor útil.
  }
}

function installFakeDom(): FakeDocument {
  const document_ = new FakeDocument();
  document_.defaultView = globalThis;
  class FakeDocumentFragment extends FakeNode {}
  class FakeIFrameElement extends FakeElement {}
  class FakeAnchorElement extends FakeElement {}
  setGlobal("document", document_);
  setGlobal("window", globalThis);
  setGlobal("navigator", { userAgent: "node-fake-dom" });
  setGlobal("Node", FakeNode);
  setGlobal("Element", FakeElement);
  setGlobal("HTMLElement", FakeElement);
  setGlobal("SVGElement", FakeElement);
  setGlobal("HTMLIFrameElement", FakeIFrameElement);
  setGlobal("HTMLAnchorElement", FakeAnchorElement);
  setGlobal("Text", FakeText);
  setGlobal("Comment", FakeComment);
  setGlobal("DocumentFragment", FakeDocumentFragment);
  setGlobal("MutationObserver", FakeMutationObserver);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return document_;
}

const fakeDocument = installFakeDom();

// ---------------------------------------------------------------------------
// Backend sintético: reproduce la semántica de generaciones de SQLite
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface TransportCall {
  payload: Record<string, unknown>;
  deferred: Deferred<LlmChatResponse>;
}

interface SeedMessage {
  role: "user" | "assistant";
  content: string;
}

const PROJECT_A = "/tmp/hook-proyecto-a";
const PROJECT_B = "/tmp/hook-proyecto-b";

class FakeChatBackend {
  generations = new Map<string, number>();
  failures: Array<Record<string, unknown>> = [];
  private messagesByProject = new Map<string, ChatMessageRecord[]>();
  private memoriesByProject = new Map<string, ChatMemoryRecord | null>();
  calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transports: TransportCall[] = [];
  failStateGet = false;
  private nextId = 1;

  generationOf(projectPath: string): number {
    return this.generations.get(projectPath) ?? 0;
  }

  seed(
    projectPath: string,
    generation: number,
    messages: SeedMessage[],
    memorySummary?: string,
  ): void {
    this.generations.set(projectPath, generation);
    this.messagesByProject.set(
      projectPath,
      messages.map((message) => ({
        id: this.nextId++,
        projectPath,
        role: message.role,
        content: message.content,
        traceJson: null,
        createdAt: 1000 + this.nextId,
        conversationGeneration: generation,
      })),
    );
    this.memoriesByProject.set(
      projectPath,
      memorySummary
        ? {
            projectPath,
            summary: memorySummary,
            summarizedUntilId: 1,
            updatedAt: 2000,
            conversationGeneration: generation,
          }
        : null,
    );
  }

  listOf(projectPath: string): ChatMessageRecord[] {
    const generation = this.generationOf(projectPath);
    return (this.messagesByProject.get(projectPath) ?? [])
      .filter((m) => (m.conversationGeneration ?? 0) === generation)
      .map((m) => ({ ...m }));
  }

  memoryOf(projectPath: string): ChatMemoryRecord | null {
    const memory = this.memoriesByProject.get(projectPath) ?? null;
    if (!memory) return null;
    return (memory.conversationGeneration ?? 0) === this.generationOf(projectPath)
      ? { ...memory }
      : null;
  }

  callsFor(command: string): Array<{ command: string; args: Record<string, unknown> }> {
    return this.calls.filter((call) => call.command === command);
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ command, args });
    switch (command) {
      case "chat_state_get": {
        if (this.failStateGet) throw new Error("fallo sintético de lectura");
        const projectPath = args.projectPath as string;
        return {
          generation: this.generationOf(projectPath),
          messages: this.listOf(projectPath),
          memory: this.memoryOf(projectPath),
        };
      }
      case "chat_clear": {
        const projectPath = args.projectPath as string;
        const generation = this.generationOf(projectPath) + 1;
        this.generations.set(projectPath, generation);
        this.messagesByProject.set(projectPath, []);
        this.memoriesByProject.set(projectPath, null);
        return generation;
      }
      case "chat_append": {
        const projectPath = args.projectPath as string;
        const generation = args.conversationGeneration as number;
        if (generation !== this.generationOf(projectPath)) return null;
        const record: ChatMessageRecord = {
          id: this.nextId++,
          projectPath,
          role: args.role as ChatMessageRecord["role"],
          content: args.content as string,
          traceJson: (args.traceJson as string | null) ?? null,
          createdAt: args.createdAt as number,
          conversationGeneration: generation,
        };
        const stored = this.messagesByProject.get(projectPath) ?? [];
        stored.push(record);
        this.messagesByProject.set(projectPath, stored);
        return { ...record };
      }
      case "chat_failure_append": {
        const item = args.item as Record<string, unknown>;
        this.failures.push(item);
        return { ...item, id: this.failures.length };
      }
      case "chat_memory_set": {
        const item = args.item as ChatMemoryRecord;
        if ((item.conversationGeneration ?? 0) !== this.generationOf(item.projectPath)) {
          return false;
        }
        this.memoriesByProject.set(item.projectPath, { ...item });
        return true;
      }
      case "mistral_chat": {
        const deferred = createDeferred<LlmChatResponse>();
        this.transports.push({
          payload: args.body as Record<string, unknown>,
          deferred,
        });
        return deferred.promise;
      }
      default:
        throw new Error(`comando no simulado en la prueba: ${command}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Render del hook real con un componente sonda sin nodos host
// ---------------------------------------------------------------------------

type HookProps = Parameters<typeof useProjectChat>[0];

interface RenderedHook {
  latest: () => UseProjectChatResult;
  rerender: (props: HookProps) => Promise<void>;
  unmount: () => Promise<void>;
}

function chatParams(projectPath: string | null): HookProps {
  return {
    projectPath,
    projectName: projectPath ?? "",
    defaultProvider: "mistral",
    defaultModel: "modelo-simulado",
    graph: null,
    explanation: null,
    customInstructions: "",
    knownPaths: [],
  };
}

async function renderChat(props: HookProps): Promise<RenderedHook> {
  const { createRoot } = await import("react-dom/client");
  let current: UseProjectChatResult | null = null;
  function Probe(p: HookProps): null {
    current = useProjectChat(p);
    return null;
  }
  const container = fakeDocument.createElement("div");
  fakeDocument.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(Probe, props));
  });
  return {
    latest: () => {
      if (!current) throw new Error("el hook aún no renderizó");
      return current;
    },
    rerender: async (next: HookProps) => {
      await act(async () => {
        root.render(createElement(Probe, next));
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

let backend: FakeChatBackend;
let rendered: RenderedHook | null = null;

beforeEach(() => {
  backend = new FakeChatBackend();
  mocks.invoke.mockImplementation(
    (command: string, args?: Record<string, unknown>) =>
      backend.invoke(command, args ?? {}),
  );
});

afterEach(async () => {
  const limpieza: LlmChatResponse = {
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content: "limpieza" } }] }),
  };
  backend.transports.forEach((call) => call.deferred.resolve(limpieza));
  if (rendered) {
    await rendered.unmount();
    rendered = null;
  }
  vi.clearAllMocks();
});

// Dentro de act y con await: el ámbito de act se cierra limpio. Los sitios de
// llamada NO hacen await sobre el resultado: la promesa devuelta es la del
// turno en vuelo, que la prueba resuelve a mano antes de settleSend.
async function startSend(question: string): Promise<void> {
  let send!: Promise<void>;
  await act(async () => {
    send = rendered!.latest().sendMessage(question);
  });
  return send;
}

async function settleSend(send: Promise<void>): Promise<void> {
  await act(async () => {
    await send;
  });
  await flush();
}

async function waitForTransports(count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(backend.transports).toHaveLength(count);
  });
  await flush();
}

function resolveTransport(index: number, content: string): void {
  backend.transports[index].deferred.resolve({
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content } }] }),
  });
}

describe("useProjectChat con backend simulado y transporte diferido", () => {
  it("clear a mitad de turno: la respuesta tardía no se escribe ni se publica", async () => {
    backend.seed(
      PROJECT_A,
      0,
      [
        { role: "user", content: "hola de A" },
        { role: "assistant", content: "respuesta de A" },
      ],
      "- memoria de A",
    );
    rendered = await renderChat(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "hola de A",
      "respuesta de A",
    ]);
    expect(rendered.latest().memorySummary).toBe("- memoria de A");

    const send = startSend("¿pregunta en vuelo?");
    await waitForTransports(1);
    expect(rendered.latest().messages.some((m) => m.id < 0)).toBe(true);

    await act(async () => {
      await rendered!.latest().clear();
    });
    await flush();
    expect(rendered.latest().messages).toEqual([]);
    expect(rendered.latest().memorySummary).toBe("");

    resolveTransport(0, "respuesta tardía que no debe aparecer");
    await settleSend(send);

    expect(backend.callsFor("chat_append")).toHaveLength(0);
    expect(backend.callsFor("chat_memory_set")).toHaveLength(0);
    expect(backend.listOf(PROJECT_A)).toEqual([]);
    expect(backend.memoryOf(PROJECT_A)).toBeNull();
    expect(rendered.latest().messages).toEqual([]);
    expect(rendered.latest().memorySummary).toBe("");
    expect(rendered.latest().error).toBeNull();

    // La sesión nueva (generación 1) sí puede conversar.
    const fresh = startSend("pregunta tras el borrado");
    await waitForTransports(2);
    resolveTransport(1, "respuesta tras el borrado");
    await settleSend(fresh);
    expect(
      backend.callsFor("chat_append").map((c) => c.args.conversationGeneration),
    ).toEqual([1, 1]);
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "pregunta tras el borrado",
      "respuesta tras el borrado",
    ]);
  });

  it("cambio A→B→A a mitad de turno: la sesión vieja de A no publica aunque coincidan proyecto y generación", async () => {
    backend.seed(PROJECT_A, 0, [{ role: "user", content: "turno de A" }], "- memoria de A");
    backend.seed(
      PROJECT_B,
      3,
      [
        { role: "user", content: "pregunta de B" },
        { role: "assistant", content: "respuesta de B" },
      ],
      "- memoria de B",
    );
    rendered = await renderChat(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().messages.map((m) => m.content)).toEqual(["turno de A"]);

    const send = startSend("pregunta en vuelo de A");
    await waitForTransports(1);

    await rendered.rerender(chatParams(PROJECT_B));
    await flush();
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "pregunta de B",
      "respuesta de B",
    ]);
    expect(rendered.latest().memorySummary).toBe("- memoria de B");

    await rendered.rerender(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().messages.map((m) => m.content)).toEqual(["turno de A"]);
    expect(rendered.latest().memorySummary).toBe("- memoria de A");

    resolveTransport(0, "respuesta tardía de la sesión vieja de A");
    await settleSend(send);

    expect(backend.callsFor("chat_append")).toHaveLength(0);
    expect(backend.callsFor("chat_memory_set")).toHaveLength(0);
    expect(backend.listOf(PROJECT_A).map((m) => m.content)).toEqual(["turno de A"]);
    expect(rendered.latest().messages.map((m) => m.content)).toEqual(["turno de A"]);
    expect(rendered.latest().memorySummary).toBe("- memoria de A");

    // La sesión nueva de A (misma generación, otra época) sí envía.
    const fresh = startSend("pregunta nueva de A");
    await waitForTransports(2);
    resolveTransport(1, "respuesta nueva de A");
    await settleSend(fresh);
    expect(
      backend.callsFor("chat_append").map((c) => c.args.conversationGeneration),
    ).toEqual([0, 0]);
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "turno de A",
      "pregunta nueva de A",
      "respuesta nueva de A",
    ]);
  });

  it("clear a mitad de compactación: el resumen tardío no llega a SQLite ni a la UI", async () => {
    backend.seed(PROJECT_A, 0, [
      { role: "user", content: "turno 1 pregunta" },
      { role: "assistant", content: "turno 1 respuesta" },
      { role: "user", content: "turno 2 pregunta" },
      { role: "assistant", content: "turno 2 respuesta" },
      { role: "user", content: "turno 3 pregunta" },
      { role: "assistant", content: "turno 3 respuesta" },
    ]);
    rendered = await renderChat(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().messages).toHaveLength(6);

    const send = startSend("pregunta cuatro");
    await waitForTransports(1);
    resolveTransport(0, "respuesta cuatro");
    await settleSend(send);
    // El turno persistió y la compactación en segundo plano quedó en vuelo.
    await waitForTransports(2);
    expect(rendered.latest().messages).toHaveLength(8);
    expect(backend.callsFor("chat_append")).toHaveLength(2);

    await act(async () => {
      await rendered!.latest().clear();
    });
    await flush();
    expect(rendered.latest().messages).toEqual([]);
    expect(rendered.latest().memorySummary).toBe("");

    resolveTransport(1, "- resumen tardío que no debe publicarse");
    await flush(5);

    expect(backend.callsFor("chat_memory_set")).toHaveLength(0);
    expect(backend.listOf(PROJECT_A)).toEqual([]);
    expect(backend.memoryOf(PROJECT_A)).toBeNull();
    expect(rendered.latest().messages).toEqual([]);
    expect(rendered.latest().memorySummary).toBe("");
  });

  it("error de carga: se muestra, la generación queda sin adoptar y ready se resuelve siempre", async () => {
    backend.seed(PROJECT_A, 0, [{ role: "user", content: "hola de A" }]);
    backend.failStateGet = true;
    rendered = await renderChat(chatParams(PROJECT_A));
    await flush();

    expect(rendered.latest().error).toContain("fallo sintético de lectura");
    expect(rendered.latest().messages).toEqual([]);

    // Si `ready` no se resolviera tras el error, esta espera se colgaría
    // hasta el timeout de la prueba; con generación -1 nada llega al proveedor.
    // Llamada directa sin act: el envío bloqueado no actualiza estado.
    const blocked = rendered.latest().sendMessage("no debe enviarse");
    await act(async () => {
      await blocked;
    });
    await flush();
    expect(backend.transports).toHaveLength(0);
    expect(backend.callsFor("chat_append")).toHaveLength(0);

    backend.failStateGet = false;
    await rendered.rerender(chatParams(PROJECT_B));
    await flush();
    await rendered.rerender(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().error).toBeNull();
    expect(rendered.latest().messages.map((m) => m.content)).toEqual(["hola de A"]);
  });

  it("fallo tipado del turno: no entra al historial, se muestra el motivo y se registra sanitizado", async () => {
    backend.seed(PROJECT_A, 0, [
      { role: "user", content: "pregunta previa" },
      { role: "assistant", content: "respuesta previa" },
    ]);
    rendered = await renderChat(chatParams(PROJECT_A));
    await flush();
    expect(rendered.latest().messages).toHaveLength(2);

    const send = startSend("pregunta que fallará");
    // Primer envío: respuesta vacía → activa recuperación única
    await waitForTransports(1);
    resolveTransport(0, "   ");
    // Segundo envío (recuperación): también vacío → empty_after_recovery
    await waitForTransports(2);
    resolveTransport(1, "");
    await settleSend(send);

    // El error es visible con el motivo del fallo
    expect(rendered.latest().error).toContain("no devolvió texto tras el reintento");
    // La traza temporal del fallo está disponible para la UI
    expect(rendered.latest().failedQuestion).toBe("pregunta que fallará");
    expect(rendered.latest().failureTrace).not.toBeNull();
    expect(rendered.latest().failureTrace?.outcome).toBe("empty_after_recovery");
    expect(rendered.latest().failureTrace?.recoveryCount).toBe(1);

    // Nada entra al historial conversacional: ni la pregunta ni el aviso
    expect(backend.callsFor("chat_append")).toHaveLength(0);

    // Sí quedó un registro sanitizado del fallo, consultable tras cerrar:
    // sin el texto de la pregunta ni contenido del proveedor.
    expect(backend.callsFor("chat_failure_append")).toHaveLength(1);
    expect(backend.failures).toHaveLength(1);
    const failureItem = backend.failures[0];
    expect(failureItem.kind).toBe("empty_after_recovery");
    expect(failureItem.outcome).toBe("empty_after_recovery");
    expect(failureItem.contentShape).toBe("string_empty");
    expect(failureItem.reasoningPresent).toBe(false);
    expect(failureItem.attemptsCount).toBe(2);
    expect(JSON.stringify(failureItem)).not.toContain("pregunta que fallará");
    expect(backend.callsFor("chat_memory_set")).toHaveLength(0);
    expect(backend.listOf(PROJECT_A).map((m) => m.content)).toEqual([
      "pregunta previa",
      "respuesta previa",
    ]);

    // La UI solo muestra los mensajes persistidos previos (sin el optimista)
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "pregunta previa",
      "respuesta previa",
    ]);

    // Un envío posterior limpia el error y la traza temporal
    const fresh = startSend("pregunta de seguimiento");
    await waitForTransports(3);
    expect(rendered.latest().error).toBeNull();
    expect(rendered.latest().failedQuestion).toBeNull();
    expect(rendered.latest().failureTrace).toBeNull();
    resolveTransport(2, "respuesta de seguimiento");
    await settleSend(fresh);
    expect(rendered.latest().messages.map((m) => m.content)).toEqual([
      "pregunta previa",
      "respuesta previa",
      "pregunta de seguimiento",
      "respuesta de seguimiento",
    ]);
  });
});
