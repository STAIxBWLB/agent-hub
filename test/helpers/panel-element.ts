/** The console DOM subset the generated Guidance panel uses; no parser, layout or browser API. */
export class PanelElement {
  children: PanelElement[] = []; parent?: PanelElement;
  private ownText = "";
  className = ""; type = ""; value = ""; inputMode = ""; required = false; autocomplete = ""; pattern = ""; maxLength = 0; spellcheck = true;
  disabled = false; hidden = false; tabIndex = -1;
  attributes = new Map<string, string>(); listeners = new Map<string, (event: { preventDefault(): void }) => void>();
  constructor(readonly tag: string, readonly ownerDocument: { createElement(tag: string): PanelElement }) {}
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.ownText = String(value); this.children = []; }
  get options(): PanelElement[] { return this.children.filter(child => child.tag === "option"); }
  append(...nodes: PanelElement[]) { for (const child of nodes) { child.parent = this; this.children.push(child); } }
  replaceChildren(...nodes: PanelElement[]) { for (const child of this.children) child.parent = undefined; this.ownText = ""; this.children = []; this.append(...nodes); }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  addEventListener(name: string, listener: (event: { preventDefault(): void }) => void) { this.listeners.set(name, listener); }
  dispatch(name: string) { this.listeners.get(name)?.({ preventDefault() {} }); }
  all(): PanelElement[] { return [this, ...this.children.flatMap(child => child.all())]; }
  querySelectorAll(selector: string): PanelElement[] { return this.all().slice(1).filter(child => child.tag === selector); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = undefined; }
}
