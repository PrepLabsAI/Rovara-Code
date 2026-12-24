// Typed browser assertions, the part that runs INSIDE the browser (BV2). `installMeasureKit` is sent as source into an ISOLATED world of the page (a CDP isolated world, `page-measure.ts`), never into the page's own world. An
// isolated world shares the page's DOM but not its JavaScript: the page's scripts cannot replace `getComputedStyle`, `getBoundingClientRect`, `elementFromPoint`, `elementsFromPoint`, `document.activeElement`, `innerText` or
// `window.axe` there, so nothing the page runs can change what is measured. The pinned axe-core is loaded into the same isolated world before the kit; the kit uses it for the rules and for roles and accessible names.
//
// The kit is self-contained (no import, nothing from the module around it: only its source is sent). It finds elements itself (a role and a name through axe-core's accessibility functions, or a text as Playwright's
// `getByText` does, or the one container around such a match: LOC), so even WHICH element is measured never goes through the page's world. Locators are DATA: a role from the fixed list, a name or a text matched as a literal (never a selector or a pattern).
//
// It answers with numbers, booleans and the raw computed value of one allow-listed property (a colour or a keyword, which the executor parses and turns into the typed reading). The only page words it returns are those raw
// computed values, and they never leave the executor (`page-measure.ts` keeps numbers and fixed enums only).

/** An anchor as the kit takes it: a role and a name, or a text (`PageMeasureAnchor`). */
export type KitAnchor = { role: string; name: string; exact?: true | undefined; caseSensitive?: true | undefined } | { text: string; exact?: true | undefined; caseSensitive?: true | undefined };
/** A locator as the kit takes it: the plan's own shape (`PageMeasureLocator`): an anchor, or the container around one (LOC). */
export type KitLocator = KitAnchor | { containerOf: { role: "heading"; name: string; exact?: true | undefined; caseSensitive?: true | undefined } };
/** LOC: why a container locator found nothing to measure: its anchor had more than one shown match, or no container surrounds it. Never a guess: the caller reads it as "couldn't check". */
export type KitFault = "anchor_ambiguous" | "no_container";
/** What the kit reads of one element: its box in document coordinates, its effective opacity, whether something else is on top at its centre, the raw value of the property asked for, its states, and for contrast the layers under it. */
export interface KitElementReading {
  box: [number, number, number, number];
  opacity: number;
  covered: boolean | undefined;
  raw: string;
  /** For a colour property: the browser's own sRGB of `raw` (a 1x1 canvas, gamut-mapped as the screen shows it), for a value the executor's parser refuses (an `oklch()` just outside sRGB). */
  srgb?: string;
  state: Record<"focused" | "focusWithin" | "expanded" | "checked" | "disabled" | "pressed" | "selected", boolean>;
  layers?: Array<{ background: string; srgb: string; image: boolean }>;
  textColour?: string;
  textSrgb?: string;
  /** GAP: what is DRAWN of the element, which its box does not say (only when asked for). */
  drawn?: KitDrawn;
}
/**
 * GAP: the edges of what a person sees of an element, in document coordinates (left, top, width, height). `outer`: its box and everything of its content that spills out of it (a long word, a wide picture, a child pulled out by a negative
 * margin), cut by whatever clips it. `inner`: its box when the box itself shows (a background, a border, a shadow), else only what shows inside it (padding that does not show is no edge); null when nothing shows.
 */
export interface KitDrawn { outer: [number, number, number, number]; inner: [number, number, number, number] | null }
export type KitRead = { found: false } | { found: true; elements: KitElementReading[] };
export interface KitReadRequest { by: KitLocator; property?: string; colour?: boolean; stack?: boolean; drawn?: boolean; uncovered: boolean; opacity: boolean }
export type KitAxeCounts = { found: false } | { found: true; shown: number; violations: number; incomplete: number; passes: number } | { found: true; shown: number; noEngine: true };

/** The kit's methods, as the executor calls them (`globalThis.__rovaraMeasureKit` in the isolated world). */
export interface MeasureKit {
  settle(waitMs: number): Promise<{ fonts: boolean }>;
  read(request: KitReadRequest): KitRead;
  textEquals(by: KitLocator, equals: string): { found: boolean; shown: number; equal: boolean };
  accessible(by: KitLocator, test: { role?: string; name?: string }): { found: boolean; flags: boolean[] };
  widths(): { scroll: number; client: number };
  axe(rule: string, within: KitLocator | null): Promise<KitAxeCounts>;
  target(by: KitLocator, action: "point" | "focus" | "select"): { found: boolean; shown: number; x: number; y: number; covered: boolean };
  plant(by: KitLocator, property: string, value: string): { found: boolean; planted: number };
  restore(): { ok: boolean };
  plantWide(): { ok: boolean };
  removeWide(): { ok: boolean };
  /** Checks, some time after a restore, that the page is still exactly as it was before the plant (a page script that reacted to the plant or the restore is caught here). */
  checkRestored(): { ok: boolean };
  /** FX3 item 3: finds the opener BEFORE the steps open the dialog, while the page is still reachable; a modal that makes the page behind it `inert` (or `aria-hidden`) takes the opener out of the accessibility tree, so it cannot be found by role and name afterwards. */
  trapPin(opener: KitLocator): { found: boolean; openers: number };
  /** `openers`: the pinned opener when it is still in the page (the count it had when pinned), else the openers found now. */
  trapBegin(dialog: KitLocator, opener: KitLocator): { found: boolean; dialogs: number; openers: number; inside: boolean };
  /** `lost`: this world never began the trap (a navigation made a new world): the step says nothing. */
  trapStep(): { inside: boolean; revisit: boolean; lost: boolean };
  trapEnd(dialog: KitLocator): { dialogShown: boolean; onOpener: boolean; lost: boolean };
  /** LOC: why the LAST lookup that answered `found: false` found nothing, when it was a container locator's fault; undefined otherwise (and after any lookup that resolved). */
  fault(): KitFault | undefined;
}

