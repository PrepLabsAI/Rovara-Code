// PCV: the runner's book of state pictures (one per measure visit of a page, taken after the visit's steps at its screen size: `BrowserEvidenceStatePair`). Each side's are held to what a picture of the run is held to (a JPEG within
// the screenshot cap that the run's credential scan does not match); a visit is paired when BOTH sides took its picture (the same page, checks and screen size), and the pairs are kept within the state budget. A picture that is
// not kept leaves its visit with no picture: the picture check then has none for it, never one of another state. FX4 item 1: a visit only the CHANGE's side could take (the old code has no such button, so its steps did not all run) is
// kept with the new picture alone (no `before`) only when the run is told the broker accepts that (`newOnly`; an older broker refuses the whole upload for one, so otherwise it is dropped here, before any upload): the picture check reads it alone, and it can only lower a row. A visit only the old side took is never kept. Nothing here judges anything.
import { createHash } from "node:crypto";
import { BROWSER_EVIDENCE_STATE_PICTURES_MAX, BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES, PageViewportSizeSchema, browserEvidenceStateKeyOf, type BrowserEvidenceShot, type BrowserEvidenceStatePair } from "@agentx/contracts";
import { CAPTURE_SCREENSHOT_MAX_BYTES } from "./capture.js";

type Side = "before" | "after";
type Held = { route: string; checks: string[]; viewport: { width: number; height: number }; shot: BrowserEvidenceShot };
const CHECK_ID = /^pm[1-9][0-9]?$/u;
const isJpeg = (bytes: Uint8Array) => bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/** One state picture of a driver's answer, held to what it says it is, or undefined. Never throws; never keeps the driver's own words. */
function heldStateOf(route: string, row: unknown, redactor: { contains(bytes: Uint8Array): boolean } | undefined): Held | undefined {
  const { checks, viewport, bytes } = (typeof row === "object" && row !== null ? row : {}) as Record<string, unknown>;
  const size = PageViewportSizeSchema.safeParse(viewport);
  if (!Array.isArray(checks) || checks.length === 0 || checks.length > 10 || !checks.every((id) => typeof id === "string" && CHECK_ID.test(id)) || new Set(checks).size !== checks.length || !size.success) return undefined;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > CAPTURE_SCREENSHOT_MAX_BYTES || !isJpeg(bytes)) return undefined;
  try { if (redactor?.contains(bytes) === true) return undefined; } catch { return undefined; }
  const copy = Uint8Array.from(bytes);
  return { route, checks: [...(checks as string[])].sort(), viewport: size.data, shot: { bytes: copy, sha256: createHash("sha256").update(copy).digest("hex") } };
}

/** The book of a run's state pictures: kept per side as the pages answer, paired at the end. */
export function createStateBook(input: { asked: boolean | undefined; /** Keep a visit only the change's side took (the new picture alone). Off unless the broker said it accepts them: an older broker refuses the whole upload for one. */ newOnly?: boolean | undefined; asks: (route: string) => boolean; redactor?: { contains(bytes: Uint8Array): boolean } | undefined }) {
  const { redactor } = input;
  const kept: Record<Side, Map<string, Held>> = { before: new Map(), after: new Map() };
  /** Only a page with measure checks, of a run told to take them, is asked for state pictures, and only such a page's are kept. */
  const wanted = (route: string): boolean => input.asked === true && input.asks(route);
  return {
    optionsFor: (route: string): { statePictures?: true } => (wanted(route) ? { statePictures: true } : {}),
    keep(side: Side, route: string, answer: unknown): void {
      if (!wanted(route)) return;
      const given: unknown = typeof answer === "object" && answer !== null ? (answer as { states?: unknown }).states : undefined;
      if (!Array.isArray(given)) return;
      for (const row of given as unknown[]) {
        const held = heldStateOf(route, row, redactor);
        const key = held === undefined ? undefined : browserEvidenceStateKeyOf(held);
        if (held !== undefined && key !== undefined && !kept[side].has(key) && kept[side].size < BROWSER_EVIDENCE_STATE_PICTURES_MAX) kept[side].set(key, held);
      }
    },
    /** The pairs (a visit the old side could not take: the new picture alone), in the order the change's side took them, within the count and the byte budget; none: nothing. */
    pairs(budget: number = BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES): { states?: Array<BrowserEvidenceStatePair<BrowserEvidenceShot>> } {
      const states: Array<BrowserEvidenceStatePair<BrowserEvidenceShot>> = [];
      let used = 0;
      for (const [key, after] of kept.after) {
        const before = kept.before.get(key);
        if (before === undefined && input.newOnly !== true) continue;
        if (states.length >= BROWSER_EVIDENCE_STATE_PICTURES_MAX) continue;
        const size = (before?.shot.bytes.byteLength ?? 0) + after.shot.bytes.byteLength;
        if (used + size > Math.min(budget, BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES)) continue;
        used += size;
        states.push({ route: after.route, checks: after.checks, viewport: after.viewport, ...(before === undefined ? {} : { before: before.shot }), after: after.shot });
      }
      return states.length === 0 ? {} : { states };
    },
  };
}
