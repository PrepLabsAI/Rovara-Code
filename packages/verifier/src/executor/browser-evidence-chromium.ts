// TE-H1 browser evidence: the real driver. The project's own start command starts the app (in its own process group, so stopping it stops only what it started; a start command that
// daemonizes out of the group is left to the sandbox's own teardown), and a headless Chromium (Playwright's pipe launch, its own sandbox on) opens each route on the app's
// origin only (`http://127.0.0.1:<port>`; any other origin is aborted before and during the load; WebSockets are not routed, which the sandbox's network walls cover).
//
// Masking, in this order, around the one JPEG: every frame's text, open shadow roots, form values, placeholders, image alt text and title are scrubbed (contracts' text masks); the
// page's own scripts are stopped (CDP `Emulation.setScriptExecutionDisabled`; this stops timers, frames and event handlers but not a promise continuation already queued); the
// network is then cut (the context goes offline), so no late answer can bring new data; everything is scrubbed again; a verify pass re-reads it all (each text node, field and alt, and the joined
// visible text of the page and of each shadow root, which catches a secret split over several nodes); the masked elements are painted over and the picture taken; and the verify pass
// runs AGAIN after the picture: raw text that reached the paint is still in the page then (nothing rewrites it back to masked), so any match means the picture is dropped ("withheld").
// Not reachable by any text scrub, and so left to mask selectors: canvas (masked by default), images' own pixels, CSS generated content, closed shadow roots, and out-of-process frames
// (another origin's frames are aborted). Every step is bounded by the page's time; the context is closed after each page, which also ends a renderer that is still busy.
// VIDEO (slice 4) cannot be masked this way: a recording is of the live page from its first frame, before any scrub. So it is asked for only by a run whose recipe says the app shows fixture data only, never for an app behind
// a login (the sign-in runs in its own context, which is never recorded), and the recording of a page is kept only when that page failed or showed errors: every other recording is deleted unread.
// MEASURE CHECKS (BV2, BV1's `pageMeasures`): when a capture carries them, they are read in visits of their OWN (page-measure.ts), after the picture's visit and with their own share of the page's time: one fresh context per
// screen size and list of steps, with the fixed measuring environment (reduced motion, light, UTC, en-US, scale 1), the same origin rule and session, never recorded and never photographed. So a measure check can neither
// change the picture (whose context is as it was) nor cost rung 2's verdicts (which are settled in the picture's visit first), and the live canary's planted values are never in any picture or video.
// STATE PICTURES (PCV): when asked, each measure visit's state is photographed in a visit of its OWN after the measure visits, with the time they left: a fresh context at the visit's screen size, the page loaded, the visit's steps taken,
// then the same masking as the route picture (`frozenShot`). It never follows a canary or a focus trap (those live only in the measure visits' contexts), and the route pictures are taken exactly as before.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Video } from "playwright-core";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, BROWSER_EVIDENCE_TEXT_MASK, BROWSER_EVIDENCE_TEXT_MASKS, BROWSER_EVIDENCE_TEXT_SCAN_MAX, BROWSER_EVIDENCE_VIDEO_MAX_BYTES, BROWSER_EVIDENCE_VIDEO_SIZE, browserEvidenceSecretMasks, browserEvidenceVideoEligible, createBrowserTraceRecorder, isBrowserEvidenceRoute, isWebm, scrubVisibleText,
  DEFAULT_PAGE_MEASURE_POLICY, pageViewportSizeOf, pageMeasureCheckIdOf, BROWSER_EVIDENCE_STATE_PICTURES_MAX,
  type BrowserEvidenceExecutorSignIn, type BrowserEvidenceSignInValues, type PageAssertion, type PageMeasureAssertion, type PageMeasurePolicy, type PageMeasuredValue,
} from "@agentx/contracts";
import type { BrowserEvidenceCaptureAnswer, BrowserEvidenceDriver, BrowserEvidenceSide } from "./browser-evidence.js";
import { assertionCheckFor, checkAfterLoad, pageIsBlank, showsSignInWall, signedOutPathOf, withVerdicts, type AssertionCheck } from "./browser-evidence-assertions.js";
import {
  MEASURE_CONTEXT_OPTIONS, absentPageSide, firstReadsOf, isPendingMeasure, measureVisit, measureVisitsOf, openMeasureWorld, runSteps, withholdMeasures,
  type CanaryResult, type MeasureAnswer, type MeasureSideAnswer, type MeasureVisitPlan,
} from "./page-measure.js";

/** The e2e capture's JPEG quality and screenshot timeout (web-runtime.ts). */
const SCREENSHOT_QUALITY = 70;
const SCREENSHOT_TIMEOUT_MS = 5_000;
const VIEWPORT = { width: 1280, height: 720 } as const;
const READY_POLL_MS = 200;
const PROBE_TIMEOUT_MS = 1_000;
const STOP_GRACE_MS = 3_000;
const STOP_KILLED_MS = 2_000;
/** How long `stop` waits, after the app's group is gone, for the port to stop accepting connections. */
const STOP_PORT_MS = 3_000;
const PORT_POLL_MS = 20;
const CLOSE_MS = 5_000;
/** The share of a page's time its measure checks have, when it has any: the picture's visit (and rung 2 in it) keeps the rest. */
const MEASURE_SHARE = 0.5;
/**
 * PCV: the state pictures (one per measure visit, after its steps) are taken with what the measure visits left of the page's time, never at their cost, and end this long before the page's time so the runner's race for the
 * page is never lost to them. A visit whose share is under `STATE_SHOT_MIN_MS` gets no state picture (never a half-taken one).
 */
const STATE_MARGIN_MS = 500;
const STATE_SHOT_MIN_MS = 1_500;

/** axe-core's source from the pinned package (4.14.1), read once; undefined when it is not installed (an `axeRulePasses` check, and a role locator of a measure check, are then "couldn't check"). */
let axeSourceRead: Promise<string | undefined> | undefined;
export function axeCoreSource(): Promise<string | undefined> {
  axeSourceRead ??= (async () => {
    try { return await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8"); } catch { return undefined; }
  })();
  return axeSourceRead;
}
/** After the page's load, the page's own requests are given this long to finish, and then this long of quiet, before the page is read and frozen: an app prints its errors when an answer to a request it made on load comes back, which is after "load" (on a loaded machine, well after). An app that never goes quiet (polling, a stream) is read at the cap. */
const NETWORK_SETTLE_MAX_MS = 2_000;
const NETWORK_QUIET_MS = 150;
/** One step of a sign-in (a field that is not there, a button that does nothing) and the wait for the signed-in page: past these it is a sign-in that did not work, not a run that ran out of time. */
const SIGN_IN_STEP_MS = 5_000;
const SIGN_IN_WAIT_MS = 6_000;
/** The page's nodes and form fields read at most, and its characters in all; a page with more is not photographed. */
const PAGE_NODES_MAX = 50_000;
const PAGE_CHARS_MAX = 2_000_000;
/** Elements the app itself marks as private: a page with one is not a fixture-only page, so no recording of it is kept (the pictures paint these over; a recording cannot). */
const PRIVATE_MARKERS = "[data-rovara-mask], [data-private]";
/** The markers of one capture: those, and every mask selector the OWNER added to the recipe (the defaults, like `canvas`, are not: an owner who masks `.balance` has said that region holds real data, which a recording would show unmasked). */
const markersOf = (maskSelectors: readonly string[]): string => [PRIVATE_MARKERS, ...maskSelectors.filter((selector) => !BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS.includes(selector))].join(", ");

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

// ---- the app

export type ProjectApp = Readonly<{ stop(): Promise<void> }>;
export type ProjectAppStart = { status: "ready"; app: ProjectApp } | { status: "app_did_not_start" | "time_limit" };

/** Whether anything accepts a TCP connection on the loopback port (any listener, whatever it answers). */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Whether the app answers HTTP on the loopback port at this path (any status below 500). */
function answers(port: number, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = request({ host: "127.0.0.1", port, path, method: "GET", timeout: PROBE_TIMEOUT_MS }, (response) => { response.resume(); resolve((response.statusCode ?? 500) < 500); });
    probe.once("timeout", () => { probe.destroy(); resolve(false); });
    probe.once("error", () => resolve(false));
    probe.end();
  });
}