// The few DOM shapes the kit uses (this package compiles without the DOM library).
interface KitRect { left: number; top: number; width: number; height: number }
interface KitStyle { getPropertyValue(name: string): string; getPropertyPriority(name: string): string; setProperty(name: string, value: string, priority?: string): void; removeProperty(name: string): string; display: string; visibility: string; opacity: string; color: string; backgroundColor: string; backgroundImage: string; cssText: string }
interface KitParent { children: ArrayLike<KitElement> }
interface KitNode { nodeType: number; textContent: string | null }
interface KitRange { selectNodeContents(node: KitNode): void; getClientRects(): ArrayLike<KitRect> }
interface KitRoot extends KitParent { activeElement: KitElement | null; elementFromPoint?(x: number, y: number): KitElement | null; elementsFromPoint?(x: number, y: number): KitElement[]; host?: KitElement }
interface KitElement extends KitParent {
  tagName: string; textContent: string | null; innerText?: string; value?: string; type?: string; checked?: boolean; selected?: boolean; disabled?: boolean; open?: boolean; shadowRoot: KitRoot | null; parentElement: KitElement | null; style: KitStyle;
  getBoundingClientRect(): KitRect; getAttribute(name: string): string | null; setAttribute(name: string, value: string): void; contains(other: KitElement | null): boolean; matches(selector: string): boolean; closest(selector: string): KitElement | null;
  childNodes: ArrayLike<KitNode>; getRootNode(): KitRoot; focus(): void; select?(): void; remove(): void; appendChild(node: KitElement): void; isConnected: boolean;
}
interface KitAnimation { effect: { getComputedTiming(): { endTime?: number | string } } | null; finish(): void; cancel(): void }
interface KitDocument extends KitRoot {
  documentElement: KitElement & { scrollWidth: number; clientWidth: number }; body: (KitElement & { scrollWidth: number }) | null; createElement(tag: string): KitElement; createRange(): KitRange; querySelectorAll(selector: string): Iterable<KitElement>;
  fonts: { ready: Promise<unknown>; status: string }; getAnimations(): KitAnimation[]; elementFromPoint(x: number, y: number): KitElement | null; elementsFromPoint(x: number, y: number): KitElement[];
}
interface KitAxe {
  setup(root: unknown): unknown; teardown(): void; run(context: unknown, options: unknown): Promise<{ violations: unknown[]; incomplete: unknown[]; passes: unknown[] }>;
  commons: { aria: { getRole(element: unknown): string | null }; text: { accessibleText(element: unknown): string }; dom: { isVisibleToScreenReaders(element: unknown): boolean } };
}
interface KitCanvas extends KitElement { width: number; height: number; getContext(kind: "2d", options: object): { clearRect(x: number, y: number, w: number, h: number): void; fillRect(x: number, y: number, w: number, h: number): void; fillStyle: string; getImageData(x: number, y: number, w: number, h: number): { data: ArrayLike<number> } } | null }
interface KitWindow { document: KitDocument; getComputedStyle(element: KitElement): KitStyle; innerWidth: number; innerHeight: number; scrollX: number; scrollY: number; scrollTo(x: number, y: number): void; axe?: KitAxe; __rovaraMeasureKit?: MeasureKit }

