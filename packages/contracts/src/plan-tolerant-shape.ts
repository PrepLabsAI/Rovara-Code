// TOLERANT PLAN SHAPE (G1204-104). A planner's plan block is read strictly, and a plan that failed the format check cost a retry (money and about a minute and a half) for shapes that mean exactly one thing:
// a single object where a list is expected, a field written in snake_case, an empty list left out, a number where an id is text (G1206: a decision's IDs in capitals, an option ID with spaces or underscores, a recommendation that names its option by its label). This file rewrites ONLY those shapes, before the strict reader runs, and
// nothing else: the strict schemas (and the allow and deny rules for a check's command) read the rewritten document exactly as they read any other, so a rewrite can never make a plan or a command acceptable that
// the rules would refuse. A value whose meaning is not clear (an `args` written as one string, an unknown field, a check with no label, a number like 1.1 that could be the id "1.1" or "1.10") is left as written and
// the reader names it. No I/O, and the input is never changed.

import { REQUIREMENT_KIND_REASON_MAX_CHARS, requirementKindOf } from "./requirement-kind.js";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const CHECK_KEYS = ["label", "cwd", "executable", "args", "timeoutSeconds", "proves", "expectOnBase", "kind", "path", "text"] as const;
const CHECKS_BOX_KEYS = ["checks", "none_reason"] as const;
const E2E_KEYS = ["schemaVersion", "requestedTargetIds", "portableOperationRefs", "mockFixtureRefs", "accountContextRefs", "scenarios", "semanticExportDeltas"] as const;
const SCENARIO_KEYS = ["scenarioId", "requirementId", "requestedTargetIds", "required", "accountProfileId", "minimumEvidence", "requiredRealComponentIds", "steps", "assertions", "sessionPath", "role"] as const;
const FILE_CHECK_KINDS = ["file-contains", "file-not-contains", "file-ends-with"] as const;
/** The kind members of a claim, as other spellings (`kind_reason`) are put right to. */
const CLAIM_KIND_KEYS = ["kind", "kindReason"] as const;

/** For each list read by `parsePlanJson`, the places that hold a whole number whose JSON text is exactly that number's own text (`3`, never `3.0`, `3e0` or `-0`). */
const WHOLE_NUMBERS_AS_WRITTEN = new WeakMap<object, Set<string>>();
const writtenAsWholeNumber = (list: readonly unknown[], index: number): boolean => WHOLE_NUMBERS_AS_WRITTEN.get(list)?.has(String(index)) === true;

/**
 * A plan block's JSON, read as `JSON.parse` reads it, and noting which numbers in a list were written as plain whole numbers. Only those become text in a check's arguments (`normalizeCheck`): a number's value alone does not say how it was
 * written (1.0 and 1 are the same value), and an argument must be the text that was typed. An object not read here has nothing noted, so no number in it becomes text.
 */
export function parsePlanJson(block: string): unknown {
  return JSON.parse(block, function note(this: unknown, key: string, value: unknown, context?: { source?: string }): unknown {
    if (Array.isArray(this) && typeof value === "number" && Number.isSafeInteger(value) && context?.source === String(value)) {
      const places = WHOLE_NUMBERS_AS_WRITTEN.get(this) ?? new Set<string>();
      places.add(key);
      WHOLE_NUMBERS_AS_WRITTEN.set(this, places);
    }
    return value;
  });
}

const compact = (key: string): string => key.toLowerCase().replace(/[_\-\s]/gu, "");