/** A port the OS just gave out (listen on 0), on loopback. It is free now; another process can still take it before the app binds, which is why `startProjectAppOnFreePort` asks again. */
function osFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
  });
}

/**
 * `startProjectApp` on a port the OS chose, so that no caller picks a port first and loses a race for it. An app that exits at once (its port was taken between the OS's answer and its own bind, or it did not start) is tried
 * again on a new port, up to `attempts` times; an app that ran but never answered (`time_limit`) is not tried again. The port it listens on is in the answer.
 */
export async function startProjectAppOnFreePort(input: Omit<Parameters<typeof startProjectApp>[0], "port"> & { attempts?: number }): Promise<ProjectAppStart & { port: number }> {
  const attempts = Math.max(1, Math.min(input.attempts ?? 4, 8));
  let last: ProjectAppStart & { port: number } = { status: "app_did_not_start", port: 0 };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let port: number;
    try { port = await osFreePort(); } catch { return last; }
    const started = await startProjectApp({ ...input, port });
    last = { ...started, port };
    if (started.status !== "app_did_not_start") return last;
  }
  return last;
}

/**
 * Starts the project's app with its own start command (`/bin/sh -c`, inside the sandbox, in `cwd`, with only `env` and `PORT`), in a new process group, and waits until
 * `http://127.0.0.1:<port><readyPath>` answers. Refuses a port anything already listens on (it would photograph another program). An app that exits, or does not answer within
 * `timeoutMs`, is stopped and reported; `stop` ends the whole group and waits for it.
 */
export async function startProjectApp(input: { command: string; cwd: string; port: number; readyPath?: string | undefined; timeoutMs: number; env: Readonly<Record<string, string>> }): Promise<ProjectAppStart> {
  const readyPath = input.readyPath ?? "/";
  if (typeof input.command !== "string" || input.command.length === 0 || !Number.isInteger(input.port) || input.port < 1_024 || input.port > 65_535 || !isBrowserEvidenceRoute(readyPath)) return { status: "app_did_not_start" };
  if (await listening(input.port)) return { status: "app_did_not_start" };
  let child: ChildProcess;
  try {
    child = spawn("/bin/sh", ["-c", input.command], { cwd: input.cwd, env: { ...input.env, PORT: String(input.port) }, detached: true, stdio: "ignore" });
  } catch { return { status: "app_did_not_start" }; }
  let exited = false;
  child.once("exit", () => { exited = true; });
  child.once("error", () => { exited = true; });
  const groupAlive = () => { if (child.pid === undefined) return false; try { process.kill(-child.pid, 0); return true; } catch { return false; } };
  const signalGroup = (signal: NodeJS.Signals) => { if (child.pid !== undefined) { try { process.kill(-child.pid, signal); } catch { /* the group is already gone */ } } };
  // Waits until nothing of the group is left (not only its leader, the shell): the app the shell started can outlive the shell by a moment, and the next side must find the port free.
  const groupGone = async (ms: number): Promise<void> => {
    const end = Date.now() + ms;
    while (groupAlive() && Date.now() < end) await pause(25);
  };
  const stopGroup = async (): Promise<void> => {
    // The group, not only the shell: the app the shell started is in it. Only this group, never by name; never signalled again once it is gone (its id could be reused).
    if (!groupAlive()) return;
    signalGroup("SIGTERM");
    await groupGone(STOP_GRACE_MS);
    if (groupAlive()) signalGroup("SIGKILL");
    await groupGone(STOP_KILLED_MS);
  };
  // The group can be gone (no process of it is listed any more) while the app's listening socket still accepts connections: seen on macOS, where `stop` answered and the next side's start found the port taken three
  // milliseconds before the app's exit was even reported; a start command that hands the app to another session leaves the same state for as long as the app runs. The next side starts on this very port and refuses a
  // port anything listens on ("the app did not start", so the run read "could not check"). What `stop` promises is a free port, so after the group is gone it waits until nothing accepts connections there
  // (bounded: a port something else took meanwhile does not hold the run).
  const portReleased = async (): Promise<void> => {
    const end = Date.now() + STOP_PORT_MS;
    while (await listening(input.port) && Date.now() < end) await pause(PORT_POLL_MS);
  };
  const stop = async (): Promise<void> => { await stopGroup(); await portReleased(); };
  const deadline = Date.now() + Math.max(0, input.timeoutMs);
  while (Date.now() < deadline) {
    if (exited) { await stopGroup(); return { status: "app_did_not_start" }; }
    if (await answers(input.port, readyPath)) {
      if (exited) { await stopGroup(); return { status: "app_did_not_start" }; }
      return { status: "ready", app: Object.freeze({ stop }) };
    }
    await pause(READY_POLL_MS);
  }
  await stopGroup();
  return { status: "time_limit" };
}

// ---- the page

type PageArg = { masks: ReadonlyArray<{ source: string; flags: string; label?: boolean }>; mask: string; maxText: number; maxNodes: number; maxChars: number; verify: boolean; maskedSelector: string; markers: string };
/** `changed` (scrub mode only): the page had text a mask rewrote. That is the proof that what the page showed before the scrub was not fixture data only: a recording of it would hold the raw text. */
type PageVerdict = "clean" | "dirty" | "too_large" | "changed" | "changed_too_large";

/**
 * Runs IN THE PAGE (each frame). `verify: false` replaces every text mask in the text nodes (light DOM and open shadow roots), form values, placeholders and the title. `verify: true`
 * changes nothing and says "dirty" when any of them, or the joined visible text of the page or of a shadow root, still matches a mask (fields inside a masked element and hidden fields
 * are not read: they are painted over, or never shown). "too_large" past the node or character budget. Self-contained: everything it uses is in its argument. This package has no DOM
 * types, so the document is described by the little this function touches (1 and 4 are ELEMENT_NODE and SHOW_ELEMENT|SHOW_TEXT's text bit).
 */