/** Installs `__rovaraMeasureKit` on the isolated world's global. Self-contained: its source is evaluated in the browser. */
export function installMeasureKit(): void {
  const view = globalThis as unknown as KitWindow;
  const doc = view.document;
  const MATCHES_MAX = 50;
  const SKIPPED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD"]);
  const BUTTON_INPUTS = new Set(["button", "submit", "reset"]);
  const CANARY_MARK = "data-rovara-canary";
  const folded = (text: string): string => text.replace(/\s+/gu, " ").trim();
  const styleOf = (element: KitElement): KitStyle => view.getComputedStyle(element);
  const canvas = doc.createElement("canvas") as KitCanvas;
  canvas.width = 1;
  canvas.height = 1;
  const paint = canvas.getContext("2d", { willReadFrequently: true });
  /** A colour as the browser paints it in sRGB (`rgba(r, g, b, a)`), or "" when it cannot. */
  const srgbOf = (value: string): string => {
    if (paint === null) return "";
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = "rgba(0, 0, 0, 0)";
    paint.fillStyle = value;
    paint.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = Array.from(paint.getImageData(0, 0, 1, 1).data);
    return `rgba(${String(r)}, ${String(g)}, ${String(b)}, ${String(a / 255)})`;
  };

  // ---- finding elements

  function allElements(): KitElement[] {
    const out: KitElement[] = [];
    const walk = (root: KitParent): void => {
      for (const child of Array.from(root.children)) {
        if (SKIPPED.has(child.tagName)) continue;
        out.push(child);
        if (child.shadowRoot !== null) walk(child.shadowRoot);
        walk(child);
      }
    };
    walk(doc);
    return out;
  }
  const textOf = (element: KitElement): string => (element.tagName === "INPUT" && BUTTON_INPUTS.has(element.type ?? "") ? element.value ?? "" : element.textContent ?? "");
  const renderedOf = (element: KitElement): string => folded(element.tagName === "INPUT" ? element.value ?? "" : element.innerText ?? element.textContent ?? "");

  /** The letter-case rule of a locator on a text: a part in any case (the default), a part in the same case, or the whole text in the same case. */
  function textMeets(text: string, wanted: string, by: KitAnchor): boolean {
    const want = folded(wanted);
    if (by.exact === true) return text === want;
    return by.caseSensitive === true ? text.includes(want) : text.toLowerCase().includes(want.toLowerCase());
  }

  /** As Playwright's `getByText`: the elements whose text holds the words (any case), not the ones that hold them only through a child; then, with a case rule, each held to its RENDERED text (CSS `text-transform` counts). */
  function byText(by: Extract<KitLocator, { text: string }>): KitElement[] {
    const wanted = folded(by.text).toLowerCase();
    const holds = (element: KitElement): boolean => folded(textOf(element)).toLowerCase().includes(wanted);
    const matches = allElements().filter((element) => holds(element) && !Array.from(element.children).some(holds));
    return by.exact === true || by.caseSensitive === true ? matches.filter((element) => textMeets(renderedOf(element), by.text, by)) : matches;
  }

  /** Runs `work` with axe-core's accessibility tree built, and tears it down after; undefined when axe-core is not loaded in this world. */
  function withAxeTree<T>(work: (axe: KitAxe) => T): T | undefined {
    const { axe } = view;
    if (axe === undefined) return undefined;
    axe.setup(doc);
    try { return work(axe); } finally { axe.teardown(); }
  }
  const roleOf = (axe: KitAxe, element: KitElement): string | null => { try { return axe.commons.aria.getRole(element); } catch { return null; } };
  const nameOf = (axe: KitAxe, element: KitElement): string => { try { return folded(axe.commons.text.accessibleText(element)); } catch { return ""; } };
  const exposed = (axe: KitAxe, element: KitElement): boolean => { try { return axe.commons.dom.isVisibleToScreenReaders(element); } catch { return false; } };

  /**
   * Issue 7: the roles whose accessible name always comes from their content (the contract's `PAGE_ROLES_NAMED_FROM_CONTENT`; the kit is self-contained, so the list is repeated here and pinned equal by a test). For any other role
   * (`alert`, `status`, `dialog`, ...) an element with NO accessible name is matched by its text content instead, as the rung-2 locator does (`pageLocatorOf`): its author gave it no name, so it is known by what it shows.
   */
  const NAMED_FROM_CONTENT = new Set(["button", "cell", "checkbox", "columnheader", "gridcell", "heading", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "row", "rowheader", "switch", "tab", "tooltip", "treeitem"]);
  function roleNameMeets(axe: KitAxe, element: KitElement, by: Extract<KitLocator, { role: string }>): boolean {
    const name = nameOf(axe, element);
    if (textMeets(name, by.name, by)) return true;
    return name === "" && !NAMED_FROM_CONTENT.has(by.role) && textMeets(folded(textOf(element)), by.name, by);
  }

  /** As Playwright's `getByRole(role, { name })`: elements the accessibility tree exposes with that role and a name that meets the case rule (or, for an unnamed element of a role not named from content, a text that does). */
  function byRole(by: Extract<KitLocator, { role: string }>): KitElement[] | undefined {
    return withAxeTree((axe) => allElements().filter((element) => roleOf(axe, element) === by.role && exposed(axe, element) && roleNameMeets(axe, element, by)));
  }

  /** Playwright's visibility: a non-empty box and a visible computed visibility (a `display: contents` element is visible when a child is). */
  function isVisible(element: KitElement): boolean {
    const style = styleOf(element);
    if (style.display === "contents") return Array.from(element.children).some(isVisible);
    if (style.visibility !== "visible") return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function opacityOf(element: KitElement): number {
    let opacity = 1;
    for (let item: KitElement | null = element; item !== null; item = item.parentElement) opacity *= Number.parseFloat(styleOf(item).opacity) || 0;
    return opacity;
  }

  /**
   * LOC: the container rule (the contract's `PAGE_MEASURE_CONTAINER_TAGS` and `PAGE_MEASURE_CONTAINER_ROLES`; the kit is self-contained, so the lists are repeated here and pinned equal by a test). A `<header>` or `<footer>` is never
   * one: a panel's heading often sits in one, and the panel is what is meant.
   */
  const CONTAINER_TAGS = new Set(["SECTION", "ARTICLE", "ASIDE", "NAV", "MAIN", "FORM", "FIELDSET", "DIALOG", "DETAILS"]);
  const CONTAINER_ROLES = new Set(["region", "article", "complementary", "navigation", "main", "form", "search", "group", "dialog", "alertdialog", "tabpanel"]);
  const isContainer = (element: KitElement): boolean => CONTAINER_TAGS.has(element.tagName.toUpperCase()) || CONTAINER_ROLES.has((element.getAttribute("role") ?? "").trim().split(/\s+/u)[0] ?? "");
  /** A heading's level: its `aria-level` when it is a whole number from 1, else its tag's (h1 to h6), else 2 (ARIA's default for `role="heading"`). Undefined for an element that is no heading. */
  function headingLevelOf(element: KitElement): number | undefined {
    const tag = /^H([1-6])$/u.exec(element.tagName.toUpperCase());
    if (tag === null && (element.getAttribute("role") ?? "").trim().split(/\s+/u)[0] !== "heading") return undefined;
    const aria = Number.parseInt(element.getAttribute("aria-level") ?? "", 10);
    return Number.isInteger(aria) && aria >= 1 ? aria : tag !== null ? Number(tag[1]) : 2;
  }
  /** Whether the heading heads the container: no other shown heading in it has the heading's level or a higher one (a smaller number). */
  function heads(container: KitElement, heading: KitElement): boolean {
    const level = headingLevelOf(heading) ?? 2;
    const inside: KitElement[] = [];
    const walk = (root: KitParent): void => { for (const child of Array.from(root.children)) { inside.push(child); if (child.shadowRoot !== null) walk(child.shadowRoot); walk(child); } };
    walk(container);
    return !inside.some((other) => other !== heading && !within(heading, other) && (headingLevelOf(other) ?? 99) <= level && isVisible(other));
  }
  /** The section a heading heads: the nearest container strictly around it (through shadow roots), when the heading heads it; undefined otherwise (never the next one out: that is a wider section, not this heading's). */
  function containerAround(element: KitElement): KitElement | undefined {
    for (let item = element.parentElement ?? element.getRootNode().host ?? null; item !== null; item = item.parentElement ?? item.getRootNode().host ?? null) if (isContainer(item)) return heads(item, element) ? item : undefined;
    return undefined;
  }
  const visibleMatches = (matches: readonly KitElement[], opacity: boolean): KitElement[] => matches.filter((element) => isVisible(element) && (!opacity || opacityOf(element) > 0)).slice(0, MATCHES_MAX);
  let lastFault: KitFault | undefined;

  /**
   * The shown matches of a locator (visible; with `opacity`, also not fully transparent), at most `MATCHES_MAX`; undefined when the locator cannot be resolved here. LOC: a container locator resolves to exactly ONE element or to
   * nothing: no shown heading is no match (the element is not there); more than one shown heading, or no section that heading heads, is undefined with its fault kept for `fault()` (never the first match, never a guess).
   */
  function shown(by: KitLocator, opacity: boolean): KitElement[] | undefined {
    lastFault = undefined;
    if ("containerOf" in by) {
      const anchors = shown(by.containerOf, false);
      if (anchors === undefined) return undefined;
      if (anchors.length === 0) return [];
      if (anchors.length > 1) { lastFault = "anchor_ambiguous"; return undefined; }
      const container = containerAround(anchors[0]!);
      if (container === undefined) { lastFault = "no_container"; return undefined; }
      return visibleMatches([container], opacity);
    }
    const matches = "role" in by ? byRole(by) : byText(by);
    if (matches === undefined) return undefined;
    return visibleMatches(matches, opacity);
  }

  // ---- reading one element

  function deepActive(): KitElement | null {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement !== null && active?.shadowRoot?.activeElement !== undefined) active = active.shadowRoot.activeElement;
    return active;
  }
  /** Whether `inner` is `outer` or inside it, through shadow roots. */
  function within(outer: KitElement, inner: KitElement | null): boolean {
    for (let item = inner; item !== null; item = item.parentElement ?? item.getRootNode().host ?? null) if (item === outer) return true;
    return false;
  }
  function statesOf(element: KitElement): KitElementReading["state"] {
    const aria = (name: string): boolean => element.getAttribute(name) === "true";
    const toggle = element.type === "checkbox" || element.type === "radio";
    return {
      focused: deepActive() === element, focusWithin: element.matches(":focus-within"), pressed: aria("aria-pressed"),
      disabled: element.disabled === true || aria("aria-disabled") || element.closest("fieldset[disabled]") !== null,
      checked: toggle ? element.checked === true : aria("aria-checked"),
      expanded: aria("aria-expanded") || (element.tagName === "DETAILS" && element.open === true),
      selected: element.tagName === "OPTION" ? element.selected === true : aria("aria-selected"),
    };
  }
  const centreOf = (rect: KitRect): { x: number; y: number } => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  const onScreen = (point: { x: number; y: number }): boolean => point.x >= 0 && point.y >= 0 && point.x < view.innerWidth && point.y < view.innerHeight;
  const rootOf = (element: KitElement): KitRoot => { const root = element.getRootNode(); return root.elementFromPoint === undefined ? doc : root; };

  /** Brings an element's centre on screen by scrolling the WINDOW only (never a container: that would un-clip what a container hides), and gives the rect after. */
  function centreOnScreen(element: KitElement): KitRect {
    const rect = element.getBoundingClientRect();
    if (onScreen(centreOf(rect)) || rect.width <= 0 || rect.height <= 0) return rect;
    view.scrollTo(view.scrollX, Math.max(0, rect.top + view.scrollY + rect.height / 2 - view.innerHeight / 2));
    return element.getBoundingClientRect();
  }
  function coveredAt(element: KitElement, rect: KitRect): boolean | undefined {
    const point = centreOf(rect);
    if (!onScreen(point)) return undefined;
    const root = rootOf(element);
    const hit = root.elementFromPoint === undefined ? doc.elementFromPoint(point.x, point.y) : root.elementFromPoint(point.x, point.y);
    return !(hit !== null && within(element, hit));
  }
  /** The layers under the element's centre, from the element down (what its text is drawn on, whatever the positioning). */
  function layersAt(element: KitElement, rect: KitRect): Array<{ background: string; srgb: string; image: boolean }> | undefined {
    const point = centreOf(rect);
    if (!onScreen(point)) return undefined;
    const below = doc.elementsFromPoint(point.x, point.y);
    const from = below.findIndex((item) => within(element, item));
    return (from < 0 ? [] : below.slice(from)).filter((item) => item === element || within(item, element) || !within(element, item)).map((item) => {
      const layer = styleOf(item);
      return { background: layer.backgroundColor, srgb: srgbOf(layer.backgroundColor), image: layer.backgroundImage !== "none" && layer.backgroundImage !== "" };
    });
  }

  // ---- what is drawn of an element (GAP)

  /** Left, top, right, bottom. */
  type Edges = readonly [number, number, number, number];
  const EVERYWHERE: Edges = [-Infinity, -Infinity, Infinity, Infinity];
  /** Elements that draw themselves: their insides are not walked. */
  const DRAWS_ITSELF = new Set(["IMG", "SVG", "VIDEO", "CANVAS", "IFRAME", "OBJECT", "EMBED", "INPUT", "TEXTAREA", "SELECT", "PROGRESS", "METER"]);
  const drawsItself = (element: KitElement): boolean => DRAWS_ITSELF.has(element.tagName.toUpperCase());
  const edgesOf = (rect: KitRect): Edges => [rect.left, rect.top, rect.left + rect.width, rect.top + rect.height];
  const cut = (one: Edges, two: Edges): Edges => [Math.max(one[0], two[0]), Math.max(one[1], two[1]), Math.min(one[2], two[2]), Math.min(one[3], two[3])];
  const around = (one: Edges | undefined, two: Edges): Edges => (one === undefined ? two : [Math.min(one[0], two[0]), Math.min(one[1], two[1]), Math.max(one[2], two[2]), Math.max(one[3], two[3])]);
  const pixels = (style: KitStyle, name: string): number => Number.parseFloat(style.getPropertyValue(name)) || 0;
  const SIDES = ["left", "top", "right", "bottom"] as const;
  /** A box without its borders (`what` "border"), or without its borders and its padding. */
  function insideOf(edges: Edges, style: KitStyle, what: "border" | "padding"): Edges {
    const [left, top, right, bottom] = SIDES.map((side) => pixels(style, `border-${side}-width`) + (what === "padding" ? pixels(style, `padding-${side}`) : 0)) as [number, number, number, number];
    return [edges[0] + left, edges[1] + top, edges[2] - right, edges[3] - bottom];
  }
  const alphaOf = (colour: string): number => (colour === "rgba(0, 0, 0, 0)" ? 0 : Number.parseFloat(/([\d.]+)\)$/u.exec(srgbOf(colour))?.[1] ?? "1"));
  const hasImage = (style: KitStyle): boolean => style.backgroundImage !== "none" && style.backgroundImage !== "";
  /** Whether a background is the very colour already behind it (a white panel on a white page): its edge does not show. */
  function sameAsBehind(element: KitElement, style: KitStyle): boolean {
    const own = srgbOf(style.backgroundColor);
    for (let item = element.parentElement ?? element.getRootNode().host ?? null; item !== null; item = item.parentElement ?? item.getRootNode().host ?? null) {
      const behind = styleOf(item);
      if (hasImage(behind)) return false;
      if (alphaOf(behind.backgroundColor) > 0) return srgbOf(behind.backgroundColor) === own;
    }
    return own === srgbOf("white");
  }
  const hasLine = (style: KitStyle): boolean => SIDES.some((side) => pixels(style, `border-${side}-width`) > 0 && alphaOf(style.getPropertyValue(`border-${side}-color`)) > 0) || style.getPropertyValue("box-shadow") !== "none";
  /** What a box paints of itself: nothing, something that cannot be told from what is behind it, or something that shows. */
  function boxPaint(element: KitElement, style: KitStyle): "nothing" | "unseen" | "seen" {
    if (drawsItself(element) || hasImage(style) || hasLine(style)) return "seen";
    if (alphaOf(style.backgroundColor) === 0) return "nothing";
    return sameAsBehind(element, style) ? "unseen" : "seen";
  }
  /** The part of the page an element's content may be drawn in, by its own `overflow` on each axis. */
  function clipBy(element: KitElement, style: KitStyle, clip: Edges): Edges {
    const inside = insideOf(edgesOf(element.getBoundingClientRect()), style, "border");
    const [x, y] = [style.getPropertyValue("overflow-x") !== "visible", style.getPropertyValue("overflow-y") !== "visible"];
    return cut(clip, [x ? inside[0] : -Infinity, y ? inside[1] : -Infinity, x ? inside[2] : Infinity, y ? inside[3] : Infinity]);
  }
  /** The rects of the text an element holds itself, each no taller than its line (a font's own box is taller than a tight line, and that is not a spill). */
  function textEdgesOf(element: KitElement, style: KitStyle): Edges[] {
    const line = Number.parseFloat(style.getPropertyValue("line-height"));
    return Array.from(element.childNodes).filter((node) => node.nodeType === 3 && folded(node.textContent ?? "") !== "").flatMap((node) => {
      const range = doc.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0).map((rect): Edges => {
        const over = Number.isFinite(line) && rect.height > line ? (rect.height - line) / 2 : 0;
        return [rect.left, rect.top + over, rect.left + rect.width, rect.top + rect.height - over];
      });
    });
  }

  function drawnOf(element: KitElement): KitDrawn {
    const own = edgesOf(element.getBoundingClientRect());
    const leftToRight = styleOf(doc.documentElement).getPropertyValue("direction") !== "rtl";
    let outer: Edges = own;
    let inner: Edges | undefined;
    // A rect of one pixel (text kept for screen readers) or one parked off the page is not seen.
    const seen = (edges: Edges): boolean => {
      const [width, height] = [edges[2] - edges[0], edges[3] - edges[1]];
      return width > 0 && height > 0 && (width > 1 || height > 1) && edges[3] + view.scrollY > 0 && (!leftToRight || edges[2] + view.scrollX > 0);
    };
    const addOuter = (edges: Edges): void => { if (seen(edges)) outer = around(outer, edges); };
    const addInner = (edges: Edges): void => { if (seen(edges)) inner = around(inner, edges); };
    const addBox = (item: KitElement, style: KitStyle, clip: Edges): void => {
      const paint = boxPaint(item, style);
      const box = cut(edgesOf(item.getBoundingClientRect()), clip);
      if (paint !== "nothing") addOuter(box);
      if (paint === "seen") addInner(box);
    };
    const addText = (item: KitElement, style: KitStyle, clip: Edges): void => {
      const texts = textEdgesOf(item, style);
      const inside = clipBy(item, style, clip);
      for (const text of texts) addOuter(cut(text, inside));
      const words = texts.reduce<Edges | undefined>(around, undefined);
      if (words === undefined) return;
      // The element's own text ends where its words end; a text block inside it keeps its column (a paragraph's ragged right side is not space).
      const room = insideOf(edgesOf(item.getBoundingClientRect()), style, "padding");
      addInner(cut(item === element ? [words[0], room[1], words[2], room[3]] : room, inside));
    };
    const childrenOf = (item: KitElement): KitElement[] => [item.shadowRoot, item].flatMap((root) => Array.from(root?.children ?? [])).filter((child) => !SKIPPED.has(child.tagName));
    const clipOf = (item: KitElement, position: string, clip: Edges, held: Edges): Edges => (position === "fixed" ? EVERYWHERE : position === "absolute" && item !== element ? held : clip);
    /** `clip`: what cuts an ordinary child; `held`: what cuts an absolutely placed one (it leaves every clip up to its nearest positioned ancestor). */
    const visit = (item: KitElement, clip: Edges, held: Edges): void => {
      const style = styleOf(item);
      if (style.display === "none" || (Number.parseFloat(style.opacity) || 0) === 0) return;
      const position = style.getPropertyValue("position");
      const from = clipOf(item, position, clip, held);
      if (style.visibility === "visible" && style.display !== "contents") {
        addBox(item, style, from);
        if (!drawsItself(item)) addText(item, style, from);
      }
      if (drawsItself(item)) return;
      const next = style.display === "contents" ? from : clipBy(item, style, from);
      const places = position !== "static" || style.getPropertyValue("transform") !== "none";
      for (const child of childrenOf(item)) visit(child, next, places ? next : held);
    };
    let clip = EVERYWHERE;
    for (let item = element.parentElement ?? element.getRootNode().host ?? null; item !== null && item !== doc.body && item !== doc.documentElement; item = item.parentElement ?? item.getRootNode().host ?? null) clip = clipBy(item, styleOf(item), clip);
    visit(element, clip, EVERYWHERE);
    const asBox = (edges: Edges): [number, number, number, number] => [edges[0] + view.scrollX, edges[1] + view.scrollY, edges[2] - edges[0], edges[3] - edges[1]];
    return { outer: asBox(outer), inner: inner === undefined ? null : asBox(inner) };
  }

  function readElement(element: KitElement, request: KitReadRequest): KitElementReading {
    const scrolledFrom = [view.scrollX, view.scrollY] as const;
    const first = element.getBoundingClientRect();
    const box: [number, number, number, number] = [first.left + view.scrollX, first.top + view.scrollY, first.width, first.height];
    const drawn = request.drawn === true ? drawnOf(element) : undefined;
    const rect = centreOnScreen(element);
    const style = styleOf(element);
    const reading: KitElementReading = { box, opacity: opacityOf(element), covered: coveredAt(element, rect), raw: request.property === undefined ? "" : style.getPropertyValue(request.property), state: statesOf(element) };
    if (drawn !== undefined) reading.drawn = drawn;
    if (request.colour === true) reading.srgb = srgbOf(reading.raw);
    if (request.stack === true) {
      const layers = layersAt(element, rect);
      if (layers !== undefined) reading.layers = layers;
      reading.textColour = style.color;
      reading.textSrgb = srgbOf(style.color);
    }
    // The window's scroll is put back: the page is left where the app left it.
    if (view.scrollX !== scrolledFrom[0] || view.scrollY !== scrolledFrom[1]) view.scrollTo(scrolledFrom[0], scrolledFrom[1]);
    return reading;
  }

  // ---- the canary's planted values

  let saved: Array<{ element: KitElement; property: string; value: string; priority: string; transition: string; transitionPriority: string; computed: string }> = [];

  function plant(by: KitLocator, property: string, value: string): { found: boolean; planted: number } {
    const elements = shown(by, true);
    if (elements === undefined) return { found: false, planted: 0 };
    for (const element of elements) {
      const { style } = element;
      saved.push({ element, property, value: style.getPropertyValue(property), priority: style.getPropertyPriority(property), transition: style.getPropertyValue("transition"), transitionPriority: style.getPropertyPriority("transition"), computed: styleOf(element).getPropertyValue(property) });
      style.setProperty("transition", "none", "important");
      style.setProperty(property, value, "important");
    }
    return { found: true, planted: elements.length };
  }
  let checking: typeof saved = [];
  const putBack = (entry: (typeof saved)[number]): boolean => {
    const { style } = entry.element;
    return style.getPropertyValue(entry.property) === entry.value && style.getPropertyPriority(entry.property) === entry.priority && entry.element.isConnected && styleOf(entry.element).getPropertyValue(entry.property) === entry.computed;
  };
  /** Puts every planted value back and CHECKS it: the inline value, its priority and the resolved value must all be what they were. False when any is not (the caller says so; it is never swallowed). */
  function restore(): { ok: boolean } {
    for (const entry of saved) {
      const { style } = entry.element;
      if (entry.value === "") style.removeProperty(entry.property); else style.setProperty(entry.property, entry.value, entry.priority);
      // The style is resolved once with transitions still off, so putting the page's own transition back cannot animate from the planted value.
      styleOf(entry.element).getPropertyValue(entry.property);
      if (entry.transition === "") style.removeProperty("transition"); else style.setProperty("transition", entry.transition, entry.transitionPriority);
    }
    checking = saved;
    saved = [];
    // Nothing to put back means this world never saw the plant (a navigation made a new world between the plant and the restore): the page is not known to be as it was, so it is never "ok".
    return { ok: checking.length > 0 && checking.every(putBack) };
  }

  let wideBefore: { scroll: number; client: number } | undefined;
  const widths = (): { scroll: number; client: number } => ({ scroll: Math.max(doc.documentElement.scrollWidth, doc.body?.scrollWidth ?? 0), client: doc.documentElement.clientWidth });
  function plantWide(): { ok: boolean } {
    wideBefore = widths();
    const node = doc.createElement("div");
    node.setAttribute(CANARY_MARK, "");
    node.style.cssText = "display:block !important; position:static !important; flex:none !important; width:calc(100vw + 200px) !important; min-width:calc(100vw + 200px) !important; max-width:none !important; height:1px !important; visibility:hidden !important;";
    (doc.body ?? doc.documentElement).appendChild(node);
    return { ok: true };
  }
  let wideAfter: { scroll: number; client: number } | undefined;
  const wideGone = (): boolean => {
    const now = widths();
    return [...doc.querySelectorAll(`[${CANARY_MARK}]`)].length === 0 && wideAfter !== undefined && now.scroll === wideAfter.scroll && now.client === wideAfter.client;
  };
  function removeWide(): { ok: boolean } {
    for (const node of doc.querySelectorAll(`[${CANARY_MARK}]`)) node.remove();
    wideAfter = wideBefore;
    wideBefore = undefined;
    return { ok: wideGone() };
  }
  function checkRestored(): { ok: boolean } {
    const ok = checking.every(putBack) && (wideAfter === undefined || wideGone());
    checking = [];
    wideAfter = undefined;
    return { ok };
  }

  // ---- the focus trap (WAI-ARIA dialog pattern)

  let trap: { dialog: KitElement; opener: KitElement; seen: KitElement[] } | undefined;
  let pinned: { by: string; openers: KitElement[] } | undefined;
  function trapPin(opener: KitLocator): { found: boolean; openers: number } {
    pinned = undefined;
    const openers = shown(opener, false);
    if (openers === undefined) return { found: false, openers: 0 };
    pinned = { by: JSON.stringify(opener), openers };
    return { found: true, openers: openers.length };
  }
  function trapBegin(dialog: KitLocator, opener: KitLocator): { found: boolean; dialogs: number; openers: number; inside: boolean } {
    const dialogs = shown(dialog, false);
    // The opener pinned before the steps is the one when it is still in the page; otherwise it is looked up now, as before.
    const kept = pinned !== undefined && pinned.by === JSON.stringify(opener) && pinned.openers.length > 0 && pinned.openers.every((element) => element.isConnected) ? pinned.openers : undefined;
    const openers = kept ?? shown(opener, false);
    if (dialogs === undefined || openers === undefined) return { found: false, dialogs: 0, openers: 0, inside: false };
    const [first] = dialogs;
    const [button] = openers;
    trap = first === undefined || button === undefined ? undefined : { dialog: first, opener: button, seen: [] };
    const active = deepActive();
    const inside = first !== undefined && active !== null && within(first, active);
    if (trap !== undefined && inside && active !== null) trap.seen.push(active);
    return { found: true, dialogs: dialogs.length, openers: openers.length, inside };
  }
  function trapStep(): { inside: boolean; revisit: boolean; lost: boolean } {
    const active = deepActive();
    if (trap === undefined) return { inside: false, revisit: false, lost: true };
    if (active === null) return { inside: false, revisit: false, lost: false };
    const revisit = trap.seen.includes(active);
    trap.seen.push(active);
    // A native modal (`<dialog>.showModal()`) keeps the page behind it inert: when Tab runs past its last control focus goes to the browser's own interface (the page's body is the active element) and comes back to the first control. That is not a leak into the page.
    const toBrowser = active.tagName === "BODY" && trap.dialog.matches(":modal");
    return { inside: within(trap.dialog, active) || toBrowser, revisit, lost: false };
  }
  function trapEnd(dialog: KitLocator): { dialogShown: boolean; onOpener: boolean; lost: boolean } {
    if (trap === undefined) return { dialogShown: false, onOpener: false, lost: true };
    // LOC review: a dialog locator that cannot be resolved now (a container locator whose heading became ambiguous, or heads no container) says nothing about whether the dialog closed: never "closed" (`lost`: couldn't check).
    const open = shown(dialog, false);
    if (open === undefined) return { dialogShown: false, onOpener: false, lost: true };
    return { dialogShown: open.includes(trap.dialog), onOpener: deepActive() === trap.opener, lost: false };
  }

  // ---- the kit

  const kit: MeasureKit = {
    async settle(waitMs) {
      const fonts = await Promise.race([doc.fonts.ready.then(() => true), new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, waitMs); })]);
      // Animations are put at their end (finite) or cancelled (infinite), as Playwright does for its pictures.
      for (const animation of doc.getAnimations()) {
        try {
          const timing = animation.effect?.getComputedTiming();
          if (timing !== undefined && Number.isFinite(timing.endTime)) animation.finish(); else animation.cancel();
        } catch { animation.cancel(); }
      }
      return { fonts: fonts && doc.fonts.status === "loaded" };
    },
    read(request) {
      const elements = shown(request.by, request.opacity);
      if (elements === undefined) return { found: false };
      const readings = elements.map((element) => readElement(element, request));
      return { found: true, elements: request.uncovered ? readings.filter((reading) => reading.covered !== true) : readings };
    },
    textEquals(by, equals) {
      const elements = shown(by, true);
      if (elements === undefined) return { found: false, shown: 0, equal: false };
      return { found: true, shown: elements.length, equal: elements.some((element) => renderedOf(element) === folded(equals)) };
    },
    accessible(by, test) {
      const elements = shown(by, false);
      if (elements === undefined) return { found: false, flags: [] };
      const flags = withAxeTree((axe) => elements.map((element) => (test.role !== undefined ? roleOf(axe, element) === test.role : nameOf(axe, element) === folded(test.name ?? ""))));
      return flags === undefined ? { found: false, flags: [] } : { found: true, flags };
    },
    widths,
    async axe(rule, scope) {
      const elements = scope === null ? [] : shown(scope, false);
      if (elements === undefined) return { found: false };
      const { axe } = view;
      if (axe === undefined) return { found: true, shown: elements.length, noEngine: true };
      if (scope !== null && elements.length !== 1) return { found: true, shown: elements.length, violations: 0, incomplete: 0, passes: 0 };
      const result = await axe.run(scope === null ? doc : elements[0], { runOnly: { type: "rule", values: [rule] }, iframes: false, resultTypes: ["violations", "incomplete", "passes"] });
      return { found: true, shown: 1, violations: result.violations.length, incomplete: result.incomplete.length, passes: result.passes.length };
    },
    target(by, action) {
      const elements = shown(by, false);
      if (elements === undefined) return { found: false, shown: 0, x: 0, y: 0, covered: true };
      const [element] = elements;
      if (element === undefined || elements.length !== 1) return { found: true, shown: elements.length, x: 0, y: 0, covered: true };
      if (action !== "point") { element.focus(); if (action === "select") element.select?.(); }
      const rect = centreOnScreen(element);
      const point = centreOf(rect);
      return { found: true, shown: 1, x: point.x, y: point.y, covered: coveredAt(element, rect) !== false };
    },
    plant, restore, plantWide, removeWide, checkRestored, trapPin, trapBegin, trapStep, trapEnd,
    fault: () => lastFault,
  };
  view.__rovaraMeasureKit = kit;
}