/** The object with each key that is a spelling of an allowed key (snake_case, kebab-case, other capitals) under that key, when it is the one spelling and the allowed key is not there already. */
function withKeysNamed(entry: Json, allowed: readonly string[]): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(entry)) {
    const target = allowed.find((name) => name !== key && compact(name) === compact(key));
    const free = target !== undefined && !Object.hasOwn(entry, target) && !Object.hasOwn(out, target);
    // A data property, never an assignment: a key written `__proto__` stays an unknown member for the strict reader to name (an assignment would set the object's prototype, drop the member, and let its members read as the check's own).
    Object.defineProperty(out, free ? target : key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** A single object where a list is expected becomes a list of one; anything else is as it was. */
const listOf = (value: unknown): unknown => (isObject(value) ? [value] : value);
/** A single text where a list of text is expected becomes a list of one. */
const textsOf = (value: unknown): unknown => (typeof value === "string" ? [value] : value);
/** A whole number written where an id (text) is expected is that id; a number with a fraction could be two ids ("1.1", "1.10"), so it stays. */
const idOf = (value: unknown): unknown => (typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value);
const idsOf = (value: unknown): unknown => (typeof value === "string" ? [value] : Array.isArray(value) ? value.map(idOf) : idOf(value) === value ? value : [idOf(value)]);
/** The object without a member whose value is undefined (a member set from a value that was not there stays not there; the e2e reader refuses an undefined). */
const defined = (entry: Json): Json => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
const isEmptyValue = (value: unknown): boolean => value === null || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);

function normalizeCheck(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const check = withKeysNamed(raw, CHECK_KEYS);
  for (const optional of ["timeoutSeconds", "expectOnBase"]) if (check[optional] === null) delete check[optional];
  if (typeof check["kind"] === "string") {
    const kind = check["kind"].trim().toLowerCase().replaceAll("_", "-");
    if ((FILE_CHECK_KINDS as readonly string[]).includes(kind)) check["kind"] = kind;
  }
  if (typeof check["timeoutSeconds"] === "string" && /^[1-9][0-9]{0,4}$/u.test(check["timeoutSeconds"].trim())) check["timeoutSeconds"] = Number(check["timeoutSeconds"].trim());
  if (typeof check["expectOnBase"] === "string" && ["pass", "fail"].includes(check["expectOnBase"].trim().toLowerCase())) check["expectOnBase"] = check["expectOnBase"].trim().toLowerCase();
  // No `kind`: a command check. No arguments written means none; arguments written as one string are NOT split (a script is one argument, and where to cut is a guess).
  if (check["kind"] === undefined && typeof check["executable"] === "string" && check["args"] === undefined) check["args"] = [];
  // A whole number written as an argument is the text it was written as, and only when its text is known to be exactly that (`parsePlanJson`): 1.0, 1e3, 1.10 or -0 read as numbers whose text is not what was typed, so they stay numbers and are refused.
  if (Array.isArray(check["args"])) { const args = check["args"] as unknown[]; check["args"] = args.map((arg, index) => (typeof arg === "number" && writtenAsWholeNumber(args, index) ? String(arg) : arg)); }
  // A check that names no claim proves none (the same shape the CI checks are added in).
  check["proves"] = check["proves"] === undefined ? [] : idsOf(check["proves"]);
  return defined(check);
}

const looksLikeCheck = (value: Json): boolean => !Object.hasOwn(value, "checks") && ["executable", "kind"].some((key) => Object.hasOwn(withKeysNamed(value, CHECK_KEYS), key));

/** The `checks` member: a bare list or a single check is the member's `checks` list; a missing list beside a stated reason is an empty one; each check is read by `normalizeCheck`. Undefined: nothing was proposed. */
function normalizeChecks(raw: unknown): unknown {
  if (isEmptyValue(raw)) return undefined;
  if (Array.isArray(raw)) return { checks: raw.map(normalizeCheck) };
  if (!isObject(raw)) return raw;
  if (looksLikeCheck(raw)) return { checks: [normalizeCheck(raw)] };
  const box = withKeysNamed(raw, CHECKS_BOX_KEYS);
  if (box["checks"] === undefined && Object.keys(box).every((key) => key === "none_reason")) box["checks"] = [];
  const list = listOf(box["checks"]);
  box["checks"] = Array.isArray(list) ? list.map(normalizeCheck) : list;
  return defined(box);
}

function normalizeScenario(raw: unknown, targets: unknown): unknown {
  if (!isObject(raw)) return raw;
  const scenario = withKeysNamed(raw, SCENARIO_KEYS);
  if (scenario["requestedTargetIds"] === undefined && Array.isArray(targets) && targets.length === 1) scenario["requestedTargetIds"] = [...(targets as unknown[])];
  else scenario["requestedTargetIds"] = textsOf(scenario["requestedTargetIds"]);
  if (scenario["requiredRealComponentIds"] === undefined) scenario["requiredRealComponentIds"] = [];
  else scenario["requiredRealComponentIds"] = textsOf(scenario["requiredRealComponentIds"]);
  // A scenario that does not say it is optional is required (the stricter reading).
  if (scenario["required"] === undefined) scenario["required"] = true;
  else if (scenario["required"] === "true" || scenario["required"] === "false") scenario["required"] = scenario["required"] === "true";
  if (scenario["steps"] === undefined) scenario["steps"] = [];
  scenario["steps"] = listOf(scenario["steps"]);
  scenario["assertions"] = listOf(scenario["assertions"]);
  return defined(scenario);
}

/** The `e2e` member. An empty one means there is none (undefined). Version 2 (the application intent) is left as written; version 1 is read by `normalizeScenario` and the list rules. */
function normalizeE2e(raw: unknown): unknown {
  if (isEmptyValue(raw)) return undefined;
  if (!isObject(raw)) return raw;
  const e2e = withKeysNamed(raw, E2E_KEYS);
  // Only "1" (the portable intent) is read as the number; a version written as "2" next to version 1's members is a mix whose meaning is not clear, and is refused with the versions named.
  if (e2e["schemaVersion"] === "1") e2e["schemaVersion"] = 1;
  if (e2e["schemaVersion"] !== 1) return e2e;
  e2e["requestedTargetIds"] = textsOf(e2e["requestedTargetIds"]);
  for (const empty of ["accountContextRefs", "semanticExportDeltas"]) if (e2e[empty] === undefined) e2e[empty] = [];
  const scenarios = listOf(e2e["scenarios"]);
  e2e["scenarios"] = Array.isArray(scenarios) ? scenarios.map((scenario) => normalizeScenario(scenario, e2e["requestedTargetIds"])) : scenarios;
  return defined(e2e);
}

const OPTION_ID = /^[a-z][a-z0-9-]{0,30}$/u;
/** An option's ID as the format spells it (lowercase letters, digits and hyphens, starting with a letter): `Option A` and `option_a` mean `option-a`, and a whole number n means `option-n`. A value that does not become one is as it was. */
function optionIdOf(value: unknown): unknown {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return `option-${String(value)}`;
  if (typeof value !== "string") return value;
  const slug = value.trim().toLowerCase().replace(/[\s_]+/gu, "-").replace(/[^a-z0-9-]/gu, "").replace(/-{2,}/gu, "-").replace(/^-+|-+$/gu, "");
  const named = /^[0-9]/u.test(slug) ? `option-${slug}` : slug;
  return OPTION_ID.test(named) ? named : value;
}

/**
 * One decision, with only the spellings that mean one thing put right: its ID in capitals (`D1`) or as a number, its claim as a whole number, its option IDs as the format spells them (when they stay one each), and a
 * `recommended` that names its option by the spelling of its ID or by its exact label (when exactly one option is meant). A recommendation that names no option stays as written, and the reader says so.
 */
function normalizeDecision(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const decision: Json = { ...raw };
  if (typeof decision["id"] === "string" && /^D[1-9][0-9]?$/u.test(decision["id"])) decision["id"] = decision["id"].toLowerCase();
  else if (typeof decision["id"] === "number" && Number.isSafeInteger(decision["id"]) && decision["id"] >= 1 && decision["id"] <= 99) decision["id"] = `d${String(decision["id"])}`;
  decision["claimId"] = idOf(decision["claimId"]);
  if (!Array.isArray(decision["options"])) return decision;
  const options = (decision["options"] as unknown[]).map((option) => (isObject(option) && "id" in option ? { ...option, id: optionIdOf(option["id"]) } : option));
  const ids = options.map((option) => (isObject(option) ? option["id"] : undefined));
  // Two options that become the same ID are left as written: which one is meant is not clear.
  if (!ids.every((id) => typeof id === "string") || new Set(ids).size !== ids.length) return decision;
  decision["options"] = options;
  const named = decision["recommended"];
  if (typeof named !== "string" && typeof named !== "number") return decision;
  const byId = optionIdOf(named);
  if (typeof byId === "string" && ids.includes(byId)) { decision["recommended"] = byId; return decision; }
  const wanted = String(named).trim().toLowerCase();
  const byLabel = options.filter((option) => isObject(option) && typeof option["label"] === "string" && option["label"].trim().toLowerCase() === wanted);
  if (byLabel.length === 1 && isObject(byLabel[0])) decision["recommended"] = byLabel[0]["id"];
  return decision;
}

/**
 * A claim's kind tag (Batch B2) read tolerantly: a spelling of one of the four kinds is that kind (`behavior`, `File_Text`); any other value is no tag (the proof table then reads the row's words, the reading every plan had before the tag),
 * never a refused plan: the tag only picks which proof rule applies and never lowers one, so an untagged row is always safe. A reason that is not text is dropped; one longer than a line is cut (it is shown, never read by a rule).
 */
function kindMembersOf(claim: Json): Json {
  const out: Json = { ...claim };
  if ("kind" in out) { const kind = requirementKindOf(out["kind"]); if (kind === undefined) delete out["kind"]; else out["kind"] = kind; }
  if ("kindReason" in out) {
    const reason = typeof out["kindReason"] === "string" ? out["kindReason"].trim() : "";
    if (reason === "") delete out["kindReason"];
    else out["kindReason"] = reason.slice(0, REQUIREMENT_KIND_REASON_MAX_CHARS);
  }
  return out;
}

/** A claim's ID written as a whole number is that ID; the same down the tree. (A number with a fraction could be two IDs, so it stays.) Its kind tag is read by `kindMembersOf`. */
function normalizeClaims(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return (raw as unknown[]).map((claim) => (isObject(claim) ? kindMembersOf({ ...withKeysNamed(claim, CLAIM_KIND_KEYS), ...("id" in claim ? { id: idOf(claim["id"]) } : {}), ...("children" in claim ? { children: normalizeClaims(claim["children"]) } : {}) }) : claim));
}

/**
 * The plan object the strict reader should read: the planner's object with the harmless shapes above put right. A member that is empty (null, `{}`, `[]`) in `e2e`, `checks`, `scenarioProves` or `workBreakdown` is a member
 * that is not there. Every other member, and every value inside a check or a scenario step that is not named above, is exactly as the planner wrote it.
 */
export function tolerantPlanObject(document: Json): Json {
  const plan: Json = { ...document };
  for (const member of ["notChanging", "risks", "filesChanged", "notInPlan"]) if (member in plan) plan[member] = textsOf(plan[member]);
  for (const member of ["why", "claims", "decisions"]) if (member in plan) plan[member] = listOf(plan[member]);
  if (plan["decisions"] === undefined) plan["decisions"] = [];
  if (Array.isArray(plan["decisions"])) plan["decisions"] = (plan["decisions"] as unknown[]).map(normalizeDecision);
  if ("claims" in plan) plan["claims"] = normalizeClaims(plan["claims"]);
  for (const member of ["scenarioProves", "workBreakdown", "proofInWords", "provesTests", "noCheck", "pageChecks", "pageMeasures", "signedInChecks", "signedInMeasures", "signUpSetup", "promptChecks", "promptRunner"]) if (member in plan && isEmptyValue(plan[member])) delete plan[member];
  putRight(plan, "e2e", normalizeE2e);
  putRight(plan, "checks", normalizeChecks);
  return defined(plan);
}

/** The member read by `read`, put back; a member that reads as nothing proposed is taken out. */
function putRight(plan: Json, member: string, read: (raw: unknown) => unknown): void {
  if (!(member in plan)) return;
  const value = read(plan[member]);
  if (value === undefined) delete plan[member];
  else plan[member] = value;
}
