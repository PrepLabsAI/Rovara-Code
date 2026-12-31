// Plan 6 Task 8: reading the plan critic's answer. The critic is a second model; what it writes is untrusted. It ends its answer with a fenced `rovara-plan-critique` block, and
// this is the one place that reads it, for the worker (which asks once more when the block is unreadable) and the broker (which decides). Nothing in the block is believed: every
// point is redacted, put on one line and cut, the points are counted, and the result can only be advice. It has no way to say "approve".
import { PLAN_CRITIC_POINTS_MAX } from "./rovara-code.js";
import { redactText } from "./redaction.js";
import { PLAN_CHECK_DOUBT_TYPES, type PlanCheckDoubtType } from "./task-workflow.js";
import { lastFencedBlock } from "./workflow-proposed-checks.js";

export const PLAN_CRITIQUE_INFO_STRING = "rovara-plan-critique";
/** The most characters of one point. */
export const PLAN_CRITIQUE_POINT_MAX_CHARS = 500;
/** The header of the block that gives a planner the critic's points: they are advice, and the planner decides what to change. */
export const PLAN_CRITIC_BLOCK_HEADER = "A second model's review of this plan (advice; you decide what to change):";

export interface ReadPlanCritiquePoint {
  id: string;
  severity: "blocking" | "note";
  text: string;
  claimId?: string;
  /** The proposed check the point is about, by its id in the plan. */
  checkId?: string;
  /** P3 (owner D1): what a point about a check doubts (`cannot_prove`, `convention`, `broken`). Absent: untyped, read as `cannot_prove` for every claim of the check. */
  doubt?: PlanCheckDoubtType;
  /** With `doubt: "cannot_prove"`: the claims the check cannot show (plain claim ids only; others are left out). */
  claimIds?: string[];
}
export type ReadPlanCritique = { ok: true; verdict: "ok" | "revise"; points: ReadPlanCritiquePoint[] } | { ok: false; error: string };

// eslint-disable-next-line no-control-regex -- control characters are what this removes
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;
const BIDI_CONTROLS = /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const PLAIN_ID = /^[A-Za-z0-9._-]{1,32}$/u;
const PLAIN_CLAIM_ID = /^[1-9][0-9]{0,2}(\.[1-9][0-9]{0,2}){0,2}$/u;
/** What a doubt may be about: a claim, or an item of the plan's "Not changing" list (`nc1`: they count from 1). */
export const PLAIN_DOUBTED_ID = /^(?:nc[1-9][0-9]{0,2}|[1-9][0-9]{0,2}(?:\.[1-9][0-9]{0,2}){0,2})$/u;
/** Kept in place of an id that is not written plainly: it names no requirement of any plan, so the point is read as one about the whole check, never as one about the ids that could be read alone. */
export const UNREADABLE_DOUBTED_ID = "unreadable";
/** A proposed check's id in a plan: `proposed-1`, `feedback-1-2`. */
export const PLAIN_CHECK_ID = /^[a-z][a-z0-9_-]{0,63}$/u;

/** A point's reference to a claim or a check, kept only when it is written the plain way. */
const plainRef = (key: "claimId" | "checkId", value: unknown, plain: RegExp): { claimId?: string; checkId?: string } => (typeof value === "string" && plain.test(value) ? { [key]: value } : {});

/**
 * A point's doubt type, kept only when it is one of the three, with the requirements it names (unique, at most 32); an unknown type is left out (the point reads untyped: the safe default). An id that is not written plainly, or is past the 32,
 * is kept as `UNREADABLE_DOUBTED_ID`; a `claimId` that is no plain claim id (an item of "Not changing" put there) is one of the named ones too.
 */
function doubtOf(doubt: unknown, claimIds: unknown, claimId: unknown): { doubt?: PlanCheckDoubtType; claimIds?: string[] } {
  if (typeof doubt !== "string" || !(PLAN_CHECK_DOUBT_TYPES as readonly string[]).includes(doubt)) return {};
  const said: unknown[] = Array.isArray(claimIds) ? claimIds : claimIds === undefined || claimIds === null ? [] : [claimIds];
  const beside = typeof claimId === "string" && claimId.trim() !== "" && !PLAIN_CLAIM_ID.test(claimId) ? [claimId] : [];
  const read = [...new Set([...said, ...beside].map((value) => (typeof value === "string" && PLAIN_DOUBTED_ID.test(value) ? value : UNREADABLE_DOUBTED_ID)))];
  const ids = read.length <= 32 ? read : [...read.slice(0, 31), UNREADABLE_DOUBTED_ID];
  return { doubt: doubt as PlanCheckDoubtType, ...(ids.length === 0 ? {} : { claimIds: ids }) };
}

