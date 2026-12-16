// The plan card's view is made of the card (read and salvaged on its own, `planOneScreenSalvaging`) plus three members the view layer adds: the plan check, what approving also approves and where the reader stands (their inputs, the
// sentence who may decide). Those three are made from text that is not the planner's: a plan check's point, a check's label, a person's display name. A card whose card is fine must not be lost because ONE of those strings breaks ONE of
// the schema's rules (beta 1215d W10: "The plan's summary card could not be put together for you" over a plan that read). So the view is read through its own schema, and a rule broken by a string of those three members is repaired by
// what the rule itself says (cut to its maximum, plain characters only, an extra key out, an option with no words out) and told in the log as a rule code; a rule that is not a string's (a missing member, a wrong kind) still refuses the
// view, with its code. Never a guess at what a string meant: a repair only shortens or cleans, it never adds a word.
import { PlanCardViewSchema, type PlanCardView } from "@agentx/contracts";
import { plainLine } from "../decisions/text.js";
import { ruleCodeOf } from "../../developer/plan-one-screen.js";

/** The members the view layer adds to the card: the only ones a repair may touch. The card's own fields are never repaired here (they were read and salvaged already). */
const REPAIRABLE = new Set(["planCheck", "alsoApproving", "approval"]);
/** The most rounds of repairs: each round reads the view again, so a repair that exposes the next rule is followed, and a loop that never ends is not possible. */
const ROUNDS_MAX = 6;

type Path = ReadonlyArray<PropertyKey>;
interface Issue { code: string; path: Path; origin?: string; maximum?: number | bigint; minimum?: number | bigint; keys?: string[]; format?: string }

function at(root: unknown, path: Path): { parent: Record<PropertyKey, unknown> | unknown[]; key: PropertyKey; value: unknown } | undefined {
  let parent: unknown = root;
  for (const key of path.slice(0, -1)) {
    if (typeof parent !== "object" || parent === null) return undefined;
    parent = (parent as Record<PropertyKey, unknown>)[key];
  }
  const key = path.at(-1);
  if (key === undefined || typeof parent !== "object" || parent === null) return undefined;
  return { parent: parent as Record<PropertyKey, unknown> | unknown[], key, value: (parent as Record<PropertyKey, unknown>)[key] };
}

/** Repairs one issue in `draft` (a deep copy the caller owns). True when the issue was a string's and is mended, false when it is anything else. */
function mend(draft: unknown, issue: Issue): boolean {
  if (issue.code === "unrecognized_keys" && issue.keys !== undefined) return dropKeys(draft, issue.path, issue.keys);
  return mendString(draft, issue);
}

/** An extra key out of the object it was found in. */
function dropKeys(draft: unknown, path: Path, keys: readonly string[]): boolean {
  const target = path.length === 0 ? { value: draft } : at(draft, path);
  if (typeof target?.value !== "object" || target.value === null) return false;
  for (const key of keys) delete (target.value as Record<string, unknown>)[key];
  return true;
}

/** A string's rule mended by the rule's own words (cut, clean, or an empty item out of its list); false for anything that is not a string's. */
function mendString(draft: unknown, issue: Issue): boolean {
  const found = at(draft, issue.path);
  if (found === undefined || typeof found.value !== "string") return false;
  const text = found.value;
  const put = (next: string): true => { (found.parent as Record<PropertyKey, unknown>)[found.key] = next; return true; };
  if (issue.code === "too_big" && issue.origin === "string" && typeof issue.maximum === "number") return put(plainLine(text, issue.maximum));
  if (issue.code === "invalid_format") return put(plainLine(text, Number.MAX_SAFE_INTEGER));
  // A string with no words left: an option or a line that says nothing is taken out of its list; a value that must be there is not invented.
  if (issue.code === "too_small" && issue.origin === "string" && Array.isArray(found.parent) === false) {
    const owner = at(draft, issue.path.slice(0, -1));
    if (owner !== undefined && Array.isArray(owner.parent) && typeof owner.key === "number") { owner.parent.splice(owner.key, 1); return true; }
  }
  return false;
}

/** Orders two paths so the one that reaches the later list position comes first (numbers by size, not by their digits). */
function laterFirst(left: Path, right: Path): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index], b = right[index];
    if (a === b) continue;
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    return typeof a === "number" && typeof b === "number" ? b - a : String(b).localeCompare(String(a));
  }
  return 0;
}

/** What reading the view found: the view (with the rules that were repaired to make it read), or the rules that could not be repaired. */
export interface ReadView { view?: PlanCardView; repaired: string[]; rules?: string[] }

/** The view, read through its schema; a string of the view layer's own members that breaks a rule is mended by that rule's own words (see the file's comment). Never throws. */
export function readViewRepairing(candidate: unknown): ReadView {
  let draft = JSON.parse(JSON.stringify(candidate)) as unknown;
  const repaired: string[] = [];
  for (let round = 0; round <= ROUNDS_MAX; round += 1) {
    const parsed = PlanCardViewSchema.safeParse(draft);
    if (parsed.success) return { view: parsed.data, repaired };
    const issues = parsed.error.issues as unknown as Issue[];
    const rules = parsed.error.issues.map(ruleCodeOf);
    // Only the three added members' strings are mended; any other broken rule refuses the view (with its code).
    if (round === ROUNDS_MAX || issues.some((issue) => !(issue.path.length === 0 ? issue.code === "unrecognized_keys" : REPAIRABLE.has(String(issue.path[0]))))) return { repaired, rules };
    // Mend from the last list position to the first, so taking an item out does not move the ones still to be mended.
    const ordered = [...issues].sort((left, right) => laterFirst(left.path, right.path));
    const mended = ordered.map((issue) => mend(draft, issue));
    if (mended.some((ok) => !ok)) return { repaired, rules };
    repaired.push(...rules.filter((rule) => !repaired.includes(rule)));
    draft = JSON.parse(JSON.stringify(draft)) as unknown;
  }
  return { repaired, rules: ["card:rounds"] };
}
