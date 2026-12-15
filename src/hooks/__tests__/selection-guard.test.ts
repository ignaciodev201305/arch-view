import { describe, it, expect } from "vitest";
import { SelectionTracker, type SelectionToken } from "../selection-guard";

const PROJECT_A = "/tmp/proyecto-a";
const PROJECT_B = "/tmp/proyecto-b";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// Replica el orden del hook: el resultado se guarda en la caché de su
// proyecto (clave token.projectPath) y solo se publica si el token sigue
// vigente cuando la operación termina.
async function putThenPublish(
  tracker: SelectionTracker,
  token: SelectionToken,
  pending: Deferred<string>,
  cache: Map<string, string>,
  published: string[],
): Promise<void> {
  const value = await pending.promise;
  cache.set(token.projectPath, value);
  if (!tracker.isCurrent(token)) return;
  published.push(value);
}

describe("SelectionTracker", () => {
  it("acepta el token de la selección vigente", () => {
    const tracker = new SelectionTracker();
    const tokenA = tracker.select(PROJECT_A);
    expect(tracker.isCurrent(tokenA)).toBe(true);
    expect(tracker.isCurrent(tracker.token())).toBe(true);
  });

  it("rechaza el token anterior al cambiar de proyecto, aunque termine después", async () => {
    const tracker = new SelectionTracker();
    const cache = new Map<string, string>();
    const published: string[] = [];

    const pendingA = deferred<string>();
    const doneA = putThenPublish(tracker, tracker.select(PROJECT_A), pendingA, cache, published);
    const pendingB = deferred<string>();
    const doneB = putThenPublish(tracker, tracker.select(PROJECT_B), pendingB, cache, published);

    pendingB.resolve("grafo-b");
    await doneB;
    pendingA.resolve("grafo-a");
    await doneA;

    expect(published).toEqual(["grafo-b"]);
    expect(cache.get(PROJECT_A)).toBe("grafo-a");
    expect(cache.get(PROJECT_B)).toBe("grafo-b");
  });

  it("no rehabilita el primer token en un cambio A→B→A", async () => {
    const tracker = new SelectionTracker();
    const cache = new Map<string, string>();
    const published: string[] = [];

    const firstA = tracker.select(PROJECT_A);
    const pendingFirstA = deferred<string>();
    const doneFirstA = putThenPublish(tracker, firstA, pendingFirstA, cache, published);

    tracker.select(PROJECT_B);
    const secondA = tracker.select(PROJECT_A);
    const pendingSecondA = deferred<string>();
    const doneSecondA = putThenPublish(tracker, secondA, pendingSecondA, cache, published);

    pendingFirstA.resolve("grafo-a-tardio");
    await doneFirstA;
    expect(published).toEqual([]);
    expect(tracker.isCurrent(firstA)).toBe(false);
    expect(tracker.isCurrent(secondA)).toBe(true);

    pendingSecondA.resolve("grafo-a-vigente");
    await doneSecondA;
    expect(published).toEqual(["grafo-a-vigente"]);
    expect(cache.get(PROJECT_A)).toBe("grafo-a-vigente");
  });

  it("invalida la selección al cambiar la raíz (clear)", async () => {
    const tracker = new SelectionTracker();
    const cache = new Map<string, string>();
    const published: string[] = [];

    const tokenA = tracker.select(PROJECT_A);
    const pendingA = deferred<string>();
    const doneA = putThenPublish(tracker, tokenA, pendingA, cache, published);

    tracker.clear();
    expect(tracker.token()).toBeNull();
    expect(tracker.isCurrent(tokenA)).toBe(false);

    pendingA.resolve("grafo-a");
    await doneA;
    expect(published).toEqual([]);
    expect(cache.get(PROJECT_A)).toBe("grafo-a");

    const tokenAgain = tracker.select(PROJECT_A);
    expect(tracker.isCurrent(tokenAgain)).toBe(true);
    expect(tracker.isCurrent(tokenA)).toBe(false);
  });

  it("sin selección no hay token vigente", () => {
    const tracker = new SelectionTracker();
    expect(tracker.token()).toBeNull();
    expect(tracker.isCurrent(null)).toBe(false);
    tracker.select(PROJECT_A);
    tracker.clear();
    expect(tracker.isCurrent(null)).toBe(false);
  });
});