const flatten = (value: string): string => value.replace(BIDI_CONTROLS, "").replace(CONTROL_CHARACTERS, " ").replace(/\s+/gu, " ").trim();
const withoutDotSlash = (text: string): string => text.replace(/^\.\//u, "");

/** A proposed check as the plan has it: what `readPlanCritique` needs to tell the check's own label and program from a password pair. */
export interface CritiquedCheck { id: string; label: string; command: { executable: string; args: readonly string[] } }

/**
 * r19a (12-29): `Check Existing tests still pass: './.venv/bin/pytest' does not exist` was stored as `'[REDACTED]' does not exist`: a label that ends in "pass", its colon and a quoted value read as a password pair. The label is Rovara's own
 * frame, not a key, so its colon becomes a dash and the WHOLE sentence is then redacted as ever (the later redactions of the stored text keep it too). Only when all of this holds, else the text is left as it was:
 *   - the text is already one plain line, so nothing but that one colon changes (joining lines here could turn a hidden value into prose);
 *   - the point names a check of the plan by id, and begins with exactly that check's label, as the check was given it;
 *   - the quoted value after the colon is that check's own program, alone or with its first arguments, as they read once redacted. So the one value this can bring into view is never one that is hidden in the check itself.
 */
function labelApart(value: string, check: CritiquedCheck | undefined): string {
  if (check === undefined || value !== flatten(value)) return value;
  const label = flatten(redactText(check.label)).slice(0, 80).trim();
  const lead = label === "" ? undefined : [`Check ${label}: `, `Check "${label}": `].find((frame) => value.startsWith(frame));
  if (lead === undefined) return value;
  const rest = value.slice(lead.length);
  const named = /^(["'`])([^"'`\\]+)\1/u.exec(rest)?.[2];
  const command = withoutDotSlash(flatten(redactText([check.command.executable, ...check.command.args].join(" "))));
  // A quoted command that holds the marker loses its closing quote when it is redacted again, which hides the rest of the line: that text is left as it was.
  return named !== undefined && !named.includes("[REDACTED]") && `${command} `.startsWith(`${withoutDotSlash(named)} `) ? `${lead.slice(0, -2)} - ${rest}` : value;
}

function oneLine(value: string, check?: CritiquedCheck): string {
  const flat = flatten(redactText(labelApart(value, check)));
  const characters = Array.from(flat);
  return characters.length > PLAN_CRITIQUE_POINT_MAX_CHARS ? `${characters.slice(0, PLAN_CRITIQUE_POINT_MAX_CHARS - 1).join("")}…` : flat;
}

/**
 * The critic's verdict and points from the last `rovara-plan-critique` block of its answer. A missing, unclosed or unreadable block, or a verdict that is neither `ok` nor
 * `revise`, is an `error` in words the critic can fix. A point that is not an object, has no text or has an unknown severity is left out; an id or claim id that is not plain
 * is replaced (the id) or left out (the claim id). `checks` are the plan's proposed checks, when the reader has them (`labelApart`). The points are cut to `PLAN_CRITIC_POINTS_MAX`, blocking ones first, so a long list of notes never hides the one that matters.
 */
export function readPlanCritique(answer: string, checks: readonly CritiquedCheck[] = []): ReadPlanCritique {
  const block = lastFencedBlock(answer, PLAN_CRITIQUE_INFO_STRING);
  if (block === undefined) return { ok: false, error: `Your answer has no ${PLAN_CRITIQUE_INFO_STRING} block. End it with a fenced block whose info string is ${PLAN_CRITIQUE_INFO_STRING}.` };
  if (block === null) return { ok: false, error: `Your ${PLAN_CRITIQUE_INFO_STRING} block is not closed. End it with a line holding only three backticks.` };
  let raw: unknown;
  try {
    raw = JSON.parse(block);
  } catch {
    return { ok: false, error: `The ${PLAN_CRITIQUE_INFO_STRING} block is not valid JSON.` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: `The ${PLAN_CRITIQUE_INFO_STRING} block must be a JSON object with a verdict and points.` };
  const { verdict, points } = raw as Record<string, unknown>;
  if (verdict !== "ok" && verdict !== "revise") return { ok: false, error: `The ${PLAN_CRITIQUE_INFO_STRING} block's verdict must be "ok" or "revise".` };
  const kept: ReadPlanCritiquePoint[] = [];
  for (const [index, entry] of (Array.isArray(points) ? points : []).entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const { id, severity, text, claimId, checkId, doubt, claimIds } = entry as Record<string, unknown>;
    if ((severity !== "blocking" && severity !== "note") || typeof text !== "string") continue;
    const clean = oneLine(text, checks.find((check) => check.id === checkId));
    if (clean === "") continue;
    kept.push({
      id: typeof id === "string" && PLAIN_ID.test(id) ? id : `p${index + 1}`, severity, text: clean,
      ...plainRef("claimId", claimId, PLAIN_CLAIM_ID), ...plainRef("checkId", checkId, PLAIN_CHECK_ID), ...doubtOf(doubt, claimIds, claimId),
    });
  }
  const ordered = [...kept.filter((entry) => entry.severity === "blocking"), ...kept.filter((entry) => entry.severity === "note")];
  return { ok: true, verdict, points: ordered.slice(0, PLAN_CRITIC_POINTS_MAX) };
}

/** The string that opens at `at`: what is inside it as written, and where it ends (the end of the text when it was cut off). */
function quotedAt(text: string, at: number): { value: string; end: number } {
  let i = at + 1;
  while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1;
  return { value: text.slice(at + 1, Math.min(i, text.length)), end: Math.min(i + 1, text.length) };
}

/** How a character opens (+1) or closes (-1) an object or a list. */
const bracketStep = (c: string): number => ("{[".includes(c) ? 1 : "}]".includes(c) ? -1 : 0);

/** The string a `verdict` key is given, when the string just read is that key and a colon and a quote follow it; undefined for any other string. */
function verdictValueAfter(text: string, key: { value: string; end: number }): { value: string; end: number } | undefined {
  const colon = key.value === "verdict" ? /^\s*:\s*/u.exec(text.slice(key.end, key.end + 40)) : null;
  const at = key.end + (colon?.[0].length ?? 0);
  return colon !== null && text[at] === "\"" ? quotedAt(text, at) : undefined;
}

/** The verdicts the top-level object that opens at `open` plainly names (`"verdict": "ok"`), reading strings whole, so a verdict quoted inside a point's text is text. */
function verdictsOfObjectAt(text: string, open: number): string[] {
  const verdicts: string[] = [];
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\"") {
      const key = quotedAt(text, i);
      const value = depth === 1 ? verdictValueAfter(text, key) : undefined;
      if (value !== undefined) verdicts.push(value.value);
      i = (value ?? key).end;
      continue;
    }
    const step = bracketStep(c);
    depth += step;
    if (step < 0 && depth === 0) break;
    i += 1;
  }
  return verdicts;
}

/**
 * The verdict a plan check's answer plainly says even when its block cannot be read (cut off, unclosed, a trailing comma): `revise` when the last `rovara-plan-critique` block's own top-level `verdict` says it (a
 * `revise` wins over any other word there), `ok` when it says only that, else undefined. It never makes an answer readable: it lets the worker see that an answer which `readPlanCritique` refuses still said `revise`, so
 * that a second answer which reads `ok` does not stand in for it (OP-MUSTFIX 1225). Strings are read whole: a verdict quoted inside a point's text, or words before the block, say nothing.
 */
export function visiblePlanVerdict(answer: string): "ok" | "revise" | undefined {
  const lines = answer.replace(/\r\n?/gu, "\n").split("\n");
  const fence = lines.findLastIndex((line) => line.trimEnd().startsWith("```") && line.trimEnd().slice(3).trim() === PLAN_CRITIQUE_INFO_STRING);
  if (fence < 0) return undefined;
  const body = lines.slice(fence + 1).join("\n");
  const open = body.indexOf("{");
  if (open < 0) return undefined;
  const verdicts = verdictsOfObjectAt(body, open);
  return verdicts.includes("revise") ? "revise" : verdicts.includes("ok") ? "ok" : undefined;
}
