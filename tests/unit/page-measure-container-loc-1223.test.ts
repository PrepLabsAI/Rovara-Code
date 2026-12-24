// LOC (deep check FX4, issue 4; BETA-FX4-CHECK-1223, BV-06). A measure could locate only by a role and a name, or by a text, so an unnamed `<section>` panel (no role, no name on today's code) could not be measured on the old page;
// the plan check then blocked both "measure the headings" (a looser test for a panel's width or fit) and "measure the regions the change names" (the old layout is not measured), and no plan could meet both. These tests cover:
//   1. the contract: the container locator (`{ containerOf: <anchor> }`), strict, one level, and the helper that finds it in a check;
//   2. the proof rule: a container fault (ambiguous anchor, no container) on either side is never Proven and says which, even beside another assertion that failed before; a change that fails is still Failed;
//   3. the words of a container locator (plan card, facts line) and of its faults;
//   4. the planner's flat wire form (`container: true`) read back into the document, through the real plan reader;
//   5. an older worker with this broker: the dispatch drops only the checks that name a container (signed-out and signed-in), the sent payload passes the older worker's strict locator schema and the real invocation parse, the
//      stored step is untouched (its digest is the plan's), and a dropped check's requirement reads "Couldn't check", never Proven;
//   6. the guidance: the planner and the plan check are told of the container locator only together, and the delivery takes both out for a worker without the feature; the plan check's rule has a way out it can carry out (the
//      locator, or removing the measure) and a fallback note (no locator reaches it today: Not proven), and its revision request no longer asks to "say how the old layout is measured".
// The kit itself, in a real Chromium, is `page-measure-container-chromium-loc-1223.test.ts`.
import { describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_CONTAINER_ROLES, PAGE_MEASURE_CONTAINER_TAGS, PAGE_MEASURE_PROOF_WORDS, PAGE_MEASURES_FEATURE,
  PageMeasureAnchorSchema, PageMeasureChecksSchema, PageMeasureLocatorSchema, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, pageMeasureCheckUsesContainer, pageMeasureFactsLine, pageMeasureLocatorWords, pageMeasureProofOf,
  planFromWire, type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureSide,
} from "../../packages/contracts/src/index.js";
import { pageMeasuresMember, withoutUnsupportedContainerLocators, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { pageMeasuresDigestOfDispatch, pageMeasuresDigestOf } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import {
  MEASURE_CONTAINER_RULE, PAGE_MEASURE_CONTAINERS_GUIDANCE, PAGE_MEASURES_GUIDANCE, asksForPageMeasureContainers, asksForPageMeasures, planDocumentInstructions, withoutPageMeasureContainersText, withoutPageMeasuresText,
} from "../../packages/broker/src/developer/plan-instructions.js";
import { MEASURE_LOCATOR_RULE, PLAN_REVISION_REQUEST, planCriticBlock, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { PAGE_REVIEW_RULES } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const method = { containerOf: { role: "heading", name: "Method", exact: true } } as const;
const ingredients = { containerOf: { role: "heading", name: "Ingredients", exact: true } } as const;

// BV-06's shape: two panels, each an unnamed <section> under its heading. Requirement 1: Method sits to the right of Ingredients on a desktop; 1.2: Ingredients is no wider than 40% of the article; 1.3: neither is covered.
const BV06: PageMeasureCheck[] = [
  { id: "pm1", proves: ["1"], route: "/recipes/7", expect: [{ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } }, { kind: "layout", by: method, test: { op: "alignedWith", of: ingredients, edge: "top" } }] },
  { id: "pm2", proves: ["1.2"], route: "/recipes/7", expect: [{ kind: "layout", by: ingredients, test: { op: "widthAtMost", px: 512 } }] },
  { id: "pm3", proves: ["1.3"], route: "/recipes/7", expect: [{ kind: "layout", by: ingredients, test: { op: "notCovered" } }, { kind: "fits", inside: [ingredients, method] }] },
];
const plain: PageMeasureCheck = { id: "pm4", proves: ["2"], route: "/recipes/7", expect: [{ kind: "visible", by: { role: "heading", name: "Method" } }] };
const CLAIMS = [{ claimId: "1", text: "Method sits to the right of Ingredients on a desktop" }, { claimId: "1.2", text: "Ingredients is no wider than 40% of the article" }, { claimId: "1.3", text: "Neither panel is covered" }, { claimId: "2", text: "The Method heading shows" }];

describe("1. the container locator in the contract", () => {
  // Kills: the locator union without the container member (BV-06's panels unreachable again).
  it("reads { containerOf } with a heading locator, and BV-06's checks parse", () => {
    expect(PageMeasureLocatorSchema.safeParse(method).success).toBe(true);
    expect(PageMeasureLocatorSchema.safeParse({ containerOf: { role: "heading", name: "Method", caseSensitive: true } }).success).toBe(true);
    expect(PageMeasureChecksSchema.safeParse(BV06).success).toBe(true);
  });

  // Kills: a loose container member (a selector or an id smuggled beside it, a nested container, a container with no heading, an anchor that is no heading: "the section" is the one a heading heads).
  it("is strict: one level, a heading only, nothing beside it", () => {
    for (const bad of [{ containerOf: method }, { containerOf: { text: "Method" } }, { containerOf: { role: "region", name: "Method" } }, { containerOf: { role: "heading", name: "Method" }, id: "method" }, { containerOf: { selector: "#method" } }, { containerOf: {} }, { containerOf: { role: "not-a-role", name: "x" } }, { id: "method" }]) {
      expect(PageMeasureLocatorSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  // Kills: the anchor schema accepting a container (the older worker's locator union is exactly this anchor union, so it must refuse one).
  it("the anchor union (an older worker's locator union) refuses a container", () => {
    expect(PageMeasureAnchorSchema.safeParse(method).success).toBe(false);
    expect(PageMeasureAnchorSchema.safeParse(method.containerOf).success).toBe(true);
  });

  // Kills: the helper missing a place a locator can sit (a step target, the other side of a relation, a fits list, an axe region, a focus trap, colourDiffersFrom).
  it("pageMeasureCheckUsesContainer finds one wherever a locator can sit, and nothing in a check without one", () => {
    const base = { id: "pm1", proves: ["1"], route: "/" } as const;
    const byHeading = { role: "heading", name: "Method" } as const;
    const cases: Array<Omit<PageMeasureCheck, "id" | "proves" | "route">> = [
      { steps: [{ do: "click", target: method }], expect: [{ kind: "visible", by: byHeading }] },
      { steps: [{ do: "press", key: "Tab", target: method }], expect: [{ kind: "visible", by: byHeading }] },
      { expect: [{ kind: "layout", by: byHeading, test: { op: "below", of: method } }] },
      { expect: [{ kind: "fits", inside: [byHeading, method] }] },
      { expect: [{ kind: "accessible", test: { op: "axeRulePasses", rule: "color-contrast", within: method } }] },
      { expect: [{ kind: "focusTrap", dialog: method, opener: { role: "button", name: "Edit" }, tabs: 3 }] },
      { expect: [{ kind: "style", by: byHeading, property: "color", test: { op: "colourDiffersFrom", from: method } }] },
      { expect: [{ kind: "state", test: { op: "focusWithin", by: method, value: true } }] },
      { expect: [{ kind: "hidden", by: method }] },
    ];
    for (const item of cases) expect(pageMeasureCheckUsesContainer({ ...base, ...item }), JSON.stringify(item)).toBe(true);
    expect(pageMeasureCheckUsesContainer(plain)).toBe(false);
    expect(pageMeasureCheckUsesContainer({ ...base, steps: [{ do: "press", key: "Tab" }], expect: [{ kind: "fits" }, { kind: "state", test: { op: "urlIs", path: "/" } }] })).toBe(false);
  });

  // Kills: the kit's copy of the container rule drifting from the contract's (the kit runs in the page, so it repeats the lists).
  it("the kit's container tags and roles are the contract's", async () => {
    const { readFileSync } = await import("node:fs");
    const kit = readFileSync(new URL("../../packages/verifier/src/executor/page-measure-kit.ts", import.meta.url), "utf8");
    const listOf = (name: string): string[] => JSON.parse(`[${new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`, "u").exec(kit)?.[1] ?? ""}]`) as string[];
    expect(listOf("CONTAINER_TAGS")).toEqual(PAGE_MEASURE_CONTAINER_TAGS.map((tag) => tag.toUpperCase()));
    expect(listOf("CONTAINER_ROLES")).toEqual([...PAGE_MEASURE_CONTAINER_ROLES]);
    expect(PAGE_MEASURE_CONTAINER_TAGS).not.toContain("header");
    expect(PAGE_MEASURE_CONTAINER_TAGS).not.toContain("footer");
  });

  // Kills: the feature missing from the worker's list or from the protocol's (the broker would never send a container check to any worker).
  it("the worker lists the feature, and the protocol knows it", () => {
    expect(PAGE_MEASURE_CONTAINERS_FEATURE).toBe("task.browserEvidenceMeasureContainers.v1");
    expect(WORKER_INVOCATION_FEATURES).toContain(PAGE_MEASURE_CONTAINERS_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PAGE_MEASURE_CONTAINERS_FEATURE);
  });
});

// ---- 2. the proof rule

const read = (value: unknown) => value as never;
const pass = (reads: unknown): PageMeasureSide => ({ result: "pass", reads: [read(reads), read(reads)] });
const DESKTOP = { width: 1280, height: 720 };
const boxes = (subject: [number, number, number, number], other?: [number, number, number, number]) => ({ type: "boxes", subject: { x: subject[0], y: subject[1], width: subject[2], height: subject[3] }, ...(other === undefined ? {} : { other: { x: other[0], y: other[1], width: other[2], height: other[3] } }), viewport: DESKTOP });
const side = (value: unknown): PageMeasureSide => ({ result: "pass", reads: [read(value), read(value)] });
const fail = (value: unknown): PageMeasureSide => ({ result: "fail", reads: [read(value), read(value)] });
const cnc = (reason: string): PageMeasureSide => ({ result: "could_not_check", reason: reason as never });

/** The BV-06 run: on the old page the panels are stacked (Method below Ingredients, Ingredients full width); on the change they sit side by side. */
const stacked = { ingredients: [8, 8, 1264, 300] as [number, number, number, number], method: [8, 316, 1264, 300] as [number, number, number, number] };
const sideBySide = { ingredients: [8, 8, 440, 300] as [number, number, number, number], method: [464, 8, 808, 300] as [number, number, number, number] };
const outcome = (id: string, before: PageMeasureSide, after: PageMeasureSide, canary?: PageMeasureOutcome["canary"]): PageMeasureOutcome => ({ id, viewport: DESKTOP, before, after, ...(canary === undefined ? {} : { canary }) });
const bv06Run = (over: Record<string, Partial<PageMeasureOutcome>> = {}) => ({
  schemaVersion: "page-measure-run/v1" as const, policyId: policy.id,
  outcomes: [
    outcome("pm1.1", fail(boxes(stacked.method, stacked.ingredients)), side(boxes(sideBySide.method, sideBySide.ingredients))),
    outcome("pm1.2", fail(boxes(stacked.method, stacked.ingredients)), side(boxes(sideBySide.method, sideBySide.ingredients))),
    outcome("pm2.1", fail(boxes(stacked.ingredients)), side(boxes(sideBySide.ingredients))),
    outcome("pm3.1", pass({ type: "flag", value: true }), pass({ type: "flag", value: true })),
    outcome("pm3.2", pass({ type: "overflow", scrollWidth: 1280, clientWidth: 1280, inside: [{ x: 8, y: 8, width: 1264, height: 300 }, { x: 8, y: 316, width: 1264, height: 300 }] }), pass({ type: "overflow", scrollWidth: 1280, clientWidth: 1280, inside: [{ x: 8, y: 8, width: 440, height: 300 }, { x: 464, y: 8, width: 808, height: 300 }] })),
  ].map((entry) => ({ ...entry, ...(over[entry.id] ?? {}) })),
});
const agreeing = (claimId: string, checkIds: string[]): PageMeasureReviewVerdict[] => Array.from({ length: policy.review.reviewsRequired }, (_, index) => ({ claimId, checkIds, status: "reviewed", verdict: "agrees", reviewerId: `reviewer-${String(index)}`, policyId: policy.id }));
const reviews = [...agreeing("1", ["pm1"]), ...agreeing("1.2", ["pm2"]), ...agreeing("1.3", ["pm3"])];
const proofOf = (run: ReturnType<typeof bv06Run>, checks: readonly PageMeasureCheck[] = BV06) => new Map(pageMeasureProofOf({ checks, claims: CLAIMS, run, reviews, notReviewers: [], policy }).map((verdict) => [verdict.claimId, verdict]));

describe("2. the proof rule on a container locator", () => {
  // The positive path: BV-06's panels measured on the old page (stacked) and the change (side by side): Proven through the same rule as any other measure.
  it("BV-06 measured on both sides: the order and the width read Proven; the fit and cover, true on both sides, read passes without the change", () => {
    const proof = proofOf(bv06Run());
    expect(proof.get("1")).toMatchObject({ result: "proven", reason: "failed_before_passes_now" });
    expect(proof.get("1.2")).toMatchObject({ result: "proven" });
    expect(proof.get("1.3")).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  });

  // Kills: an ambiguous anchor read as anything but "couldn't check" with its own reason; and (the stricter part) a fault on the OLD side riding to Proven on another assertion that failed before.
  it("an ambiguous anchor on either side is never Proven, even beside another assertion that failed before, and says why", () => {
    for (const where of ["before", "after"] as const) {
      const proof = proofOf(bv06Run({ "pm1.2": { [where]: cnc("anchor_ambiguous") } }));
      expect(proof.get("1"), where).toMatchObject({ result: "could_not_check", reason: "container_anchor_ambiguous", detail: "anchor_ambiguous" });
    }
  });

  // Kills: a missing container read as a pass, as a failure, or as Proven through the other witness.
  it("no container around the anchor, on either side, is never Proven and says why", () => {
    for (const where of ["before", "after"] as const) {
      const proof = proofOf(bv06Run({ "pm2.1": { [where]: cnc("no_container") } }));
      expect(proof.get("1.2"), where).toMatchObject({ result: "could_not_check", reason: "container_not_found", detail: "no_container" });
    }
    // Both faults: the ambiguous one is named first (deterministic).
    expect(proofOf(bv06Run({ "pm1.1": { before: cnc("no_container") }, "pm1.2": { after: cnc("anchor_ambiguous") } })).get("1")).toMatchObject({ reason: "container_anchor_ambiguous" });
  });

  // Kills: a container fault hiding a real failure on the change (Failed must win).
  it("a change that fails is still Failed, whatever else could not be read", () => {
    const proof = proofOf(bv06Run({ "pm1.1": { after: fail(boxes(stacked.method, stacked.ingredients)) }, "pm1.2": { before: cnc("no_container") } }));
    expect(proof.get("1")).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });

  // Kills: the words missing (a Record would not compile, but a word that reads Proven or a generic line would).
  it("its words say Couldn't check and why", () => {
    expect(PAGE_MEASURE_PROOF_WORDS.container_anchor_ambiguous).toMatch(/^Couldn't check: .*more than one element matched/u);
    expect(PAGE_MEASURE_PROOF_WORDS.container_not_found).toMatch(/^Couldn't check: .*no section surrounds it/u);
  });
});

describe("3. the words of a container locator", () => {
  it("the plan card says what the section is around, with the anchor's own match rule", () => {
    expect(pageMeasureLocatorWords(method)).toBe('the section around heading "Method" (exact text)');
    expect(pageMeasureLocatorWords({ containerOf: { role: "heading", name: "Steps" } })).toBe('the section around heading "Steps"');
  });

  it("the facts line names it and its faults, with no page text", () => {
    const line = pageMeasureFactsLine(BV06[1]!.expect[0]!, outcome("pm2.1", cnc("no_container"), cnc("anchor_ambiguous")), policy);
    expect(line).toContain('Section around the "Ingredients" heading position');
    expect(line).toContain("no section around it");
    expect(line).toContain("more than one element to start from");
  });
});

describe("4. the planner's flat wire form", () => {
  const wirePlan = (locator: Record<string, unknown>) => ({
    schemaVersion: 1, title: "Side by side", why: [{ text: "Asked.", author: "owner" }], claims: [{ id: "1", text: "Method sits right of Ingredients" }], notChanging: ["None"], risks: ["None"], decisions: [],
    pageMeasures: [{ id: "pm1", proves: ["1"], route: "/recipes/7", expect: [{ kind: "layout", by: locator, op: "rightOf", other: { role: "heading", name: "Ingredients", exact: true, container: true } }] }],
  });
  const measuresOf = (wire: unknown) => (planFromWire(wire) as { pageMeasures?: unknown }).pageMeasures;

  // Kills: `container: true` dropped (the measure would silently look at the heading, a looser test), or not wrapped as { containerOf }.
  it("container: true is the section around the element the other members name", () => {
    const measures = measuresOf(wirePlan({ role: "heading", name: "Method", exact: true, container: true }));
    expect(measures).toEqual([{ id: "pm1", proves: ["1"], route: "/recipes/7", expect: [{ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } }] }]);
    expect(PageMeasureChecksSchema.safeParse(measures).success).toBe(true);
  });

  it("container: false (or none) is the element itself", () => {
    const measures = measuresOf(wirePlan({ role: "heading", name: "Method", container: false })) as PageMeasureCheck[];
    expect(measures[0]!.expect[0]).toMatchObject({ by: { role: "heading", name: "Method" } });
  });

  // Kills: an odd value of the switch dropped without a word (it must reach the reader, which refuses it).
  it("any other value of container is kept for the reader to refuse", () => {
    const measures = measuresOf(wirePlan({ role: "heading", name: "Method", container: "yes" }));
    expect(PageMeasureChecksSchema.safeParse(measures).success).toBe(false);
  });
});

// ---- 5. an older worker with this broker

const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/recipes/7", files: ["src/**"] }], mask: [] } as never;
const OLD_WORKER = [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE];
const NEW_WORKER = [...OLD_WORKER, PAGE_MEASURE_CONTAINERS_FEATURE];
const storedStep = (checks: PageMeasureCheck[]): Record<string, unknown> => ({ workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE, ...pageMeasuresMember(RECIPE, { pageMeasures: checks } as never) });
/** What the dispatcher sends: a copy of the stored payload, stripped for the worker, in the dispatcher's order. */
function sent(stored: Record<string, unknown>, features: readonly string[]): { payload: Record<string, unknown>; log: string[] } {
  const payload = { ...stored };
  const log: string[] = [];
  withoutUnsupportedContainerLocators(payload, features, (entry) => log.push(entry.event));
  withoutUnsupportedPageMeasures(payload, features, (entry) => log.push(entry.event));
  return { payload, log };
}
const invocationOf = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({
  protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32),
  payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Check it.", ...payload },
});
/** Every locator an older worker's strict parse reads: each must be of its union (the anchor union). */
const everyLocator = (value: unknown, out: unknown[] = []): unknown[] => {
  if (Array.isArray(value)) { for (const item of value) everyLocator(item, out); return out; }
  if (typeof value !== "object" || value === null) return out;
  const record = value as Record<string, unknown>;
  if ("containerOf" in record || ("role" in record && "name" in record) || ("text" in record && !("kind" in record))) out.push(record);
  for (const [key, item] of Object.entries(record)) if (key !== "containerOf") everyLocator(item, out);
  return out;
};

describe("5. an older worker with this broker", () => {
  const stored = storedStep([...BV06, plain]);
  const before = structuredClone(stored);

  // Kills: the strip missing (an older worker's strict parse refuses the whole field, and the run loses every measure and its pictures).
  it("is sent only the checks with no container, each locator of the older union, and the real invocation parse takes it", () => {
    const { payload, log } = sent(stored, OLD_WORKER);
    expect((payload["browserEvidencePageMeasures"] as PageMeasureCheck[]).map((check) => check.id)).toEqual(["pm4"]);
    expect(payload["browserEvidenceStatePictures"]).toBe(true);
    for (const locator of everyLocator(payload["browserEvidencePageMeasures"])) expect(PageMeasureAnchorSchema.safeParse(locator).success, JSON.stringify(locator)).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("containerOf");
    expect(invocationOf(payload).success).toBe(true);
    expect(log).toEqual(["browser_evidence_measure_containers_dropped_unsupported_worker"]);
  });

  // Kills: the strip mutating the stored step (the run's digest is the stored one's: a mutated store would bind the run to other checks).
  it("leaves the stored step whole, so the run is bound to the plan's own digest", () => {
    sent(stored, OLD_WORKER);
    expect(stored).toEqual(before);
    expect(pageMeasuresDigestOfDispatch(stored)).toBe(pageMeasuresDigestOf([...BV06, plain]));
  });

  // Kills: a new worker stripped too (the locator never reaches the worker that can resolve it).
  it("a worker that lists the feature is sent every check", () => {
    const { payload, log } = sent(stored, NEW_WORKER);
    expect(payload).toEqual(stored);
    expect(log).toEqual([]);
    expect(invocationOf(payload).success).toBe(true);
  });

  // Kills: a plan of only container checks leaving an empty array (the contract refuses an empty list) or the state pictures alone.
  it("with no check left, the measure members go as for a worker without measures", () => {
    const { payload } = sent(storedStep(BV06), OLD_WORKER);
    expect(payload).not.toHaveProperty("browserEvidencePageMeasures");
    expect(payload).not.toHaveProperty("browserEvidenceStatePictures");
    expect(invocationOf(payload).success).toBe(true);
  });

  // Kills: the signed-in measure checks left out of the strip (the same strict parse refuses them).
  it("drops a signed-in measure check that names a container, keeping the rest and their claims", () => {
    const sm = (id: string, role: "admin" | "member", by: unknown, kind: "visible" | "hidden", proves: string) => ({ id, role, proves: [proves], route: "/settings", expect: [{ kind, by }] });
    const signedIn = { schemaVersion: "signed-in-dispatch/v1", checks: [{ id: "sc1", proves: ["9"], role: "admin", route: "/x", expect: [{ kind: "visible", by: { text: "X" } }] }], measures: [sm("sm1", "admin", method, "visible", "5"), sm("sm2", "admin", { text: "Y" }, "visible", "6")], claims: [{ claimId: "5", text: "a" }, { claimId: "6", text: "b" }, { claimId: "9", text: "c" }] };
    const payload: Record<string, unknown> = { browserEvidenceSignedIn: signedIn };
    withoutUnsupportedContainerLocators(payload, OLD_WORKER, () => undefined);
    const kept = payload["browserEvidenceSignedIn"] as typeof signedIn;
    expect(kept.measures.map((check) => check.id)).toEqual(["sm2"]);
    expect(kept.claims.map((claim) => claim.claimId)).toEqual(["6", "9"]);
    expect(signedIn.measures).toHaveLength(2);
    const only: Record<string, unknown> = { browserEvidenceSignedIn: { ...signedIn, checks: undefined, measures: [signedIn.measures[0]] } };
    withoutUnsupportedContainerLocators(only, OLD_WORKER, () => undefined);
    expect(only).not.toHaveProperty("browserEvidenceSignedIn");
  });

  // Honesty: what the older worker measured is judged as usual; the dropped checks have no outcome and their requirements read "Couldn't check", never Proven.
  it("the dropped checks' requirements read Couldn't check; the kept check is judged as usual", () => {
    const run = { schemaVersion: "page-measure-run/v1" as const, policyId: policy.id, outcomes: [outcome("pm4.1", fail({ type: "absent", what: "element" }), pass({ type: "flag", value: true }))] };
    const proof = new Map(pageMeasureProofOf({ checks: [...BV06, plain], claims: CLAIMS, run, reviews: [...reviews, ...agreeing("2", ["pm4"])], notReviewers: [], policy }).map((verdict) => [verdict.claimId, verdict]));
    for (const claimId of ["1", "1.2", "1.3"]) expect(proof.get(claimId), claimId).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(proof.get("2")).toMatchObject({ result: "proven" });
  });
});

// ---- 6. the guidance

describe("6. the planner and the plan check are told of the container locator together, and only where it runs", () => {
  const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, pageMeasures: true, appPages: ["/recipes/7"] });
  const critic = planCritiquePrompt({ plan: "Plan: measure the Method section.", request: "Put Method to the right of Ingredients" });

  it("the planner asked for measure checks is offered it, with the flat form, the one-match rule and the Not proven fallback", () => {
    expect(asked).toContain(PAGE_MEASURE_CONTAINERS_GUIDANCE);
    expect(asksForPageMeasureContainers(asked)).toBe(true);
    for (const words of ['{ "containerOf": { "role": "heading"', '"container": true', "the section that ONE shown heading heads", "no other shown heading in that element has the same level or a higher one", "a header or footer is never it", "a plain <div> panel is not one", "reads Not proven"]) expect(PAGE_MEASURE_CONTAINERS_GUIDANCE).toContain(words);
  });

  it("the plan check is told of it right after its measure rule", () => {
    expect(critic).toContain(`${MEASURE_LOCATOR_RULE}\n\n${MEASURE_CONTAINER_RULE}`);
    expect(MEASURE_CONTAINER_RULE).toContain("such a panel CAN be measured on today's code");
    expect(MEASURE_CONTAINER_RULE).toContain("Report as blocking, about that check, a containerOf whose heading could match more than one shown element, or that heads no such element on today's code");
  });

  // Kills: the delivery leaving the locator in a prompt for a worker that cannot resolve it (its strict plan parser would refuse the plan).
  it("for a worker without the feature both are taken out, and nothing else changes", () => {
    const planner = withoutPageMeasureContainersText(asked);
    expect(planner).not.toContain(PAGE_MEASURE_CONTAINERS_GUIDANCE);
    expect(planner).not.toContain("containerOf");
    expect(planner).toContain(PAGE_MEASURES_GUIDANCE);
    expect(asksForPageMeasures(planner)).toBe(true);
    expect(planner).toBe(asked.replace(`\n- ${PAGE_MEASURE_CONTAINERS_GUIDANCE}`, ""));
    const check = withoutPageMeasureContainersText(critic);
    expect(check).not.toContain("containerOf");
    expect(check).toContain(MEASURE_LOCATOR_RULE);
    expect(asksForPageMeasureContainers(check)).toBe(false);
    // Taking the measure checks out takes the container locator with them.
    expect(withoutPageMeasuresText(asked)).not.toContain("containerOf");
  });

  it("a planner never asked for measure checks is never offered it", () => {
    const plainPrompt = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, appPages: ["/recipes/7"] });
    expect(plainPrompt).not.toContain("containerOf");
    expect(withoutPageMeasureContainersText(plainPrompt)).toBe(plainPrompt);
  });

  it("the measure review's element rule says what a container locator looks at (rule numbers unchanged)", () => {
    expect(PAGE_REVIEW_RULES).toHaveLength(7);
    expect(PAGE_REVIEW_RULES[0]).toMatch(/^1\. element: .*`containerOf` means the section, .* that its one heading heads/u);
  });
});

describe("6b. the plan check's rule can always be met", () => {
  // Kills: the impossible escape kept ("say how the old layout is measured", which no schema could express).
  it("no longer asks the plan to say in proofInWords how the old layout is measured", () => {
    for (const text of [MEASURE_LOCATOR_RULE, MEASURE_CONTAINER_RULE, PLAN_REVISION_REQUEST, PAGE_MEASURES_GUIDANCE]) expect(text).not.toContain("how the old layout is measured");
  });

  // Kills: a looser measure left blocking with no way out the planner can take.
  it("a looser measure is blocking, and the point says how to meet it: a locator that reaches the panel today, or remove the measure", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("It is a looser test, and blocking, when the smaller element could pass while the section or panel itself fails the requirement");
    expect(MEASURE_LOCATOR_RULE).toContain("say in that point to measure the section or panel with a locator that reaches it on today's code, or, when none does, to remove that measure");
  });

  // Kills: the change-only name asked for again (BV-06 v2's trap).
  it("never asks for a role or name only the change adds", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("Never ask the plan to measure a section, panel, region or any other element by a role or accessible name that only the change adds");
  });

  // Kills: the interim fallback missing (no locator reaches the panel today: the check must note it and accept the plan, never block on an impossible ask).
  it("when nothing reaches the panel today, it is a note, the requirement reads Not proven, and a plan without that measure is accepted", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("When no locator the plan can write reaches the section or panel on today's code");
    expect(MEASURE_LOCATOR_RULE).toContain('do not block for it: report one point of severity "note"');
    expect(MEASURE_LOCATOR_RULE).toContain("so it will read Not proven, and accept a plan that leaves that requirement without a measure");
  });

  // No loosening: what was blocking stays blocking.
  it("a measure that does not test the requirement is still blocking", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("Still report as blocking, about that check, a measure that does not test what the requirement asks");
    for (const words of ["a different property or a looser test", "the wrong screen size for a phone or tablet requirement", "an element the requirement is not about", "would already pass on today's code"]) expect(MEASURE_LOCATOR_RULE).toContain(words);
    expect(PLAN_REVISION_REQUEST).toContain("A point that says a measure does not test what its requirement asks is still blocking: change that measure so it does, or remove it.");
    // LOC review: the plan check no longer ASKS for a name only the change adds, and it still BLOCKS a measure that uses one (BV-06 plan v2's p4): such a check cannot be measured on today's code.
    expect(MEASURE_LOCATOR_RULE).toContain("a locator that names a role or accessible name only the change adds (for a requirement that does not ask to add it: it cannot be measured on today's code)");
  });

  // BV-06 p3 as the plan check wrote it, given back to the planner: the request tells it what it can do.
  it("the planner who gets BV-06's p3 is told to measure the panel as it exists today, or remove that measure and leave it Not proven", () => {
    const given = `${PLAN_REVISION_REQUEST}\n\n${planCriticBlock([{ id: "p3", severity: "blocking", text: "Measure the sections themselves, since the sections have no accessible name today.", claimId: "1.2" }])}`;
    expect(given).toContain("is answered by measuring the thing as it exists today, with a locator the measure guidance above offers");
    expect(given).toContain("when none reaches it on today's code, remove that measure, leave the requirement to the pictures (it reads Not proven) and say so in its `proofInWords`");
    expect(given.indexOf("measuring the thing as it exists today")).toBeLessThan(given.indexOf("sections themselves"));
  });

  it("the planner's own guidance says the same: no locator today, no measure, Not proven", () => {
    expect(PAGE_MEASURES_GUIDANCE).toContain("When no locator you can write finds that thing on the code as it is today");
    expect(PAGE_MEASURES_GUIDANCE).toContain("write no measure check for that requirement: leave it to the pictures (it reads Not proven)");
  });
});