function maskPage(arg: PageArg): PageVerdict {
  type Field = { value?: unknown; placeholder?: unknown; type?: unknown; closest?(selector: string): unknown; getAttribute?(name: string): string | null; setAttribute?(name: string, value: string): void; complete?: unknown; naturalWidth?: unknown };
  type Child = { nodeType: number; nodeValue: string | null; innerText?: unknown };
  type Root = { querySelectorAll(selector: string): ArrayLike<Field>; childNodes?: ArrayLike<Child> };
  type Node = { nodeType: number; nodeValue: string | null; shadowRoot?: Root | null; parentNode?: { nodeName?: string } | null };
  type Doc = Root & { documentElement: unknown; title: string; body: { innerText?: unknown } | null; createTreeWalker(root: unknown, show: number): { nextNode(): Node | null } };
  const doc = (globalThis as unknown as { document: Doc }).document;
  const patterns = arg.masks.map((item) => new RegExp(item.source, item.flags));
  const plain = arg.masks.filter((item) => item.label !== true).map((item) => new RegExp(item.source, item.flags));
  const labelled = arg.masks.filter((item) => item.label === true).map((item) => new RegExp(item.source, item.flags));
  const hits = (text: string): boolean => text.length > arg.maxText || patterns.some((pattern) => text.search(pattern) !== -1);
  // Joined text may be long: it is read in overlapping windows (the character budget already bounds it), so a long page is not withheld for its length alone.
  const joinedHits = (text: string, among: RegExp[]): boolean => {
    for (let start = 0; start < text.length; start += arg.maxText - 1_000) {
      const window = text.slice(start, start + arg.maxText);
      if (among.some((pattern) => window.search(pattern) !== -1)) return true;
      if (start + arg.maxText >= text.length) break;
    }
    return false;
  };
  const scrub = (text: string): string => {
    if (text.length > arg.maxText) return arg.mask;
    let out = text;
    for (const pattern of patterns) out = out.replace(pattern, arg.mask);
    return out;
  };
  const masked = (field: Field): boolean => { try { return arg.maskedSelector !== "" && typeof field.closest === "function" && field.closest(arg.maskedSelector) !== null; } catch { return false; } };
  const unseen = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  let nodes = 0;
  let chars = 0;
  let changed = false;
  // A page over the budget in scrub mode that had already rewritten something still says so (`changed_too_large`): the page is not photographed, but the run learns it was not fixture-only.
  const tooBig = (): PageVerdict => (!arg.verify && changed ? "changed_too_large" : "too_large");
  const pending: unknown[] = [doc.documentElement];
  const roots: Array<{ root: Root; joined: string[] }> = [{ root: doc, joined: [] }];
  while (pending.length > 0) {
    const top = pending.pop();
    const walker = doc.createTreeWalker(top, 5);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      nodes += 1;
      if (nodes > arg.maxNodes) return tooBig();
      if (node.nodeType === 1) {
        const shadow = node.shadowRoot;
        if (shadow !== null && shadow !== undefined) { pending.push(shadow); roots.push({ root: shadow, joined: [] }); }
        continue;
      }
      if (unseen.has(node.parentNode?.nodeName ?? "")) continue;
      const text = node.nodeValue ?? "";
      chars += text.length;
      if (chars > arg.maxChars) return tooBig();
      if (arg.verify) { if (hits(text)) return "dirty"; continue; }
      const out = scrub(text);
      if (out !== text) { node.nodeValue = out; changed = true; }
    }
  }
  for (const { root } of roots) {
    for (const field of Array.from(root.querySelectorAll("input, textarea"))) {
      nodes += 1;
      if (nodes > arg.maxNodes) return tooBig();
      if (field.type === "hidden") continue;
      for (const key of ["value", "placeholder"] as const) {
        const text = field[key];
        if (typeof text !== "string" || text === "") continue;
        chars += text.length;
        if (chars > arg.maxChars) return tooBig();
        if (arg.verify) { if (!masked(field) && hits(text)) return "dirty"; } else {
          // (Text inside an element the picture paints over still counts: a recording is not painted over.)
          const out = scrub(text);
          if (out !== text) changed = true;
          field[key] = out;
        }
      }
    }
  }
  // Alt text is painted in place of an image that does not load (and another origin's images are aborted): scrubbed, verified, and blanked for a broken image.
  for (const { root } of roots) {
    for (const image of Array.from(root.querySelectorAll("img[alt], input[alt], area[alt]"))) {
      nodes += 1;
      if (nodes > arg.maxNodes) return tooBig();
      const alt = image.getAttribute?.("alt") ?? "";
      chars += alt.length;
      if (chars > arg.maxChars) return tooBig();
      if (alt === "") continue;
      if (arg.verify) { if (!masked(image) && hits(alt)) return "dirty"; continue; }
      const broken = image.complete === true && image.naturalWidth === 0;
      const out = scrub(alt);
      if (out !== alt) changed = true;
      image.setAttribute?.("alt", broken ? "" : out);
    }
  }
  if (!arg.verify) {
    const title = scrub(doc.title);
    if (title !== doc.title) changed = true;
    doc.title = title;
    // An element the app itself marks as private (`data-private`, `data-rovara-mask`) is the app saying it shows private data: not a fixture-only page, whatever its text matches.
    // (A selector that cannot be read counts as a hit: fail closed.)
    for (const { root } of roots) { try { if (arg.markers !== "" && root.querySelectorAll(arg.markers).length > 0) changed = true; } catch { changed = true; } }
    return changed ? "changed" : "clean";
  }
  if (hits(doc.title)) return "dirty";
  // The page's text as it is composed on screen (shadow roots in place of their hosts' children, slotted nodes where their slot is, hidden elements left out, whitespace
  // collapsed, a line break at every block edge and <br>), read whole so a secret split over several elements is seen. Two views from one walk: `shown`, everything as rendered, for
  // the ordinary masks; and `labels`, for the labelled masks, where a form field is a marker line, a link or a button is its own line (its text kept) and a label's edges start a line.
  type El = Child & { tagName?: string; getAttribute?(name: string): string | null; shadowRoot?: { childNodes: ArrayLike<Child> } | null; childNodes?: ArrayLike<Child>; assignedNodes?(options: { flatten: boolean }): ArrayLike<Child> };
  const view = globalThis as unknown as { getComputedStyle(element: unknown): { display: string; visibility: string; whiteSpace?: string } };
  const skipped = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE"]);
  // In the label view: a form field is a line of its own holding only a marker (too short to be a value), so a "Password:" label is never "followed" across its own field; a link
  // or a button is a line of its own WITH its text, so a value inside one (a click-to-copy key, a key that is a link) is still read as the line after its label.
  const fields = new Set(["SELECT", "INPUT", "TEXTAREA"]);
  const lines = new Set(["A", "BUTTON", "SUMMARY"]);
  let shown = "";
  let labels = "";
  // A second label view, `inline`: the same, except links and buttons do not break lines, so a label beside a button ("API key: [Hide key] abcd1234"), a value inside a link with
  // more text, or a label that is itself a link is read on one line. The labelled masks run over both views.
  let inline = "";
  let walked = 0;
  let tooLarge = false;
  const walk = (node: El, visible: boolean, pre: boolean): void => {
    if (tooLarge) return;
    walked += 1;
    if (walked > arg.maxNodes || shown.length > arg.maxChars) { tooLarge = true; return; }
    if (node.nodeType === 3) {
      if (!visible) return;
      // Whitespace as it is rendered: collapsed, except where the element keeps it (pre), so numbers on separate lines stay on separate lines.
      const text = pre ? (node.nodeValue ?? "") : (node.nodeValue ?? "").replace(/[ \t\n\r\f]+/gu, " ");
      shown += text;
      labels += text;
      inline += text;
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    const tag = node.tagName ?? "";
    if (skipped.has(tag)) return;
    let block = false;
    let seen = visible;
    let keep = pre;
    if (node.nodeType === 1) {
      const style = view.getComputedStyle(node);
      if (style.display === "none") return;
      seen = style.visibility !== "hidden" && style.visibility !== "collapse";
      block = !style.display.startsWith("inline") && style.display !== "contents";
      keep = typeof style.whiteSpace === "string" ? style.whiteSpace.startsWith("pre") || style.whiteSpace === "break-spaces" : pre;
    }
    if (tag === "BR") { shown += "\n"; labels += "\n"; inline += "\n"; return; }
    const field = fields.has(tag);
    const line = lines.has(tag) || node.getAttribute?.("role") === "button";
    const edge = block || line || tag === "LABEL";
    if (block) shown += "\n";
    if (field) { labels += "\n\u25aa\n"; inline += "\n\u25aa\n"; }
    else { if (edge) labels += "\n"; if (block || tag === "LABEL") inline += "\n"; }
    const slotted = tag === "SLOT" && typeof node.assignedNodes === "function" ? Array.from(node.assignedNodes({ flatten: true })) : [];
    const children = node.shadowRoot ? Array.from(node.shadowRoot.childNodes) : slotted.length > 0 ? slotted : Array.from(node.childNodes ?? []);
    for (const child of children) walk(child, seen, keep);
    if (block) shown += "\n";
    if (edge || field) labels += "\n";
    if (block || tag === "LABEL" || field) inline += "\n";
  };
  walk(doc.documentElement as El, true, false);
  if (tooLarge) return "too_large";
  // Empty lines left by nested block edges are folded, so a <dt> label and its <dd> value are on neighbouring lines.
  if (joinedHits(shown, plain) || joinedHits(labels.replace(/(?:[^\S\n]*\n)+/gu, "\n"), labelled) || joinedHits(inline.replace(/(?:[^\S\n]*\n)+/gu, "\n"), labelled)) return "dirty";
  return "clean";
}

