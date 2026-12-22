/**
 * DOM mínimo para renderizar hooks reales con react-dom en entorno node
 * (el proyecto no tiene jsdom). Extraído del arnés de use-project-chat.test.ts
 * para reutilizarlo en otras pruebas de hooks. El árbol renderizado no crea
 * nodos host: solo hace falta lo que react-dom toca al montar un componente
 * sonda que devuelve null.
 */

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

export { installFakeDom };
export type { FakeDocument, FakeElement, FakeNode };