export type ChromiumEvidenceDriverInput = Readonly<{
  /** A Chromium the caller owns (`openEvidenceChromium`, or a launched one in tests). */
  browser: Pick<Browser, "newContext">;
  /** The app's origin, `http://127.0.0.1:<port>`: the only origin a page may load from. */
  origin: string;
  app: Readonly<{ start(side: BrowserEvidenceSide, timeoutMs: number): Promise<"ready" | "app_did_not_start" | "time_limit">; stop(side: BrowserEvidenceSide): Promise<void> }>;
  /**
   * Slice 3, an app behind a login: the form and the saved values. `signIn()` opens the login page in a scratch browser context, fills the two fields, presses the button and waits for the signed-in page; the session
   * (in memory only) is then the starting point of every page. Both values are also masks of the page's own text, in every encoding an app may echo them in, so a page that shows the account never shows it.
   */
  signIn?: Readonly<{ form: BrowserEvidenceExecutorSignIn; values: BrowserEvidenceSignInValues }>;
  /** The strictness knobs of measure checks (screen sizes, stable reads, canary kinds); the proposed default when absent. */
  measurePolicy?: PageMeasurePolicy;
  /** BV5: the base side's first reads, when the base side was read by another process (the capture program runs once per side): the change's canary plants them first. */
  measureBase?: ReadonlyMap<string, PageMeasuredValue>;
}>;

/** A capture's options with the page's measure checks (BV1's `pageMeasures`, flat), and its answer with their sides (`MeasureAnswer`). PCV: `statePictures` also takes one picture per measure visit after its steps. */
export type ChromiumCaptureOptions = Parameters<BrowserEvidenceDriver["capture"]>[2] & { measures?: readonly PageMeasureAssertion[]; statePictures?: true };
export type ChromiumCaptureAnswer = BrowserEvidenceCaptureAnswer & Partial<MeasureAnswer>;
type StateShot = NonNullable<BrowserEvidenceCaptureAnswer["states"]>[number];

/** The driver `runBrowserEvidence` uses, and, when the recipe has a sign-in, the one step that signs in before any page is taken. Its capture also takes measure checks. */
export type ChromiumEvidenceDriver = Omit<BrowserEvidenceDriver, "capture"> & Readonly<{
  capture(side: BrowserEvidenceSide, route: string, options: ChromiumCaptureOptions): Promise<ChromiumCaptureAnswer>;
  signIn(options: { timeoutMs: number }): Promise<"ok" | "sign_in_failed" | "time_limit">;
}>;

class StepTimeout extends Error { override name = "TimeoutError"; }
/** The work, or a `StepTimeout` once `ms` have passed. */
async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StepTimeout()), Math.max(1, ms)); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
/** Watches the page's requests from the first one; `settled(capMs)` resolves when none is in flight and none has started or ended for `NETWORK_QUIET_MS`, or at the cap. Reads nothing from the page, so a page that never yields cannot hold it. */
function watchNetwork(page: Page): { settled(capMs: number): Promise<void> } {
  const inFlight = new Set<unknown>();
  let last = Date.now();
  page.on("request", (item) => { inFlight.add(item); last = Date.now(); });
  const ended = (item: unknown) => { inFlight.delete(item); last = Date.now(); };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  return {
    async settled(capMs) {
      const stopAt = Date.now() + Math.max(0, capMs);
      while (Date.now() < stopAt && (inFlight.size > 0 || Date.now() - last < NETWORK_QUIET_MS)) await pause(25);
    },
  };
}
const timedOut = (error: unknown) => error instanceof Error && error.name === "TimeoutError";
const originOf = (url: string): string | undefined => { try { return new URL(url).origin; } catch { return undefined; } };

/** The driver `runBrowserEvidence` uses in the sandbox and on a laptop. */
export function createChromiumEvidenceDriver(input: ChromiumEvidenceDriverInput): ChromiumEvidenceDriver {
  const origin = new URL(input.origin).origin;
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}$/u.test(origin)) throw new Error("browser evidence opens only the app on the loopback address");
  // The signed-in session of this run: set once by `signIn`, in memory only, and never read by anything but the contexts of this driver. `undefined`: no sign-in was asked for or none worked.
  let session: Awaited<ReturnType<BrowserContext["storageState"]>> | undefined;
  const secretMasks = input.signIn === undefined ? [] : browserEvidenceSecretMasks(input.signIn.values);
  const policy = input.measurePolicy ?? DEFAULT_PAGE_MEASURE_POLICY;
  /** The base side's first read of each measure check: the change's canary plants it first. */
  const baseReads = new Map<string, PageMeasuredValue>(input.measureBase ?? []);
  /** Only the app's own origin is loaded: anything else (a font, an analytics call, a redirect away, a third-party frame) is aborted. */
  const onlyOwnOrigin = (context: BrowserContext, ms: () => number) => bounded(context.route("**/*", (routed) => (originOf(routed.request().url()) === origin ? routed.continue() : routed.abort("blockedbyclient"))), ms());
  return Object.freeze({
    startApp: (side: BrowserEvidenceSide, options: { timeoutMs: number }) => input.app.start(side, options.timeoutMs),
    stopApp: (side: BrowserEvidenceSide) => input.app.stop(side),
    async signIn(options: { timeoutMs: number }): Promise<"ok" | "sign_in_failed" | "time_limit"> {
      const sign = input.signIn;
      // No sign-in asked for, or values that would not mask (a value that is not a valid sign-in value never reaches a form): nothing is typed anywhere.
      if (sign === undefined || secretMasks.length === 0) return "sign_in_failed";
      const deadline = Date.now() + Math.max(1, options.timeoutMs);
      const left = () => Math.max(1, deadline - Date.now());
      let context: BrowserContext | undefined;
      try {
        context = await bounded(input.browser.newContext({ viewport: VIEWPORT, serviceWorkers: "block", acceptDownloads: false }), left());
        await onlyOwnOrigin(context, left);
        const page: Page = await bounded(context.newPage(), left());
        const response = await bounded(page.goto(new URL(sign.form.path, origin).href, { waitUntil: "load", timeout: left() }), left());
        if (response === null || response.status() >= 400 || originOf(page.url()) !== origin) return "sign_in_failed";
        // Each field must be there and shown: a form that is not what the recipe says is a sign-in that did not work, never a guess at another field.
        const user = page.locator(sign.form.usernameSelector).first();
        const password = page.locator(sign.form.passwordSelector).first();
        const step = () => Math.min(left(), SIGN_IN_STEP_MS);
        const wait = () => Math.min(left(), SIGN_IN_WAIT_MS);
        await bounded(user.fill(sign.values.username, { timeout: step() }), left());
        await bounded(password.fill(sign.values.password, { timeout: step() }), left());
        await bounded(page.locator(sign.form.submitSelector).first().click({ timeout: step() }), left());
        if (sign.form.successPath !== undefined) {
          const wanted = sign.form.successPath;
          await bounded(page.waitForURL((url) => url.origin === origin && url.pathname === wanted, { timeout: wait() }), left());
        } else await bounded(page.locator(sign.form.successSelector!).first().waitFor({ state: "visible", timeout: wait() }), left());
        // Still on the app, and not back on the login page: that is the one thing a bad password leaves behind.
        if (originOf(page.url()) !== origin || new URL(page.url()).pathname === sign.form.path) return "sign_in_failed";
        session = await bounded(context.storageState(), left());
        return "ok";
      } catch (error) {
        // Never the error's own words: a failure message from a page or a driver can quote what was typed. Only the run's own time running out is "time limit"; a step or a wait that ended first is a sign-in that did not work.
        return timedOut(error) && Date.now() >= deadline - 250 ? "time_limit" : "sign_in_failed";
      } finally {
        if (context !== undefined) await bounded(context.close(), CLOSE_MS).catch(() => undefined);
      }
    },
    async capture(side: BrowserEvidenceSide, route: string, options: ChromiumCaptureOptions): Promise<ChromiumCaptureAnswer> {
      const measures = (options.measures ?? []).filter((assertion) => assertion.route === route);
      if (measures.length === 0) return capturePicture(route, options);
      // The picture's visit first, with its share; then the measure visits with the time that is left.
      const started = Date.now();
      const answer = await capturePicture(route, { ...options, timeoutMs: Math.max(1, Math.floor(options.timeoutMs * (1 - MEASURE_SHARE))) });
      const measured = await measurePage(side, route, measures, started + options.timeoutMs);
      if (side === "before") for (const [id, read] of firstReadsOf(measured)) baseReads.set(id, read);
      // PCV: then, with what the measure visits left, one picture per visit after its steps (its own context: never after a canary or a focus trap).
      const states = options.statePictures === true ? await captureStates(route, measures, options.maskSelectors, started + options.timeoutMs - STATE_MARGIN_MS) : [];
      return { ...answer, ...measured, ...(states.length === 0 ? {} : { states }) };
    },
  });

  /** The picture of one page (and rung 2's verdicts, read in the same visit), recorded when the run asks. */
  async function capturePicture(route: string, options: { maskSelectors: readonly string[]; timeoutMs: number; video?: true; assertions?: readonly PageAssertion[] }): Promise<BrowserEvidenceCaptureAnswer> {
    // Nothing is recorded unless the run asks (and a run with a sign-in never asks: the recipe refuses the two together).
    if (options.video !== true || input.signIn !== undefined) return captureOnce(route, options, undefined);
    let dir: string | undefined;
    try { dir = await mkdtemp(join(tmpdir(), "rovara-be-video-")); } catch { dir = undefined; }
    let recorded: Video | undefined;
    const started = Date.now();
    const flags = { raw: false, scanned: false };
    try {
      let answer = await captureOnce(route, options, dir === undefined ? undefined : { dir, onPage: (page) => { recorded = page.video() ?? undefined; } }, flags);
      // Recording must never cost the pictures: a context that cannot record (no encoder in this image, a refused write) fails the capture, so the page is taken once more without recording, with the time that is left,
      // and its video is "not recorded". A page that failed for any other reason fails the same way the second time and says so.
      let noRecorder = false;
      if (dir !== undefined && !answer.ok && answer.reason === "capture_failed") {
        const left = options.timeoutMs - (Date.now() - started);
        if (left >= 2_000) { answer = await captureOnce(route, { ...options, timeoutMs: left }, undefined, flags); noRecorder = true; }
      }
      // A page whose text a mask had to rewrite (or that could not be read) was not showing fixture data only. Its recording is never kept, and the answer says so for EVERY page, healthy or not: the run drops every video on it.
      // A page that could not be photographed or ran out of time on the recorded side was not read to the end: it is treated as showing something, like a page whose text was rewritten.
      if (dir !== undefined && !answer.ok && (answer.reason === "capture_failed" || answer.reason === "time_limit")) flags.raw = true;
      if (flags.raw) return { ...answer, videoNotKept: "withheld" as const };
      // Only a page that failed to load or showed errors keeps its recording; every other one is deleted without being read.
      const eligible = answer.ok ? browserEvidenceVideoEligible({ status: "shown", consoleErrors: { after: answer.consoleErrors } }) : browserEvidenceVideoEligible({ status: "not_run", reason: answer.reason });
      if (!eligible) return answer;
      // A page that did not load by any way but an HTTP error page of the app (the navigation threw, no response, another origin) was never read: its recording might hold whatever it painted, so none is kept.
      if (!answer.ok && !flags.scanned) return { ...answer, videoNotKept: "not_recorded" as const };
      return { ...answer, ...(dir === undefined || noRecorder ? { videoNotKept: "not_recorded" as const } : await collectVideo(recorded, dir)) };
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** What every measure check of a visit reads when the page gave no answer to read: a page that is not there (404, 410) is `absent`; any other error, no answer, or another origin is "couldn't check". */
  function unansweredSide(status: number | undefined, ownOrigin: boolean): ((assertion: PageMeasureAssertion) => MeasureSideAnswer["side"]) | undefined {
    if (status === 404 || status === 410) return (assertion) => absentPageSide(assertion.expectation, policy);
    if (status === undefined || status >= 400 || !ownOrigin) return () => ({ result: "could_not_check", reason: "page_not_painted" });
    return undefined;
  }

  /** What the page could not show is never a failure: a crashed or blank page has not answered, and a sign-in wall in the page's place (signed out only) needs sign-in. */
  async function withholdUnshown(page: Page, url: URL, crashed: boolean, stepMs: number, results: Map<string, { side: MeasureSideAnswer["side"]; canary?: CanaryResult }>, assertions: readonly PageMeasureAssertion[]): Promise<void> {
    const signedOut = signedOutPathOf(input.signIn, url);
    if (crashed || await pageIsBlank(page, stepMs)) withholdMeasures(results, assertions, "page_not_painted");
    else if (signedOut !== undefined && await showsSignInWall(page, signedOut, stepMs)) withholdMeasures(results, assertions, "needs_sign_in");
  }

  /** The page's measure checks on one side, visit by visit, each with an equal share of the time left. A check no visit got to is "couldn't check" (`out_of_time`), never a failure. */
  async function measurePage(side: BrowserEvidenceSide, route: string, measures: readonly PageMeasureAssertion[], deadline: number): Promise<MeasureAnswer> {
    const visits = measureVisitsOf(measures, route, policy);
    const results = new Map<string, { side: MeasureSideAnswer["side"]; canary?: CanaryResult }>();
    const restoreFailed: string[] = [];
    for (const [index, visit] of visits.entries()) {
      const share = Math.floor((deadline - Date.now()) / (visits.length - index));
      if (visit.viewport === undefined) { for (const assertion of visit.assertions) results.set(assertion.id, { side: { result: "could_not_check", reason: "not_run" } }); continue; }
      if (share > 0) await measureVisitOf(side, route, visit, share, results, restoreFailed);
    }
    const fallback = pageViewportSizeOf(undefined, policy)!;
    const rows: MeasureSideAnswer[] = visits.flatMap((visit) => visit.assertions.map((assertion) => {
      const entry = results.get(assertion.id);
      const sideOf = entry === undefined || isPendingMeasure(entry.side) ? { result: "could_not_check" as const, reason: "out_of_time" as const } : entry.side;
      return { id: assertion.id, viewport: visit.viewport ?? fallback, side: sideOf, ...(entry?.canary === undefined ? {} : { canary: entry.canary }) };
    }));
    return { measures: rows, ...(restoreFailed.length === 0 ? {} : { canaryRestoreFailed: restoreFailed }) };
  }

  /**
   * One measure visit: a fresh context at the visit's screen size with the measuring environment, the same origin rule and session as the picture, NO recording; the page loaded, then `measureVisit` (page-measure.ts). A page
   * that is not there (404, 410) is `absent`; any other answer, a crash, a blank page or a sign-in wall in the place of the page is "couldn't check", never a failure.
   */
  async function measureVisitOf(side: BrowserEvidenceSide, route: string, visit: MeasureVisitPlan, timeoutMs: number, results: Map<string, { side: MeasureSideAnswer["side"]; canary?: CanaryResult }>, restoreFailed: string[]): Promise<void> {
    const setAll = (sideOf: (assertion: PageMeasureAssertion) => MeasureSideAnswer["side"]) => { for (const assertion of visit.assertions) results.set(assertion.id, { side: sideOf(assertion) }); };
    if (!isBrowserEvidenceRoute(route) || new URL(route, origin).origin !== origin || visit.viewport === undefined) { setAll(() => ({ result: "could_not_check", reason: "page_not_painted" })); return; }
    if (input.signIn !== undefined && session === undefined) { setAll(() => ({ result: "could_not_check", reason: "needs_sign_in" })); return; }
    const url = new URL(route, origin);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const left = () => Math.max(1, deadline - Date.now());
    let context: BrowserContext | undefined;
    try {
      context = await bounded(input.browser.newContext({ viewport: { ...visit.viewport }, ...MEASURE_CONTEXT_OPTIONS, serviceWorkers: "block", acceptDownloads: false, ...(session === undefined ? {} : { storageState: session }) }), left());
      await onlyOwnOrigin(context, left);
      const page: Page = await bounded(context.newPage(), left());
      let crashed = false;
      page.on("crash", () => { crashed = true; });
      const load = async () => bounded(page.goto(url.href, { waitUntil: "load", timeout: left() }), left());
      const unanswered = unansweredSide((await load())?.status(), originOf(page.url()) === origin);
      if (unanswered !== undefined) { setAll(unanswered); return; }
      const world = openMeasureWorld(page, await axeCoreSource());
      // The visit writes into its own book; what it had when its time ran out is copied once, so nothing it does after the cut-off reaches the answer.
      const visitResults = new Map<string, { side: MeasureSideAnswer["side"]; canary?: CanaryResult }>();
      const visitRestoreFailed: string[] = [];
      try {
        await bounded(measureVisit({ page, world, assertions: visit.assertions, viewport: visit.viewport, policy, canary: side === "after", base: baseReads, deadline, results: visitResults, restoreFailed: visitRestoreFailed, reload: async () => { const reloaded = await load(); return unansweredSide(reloaded?.status(), originOf(page.url()) === origin) === undefined; } }), left());
      } catch { /* a visit cut off by its time keeps what it had */ }
      for (const [id, entry] of visitResults) results.set(id, entry);
      restoreFailed.push(...visitRestoreFailed);
      await withholdUnshown(page, url, crashed, Math.min(2_000, left()), results, visit.assertions);
    } catch { /* what no read reached stays out_of_time */ } finally {
      if (context !== undefined) await bounded(context.close(), CLOSE_MS).catch(() => undefined);
    }
  }

  /**
   * The scrub of every frame the page has, in one mode: `false` rewrites what a mask hides, `true` verifies nothing is left. The app's own frames (and about:/srcdoc ones) are read; a frame of another origin was aborted, so it shows
   * only the browser's error page. A scrub that rewrote something says so (`flags.raw`): what the page showed before the scrub held text a mask hides, and a recording of it would show that text.
   */
  function frameScrubber(page: Page, maskSelectors: readonly string[], flags: { raw: boolean }, left: () => number): (verify: boolean) => Promise<PageVerdict> {
    const arg = (verify: boolean): PageArg => ({ masks: [...BROWSER_EVIDENCE_TEXT_MASKS.map((item) => ({ ...item })), ...secretMasks], mask: BROWSER_EVIDENCE_TEXT_MASK, maxText: BROWSER_EVIDENCE_TEXT_SCAN_MAX,
      maxNodes: PAGE_NODES_MAX, maxChars: PAGE_CHARS_MAX, verify, maskedSelector: maskSelectors.join(", "), markers: markersOf(maskSelectors) });
    return async (verify) => {
      for (const frame of page.frames()) {
        // Every frame is read, whatever its address (an aborted frame shows the browser's error page, which reads fine); a frame that cannot be read means no picture.
        let verdict: PageVerdict;
        try { verdict = await bounded(frame.evaluate(maskPage, arg(verify)), left()); } catch (error) {
          if (timedOut(error)) { flags.raw = true; throw error; }
          // A frame that cannot be read cannot be shown to hold no secret: no recording of the run is kept.
          flags.raw = true;
          return "too_large";
        }
        if (verdict === "changed") { flags.raw = true; continue; }
        if (verdict === "changed_too_large") { flags.raw = true; return "too_large"; }
        if (verdict !== "clean") return verdict;
      }
      return "clean";
    };
  }

  /**
   * The one JPEG of a page as it is now, masked: scrub, then freeze and cut the network (the page's own scripts stop, so no re-render can bring the raw text back, and no late answer brings new data), scrub what changed since, verify,
   * paint over the masked elements and take the picture, and verify AGAIN after it (a continuation that ran between the verify pass and the paint left its raw text in the page). The route picture and the state pictures (PCV) both
   * take it this way. `beforeFreeze` runs once the first scrub is clean, before the freeze.
   */
  async function frozenShot(input: { context: BrowserContext; page: Page; everyFrame: (verify: boolean) => Promise<PageVerdict>; maskSelectors: readonly string[]; left: () => number; beforeFreeze?: () => void }): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "capture_failed" | "masked_content" }> {
    const { context, page, everyFrame, left } = input;
    if ((await everyFrame(false)) !== "clean") return { ok: false, reason: "capture_failed" };
    input.beforeFreeze?.();
    const cdp = await bounded(context.newCDPSession(page), left());
    await bounded(cdp.send("Emulation.setScriptExecutionDisabled", { value: true }), left());
    // Offline only once frozen: the app's own "offline" handlers cannot run and paint a banner into the picture.
    await bounded(context.setOffline(true), left());
    if ((await everyFrame(false)) !== "clean") return { ok: false, reason: "capture_failed" };
    const verdict = await everyFrame(true);
    if (verdict === "dirty") return { ok: false, reason: "masked_content" };
    if (verdict !== "clean") return { ok: false, reason: "capture_failed" };
    const bytes = await bounded(page.screenshot({
      type: "jpeg", quality: SCREENSHOT_QUALITY, timeout: Math.min(SCREENSHOT_TIMEOUT_MS, left()), animations: "disabled", caret: "hide",
      mask: input.maskSelectors.map((selector) => page.locator(selector)), maskColor: "#5c5c5c",
    }), left());
    const after = await everyFrame(true);
    if (after === "dirty") return { ok: false, reason: "masked_content" };
    if (after !== "clean") return { ok: false, reason: "capture_failed" };
    return { ok: true, bytes: Uint8Array.from(bytes) };
  }

  /**
   * PCV: one picture per measure visit of the page (one screen size, one list of steps), AFTER the visit's steps (a visit whose steps could not all be taken gets none), each in a context of its own: what the picture check must judge is the state the check measured (a dialog a click
   * opened, a form a fill completed), not the page as first loaded. Each visit gets an equal share of the time left before `deadline`; one whose share is too short, or whose page cannot be shown or masked, gets none (never a
   * half-taken or unmasked picture). At most `BROWSER_EVIDENCE_STATE_PICTURES_MAX`.
   */
  async function captureStates(route: string, measures: readonly PageMeasureAssertion[], maskSelectors: readonly string[], deadline: number): Promise<StateShot[]> {
    const visits = measureVisitsOf(measures, route, policy).filter((visit) => visit.viewport !== undefined).slice(0, BROWSER_EVIDENCE_STATE_PICTURES_MAX);
    const shots: StateShot[] = [];
    for (const [index, visit] of visits.entries()) {
      const share = Math.floor((deadline - Date.now()) / (visits.length - index));
      if (share < STATE_SHOT_MIN_MS) continue;
      const bytes = await stateShotOf(route, visit, maskSelectors, share).catch(() => undefined);
      if (bytes !== undefined) shots.push({ checks: [...new Set(visit.assertions.map((assertion) => pageMeasureCheckIdOf(assertion.id)))], viewport: { ...visit.viewport! }, bytes });
    }
    return shots;
  }

  /** PCV: one visit's state picture: a fresh context at its screen size with the measuring environment, the same origin rule and session, the page loaded, its steps taken (all of them, or no picture), then the masked picture. */
  async function stateShotOf(route: string, visit: MeasureVisitPlan, maskSelectors: readonly string[], timeoutMs: number): Promise<Uint8Array | undefined> {
    const url = new URL(route, origin);
    if (!isBrowserEvidenceRoute(route) || url.origin !== origin || visit.viewport === undefined || (input.signIn !== undefined && session === undefined)) return undefined;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const left = () => Math.max(1, deadline - Date.now());
    let context: BrowserContext | undefined;
    try {
      context = await bounded(input.browser.newContext({ viewport: { ...visit.viewport }, ...MEASURE_CONTEXT_OPTIONS, serviceWorkers: "block", acceptDownloads: false, ...(session === undefined ? {} : { storageState: session }) }), left());
      await onlyOwnOrigin(context, left);
      const page: Page = await bounded(context.newPage(), left());
      const response = await bounded(page.goto(url.href, { waitUntil: "load", timeout: left() }), left());
      if (response === null || response.status() >= 400 || originOf(page.url()) !== origin) return undefined;
      const world = openMeasureWorld(page, await axeCoreSource());
      await bounded(world.call("settle", Math.max(250, Math.min(2_000, Math.floor(left() / 3)))), left());
      // The steps as the measure visit takes them. FX3 item 4: a side whose steps could not all be taken (the base code has no such button) is not pictured: the picture would be the page as it is, never "after the check's steps", and the
      // picture check must not be told it is. With no picture on the old side the new picture is kept alone (FX4 item 1: the picture check reads it alone and can only lower a row); with none on the new side there is no picture of this state.
      const stepsTaken = await bounded(runSteps(page, world, visit.assertions[0]?.steps ?? [], deadline), left());
      if (stepsTaken !== "done") return undefined;
      await bounded(world.call("settle", 250), left());
      const shot = await frozenShot({ context, page, everyFrame: frameScrubber(page, maskSelectors, { raw: false }, left), maskSelectors, left });
      return shot.ok ? shot.bytes : undefined;
    } catch {
      return undefined;
    } finally {
      if (context !== undefined) await bounded(context.close(), CLOSE_MS).catch(() => undefined);
    }
  }

  /**
   * One visit to a page: the picture (`visitPage`), and, when the run carries assertions for this page, their verdicts. The verdicts are the page's own and do not depend on the picture: a page whose picture was withheld still
   * says whether the element was there. An assertion nobody evaluated (the page did not load, the time ran out) is `not_run`.
   */
  async function captureOnce(route: string, options: { maskSelectors: readonly string[]; timeoutMs: number; assertions?: readonly PageAssertion[] }, recording: { dir: string; onPage(page: Page): void } | undefined, flags: { raw: boolean; scanned: boolean } = { raw: false, scanned: false }): Promise<BrowserEvidenceCaptureAnswer> {
    const check = assertionCheckFor(options.assertions, route);
    return withVerdicts(await visitPage(route, options, recording, flags, check), check);
  }

  async function visitPage(route: string, options: { maskSelectors: readonly string[]; timeoutMs: number }, recording: { dir: string; onPage(page: Page): void } | undefined, flags: { raw: boolean; scanned: boolean }, check: AssertionCheck | undefined): Promise<BrowserEvidenceCaptureAnswer> {
    if (!isBrowserEvidenceRoute(route)) return { ok: false, reason: "page_did_not_load" };
    const url = new URL(route, origin);
    if (url.origin !== origin) return { ok: false, reason: "page_did_not_load" };
    const deadline = Date.now() + Math.max(1, options.timeoutMs);
    const left = () => Math.max(1, deadline - Date.now());
    let context: BrowserContext | undefined;
    try {
      // A run with a sign-in that did not work (or was never made) takes no page: a signed-out page photographed as the signed-in one would be a false picture.
      if (input.signIn !== undefined && session === undefined) return { ok: false, reason: "capture_failed" };
      context = await bounded(input.browser.newContext({ viewport: VIEWPORT, serviceWorkers: "block", acceptDownloads: false, ...(session === undefined ? {} : { storageState: session }),
        ...(recording === undefined ? {} : { recordVideo: { dir: recording.dir, size: { ...BROWSER_EVIDENCE_VIDEO_SIZE } } }) }), left());
      await onlyOwnOrigin(context, left);
      const page: Page = await bounded(context.newPage(), left());
      recording?.onPage(page);
      // The page's own errors only: a console error about a request Rovara blocked (another origin) is not the change's.
      // M10: the same events, kept as a trace (the lines the page printed and the requests of its own origin that failed or were refused), up to the moment the page is frozen. Every other origin is blocked by Rovara, so its failures are not the change's.
      const recorder = createBrowserTraceRecorder();
      const network = watchNetwork(page);
      page.on("console", (message) => { if ((message.type() === "error" || message.type() === "warning") && originOf(message.location().url) === origin) recorder.consoleMessage(message.type(), scrubVisibleText(message.text())); });
      page.on("pageerror", (error) => { recorder.consoleMessage("error", scrubVisibleText(error.message)); });
      // Rung 2: a page whose renderer crashed shows nothing, and a check on it is "could not check", never a failure.
      let crashed = false;
      page.on("crash", () => { crashed = true; });
      page.on("response", (response) => { if (originOf(response.url()) === origin) recorder.request(response.request().method(), response.url(), response.status()); });
      page.on("requestfailed", (request) => { if (originOf(request.url()) === origin && !/ERR_ABORTED|BLOCKED_BY_CLIENT/u.test(request.failure()?.errorText ?? "")) recorder.request(request.method(), request.url(), 0); });
      const everyFrame = frameScrubber(page, options.maskSelectors, flags, left);
      try {
        const response = await bounded(page.goto(url.href, { waitUntil: "load", timeout: left() }), left());
        if (response !== null && response.status() >= 400 && originOf(page.url()) === origin && recording !== undefined) {
          // An error page of the app itself (a 404, a 500 with a trace) was loaded and is in the recording, and no scrub or verify ran on it: it is read once, and a page that holds text a mask hides, or that cannot be read, takes the recording with it.
          try { if ((await everyFrame(false)) !== "clean") flags.raw = true; } catch { flags.raw = true; }
          flags.scanned = true;
        }
        // Rung 2: the plan's assertions, on the page as the app painted it (before any mask or freeze), read-only. Only verdicts are kept. A page that is not the app's own answers nothing.
        await checkAfterLoad(check, page, response?.status(), originOf(page.url()) === origin, left(), () => crashed, signedOutPathOf(input.signIn, url));
        if (response === null || response.status() >= 400 || originOf(page.url()) !== origin) return { ok: false, reason: "page_did_not_load" };
        // Sent back to the login page: the session did not hold, and the login form is not the picture of this page.
        if (input.signIn !== undefined && url.pathname !== input.signIn.form.path && new URL(page.url()).pathname === input.signIn.form.path) return { ok: false, reason: "capture_failed" };
      } catch (error) {
        return { ok: false, reason: timedOut(error) ? "time_limit" : "page_did_not_load" };
      }
      try {
        // Let what the page asked for on load come back, so the errors it prints on the answers are in the trace (and the page is the one a person sees), before it is read and frozen.
        await bounded(network.settled(Math.min(NETWORK_SETTLE_MAX_MS, left())), left());
        // What the page did up to the freeze is the visit; the freeze and the cut-off network that follow are Rovara's, so they are not recorded.
        const shot = await frozenShot({ context, page, everyFrame, maskSelectors: options.maskSelectors, left, beforeFreeze: () => recorder.stop() });
        if (!shot.ok) return shot;
        const trace = recorder.trace();
        return { ok: true, bytes: shot.bytes, consoleErrors: trace.consoleErrors, trace };
      } catch (error) {
        return { ok: false, reason: timedOut(error) ? "time_limit" : "capture_failed" };
      }
    } catch (error) {
      return { ok: false, reason: timedOut(error) ? "time_limit" : "capture_failed" };
    } finally {
      // Closing the context also ends a renderer that is still busy (a page whose script never yields).
      if (context !== undefined) await bounded(context.close(), CLOSE_MS).catch(() => undefined);
    }
  }
}

/**
 * The recording of a page whose load failed or showed errors, once its context is closed: saved to the scratch folder, held to the per-video cap before it is read, and to being a WebM. A recording that cannot be had is
 * "not recorded" (never an error's own text), and one over the cap is "over the size cap": the pictures are never affected either way.
 */
async function collectVideo(video: Video | undefined, dir: string): Promise<{ video: Uint8Array } | { videoNotKept: "over_size_cap" | "not_recorded" }> {
  if (video === undefined) return { videoNotKept: "not_recorded" };
  try {
    const file = join(dir, "page.webm");
    await bounded(video.saveAs(file), CLOSE_MS);
    const size = (await stat(file)).size;
    if (size > BROWSER_EVIDENCE_VIDEO_MAX_BYTES) return { videoNotKept: "over_size_cap" };
    const bytes = Uint8Array.from(await readFile(file));
    return bytes.byteLength > 0 && isWebm(bytes) ? { video: bytes } : { videoNotKept: "not_recorded" };
  } catch { return { videoNotKept: "not_recorded" }; }
}


/** The executor's Chromium (its own sandbox on, Playwright pipe transport), used by the driver. `close` ends the browser and removes its scratch. */
export async function openEvidenceChromium(input: { signal: AbortSignal }): Promise<{ browser: Browser; close(): Promise<void> }> {
  const downloads = await mkdtemp(join(tmpdir(), "rovara-evidence-"));
  let browser: Browser | undefined;
  let abortListener: (() => void) | undefined;
  try {
    if (input.signal.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("chromium launch was cancelled");
    const launching = chromium.launch({
      executablePath: chromium.executablePath(), headless: false, chromiumSandbox: true, timeout: 30_000,
      args: ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions",
        "--metrics-recording-only", "--mute-audio", "--password-store=basic", "--use-mock-keychain"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: downloads, TMPDIR: tmpdir(), LANG: "C.UTF-8", ...(process.env["PLAYWRIGHT_BROWSERS_PATH"] === undefined ? {} : { PLAYWRIGHT_BROWSERS_PATH: process.env["PLAYWRIGHT_BROWSERS_PATH"] }) },
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      abortListener = () => reject(input.signal.reason instanceof Error ? input.signal.reason : new Error("chromium launch was cancelled"));
      input.signal.addEventListener("abort", abortListener, { once: true });
    });
    try { browser = await Promise.race([launching, aborted]); }
    catch (error) {
      if (input.signal.aborted) void launching.then((lateBrowser) => lateBrowser.close(), () => undefined);
      throw error;
    } finally {
      if (abortListener !== undefined) input.signal.removeEventListener("abort", abortListener);
    }
    const opened = browser;
    return {
      browser: opened,
      async close() {
        await opened.close().catch(() => undefined);
        await rm(downloads, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    await rm(downloads, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
