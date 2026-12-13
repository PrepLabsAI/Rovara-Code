// ONE-PROOF-PATH-DESIGN-1213, step P0, section 4.1: the guard test that comes first. Every kind of check a plan can hold, in every mode a task runs in, is either CARRIED to where it is judged, or REPORTED ("couldn't
// check", with a reason the broker writes), and never silently dropped. Today some are dropped; those are in KNOWN_DROPS below. The list may only SHRINK: a drop that is not in it fails the test (a new gap), and an entry
// that is no longer a drop fails the test too (remove it from the list: the fix is real). Each later step of the design deletes its rows; P5 deletes the list.
//
// What is measured, and where (so the test says what it does not cover):
//   - Page checks and signed-in checks: the REAL `browserEvidencePart` and `browserNotRunOf` (the dispatch member and the reason the keeper writes), with fake seams.
//   - AI behaviour (prompt) checks: the REAL `promptChecksPart` (CHECKS dispatch); whether the coding dispatch calls it is read from the builder's own source (`startImplementation` / `startChecksRerun` in start.ts).
//   - Command checks: the REAL `selectedCheckCommands` (what both builders send as `readiness`).
//   - Scenarios and the baseline scan: read from the builders' source (they ride the e2e round the CHECKS builder admits, and the baseline request the coding builder makes).
//   - Static (file-read) checks: judged by the broker from the saved diff at proof time, in no run: carried in every mode.
//   Not covered until P1 (the pack's ledger exists): the worker side ("clean round available / not available", fake runners, reading the pack). The dimension used instead is the dispatch's WORLD: which seams exist (a saved
//   recipe, evidence capture, an app that starts, the AI source). P1 turns the "reported" half of this test into a read of the ledger.
//
// Modes and the dispatch each one is: coding run end, builder's extra turn and the coding stage's own self-check ride the IMPLEMENT dispatch (`startImplementation`); the checks run, a retry and an automatic fix's rerun ride
// the CHECKS dispatch (`startChecksRerun`).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalPlanJson, workflowSelectedChecks, type PlanDocument, type WorkflowCheckPolicy } from "@agentx/contracts";
import { browserEvidencePart, browserNotRunOf } from "../../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { promptChecksPart } from "../../../packages/broker/src/core/build-step/prompt-checks-part.js";
import { selectedCheckCommands } from "../../../packages/broker/src/core/build-step/prompts.js";
import { signedInAppOf } from "../../../packages/broker/src/core/proof/signed-in-app.js";
import { planDocument } from "../../support/plan-documents.js";

export const CHECK_KINDS = ["verified_command", "planner_command", "static_reader", "page_check", "signed_in_check", "scenario", "prompt_check", "baseline_scan"] as const;
export const RUN_MODES = ["coding_run", "extra_turn", "checks_run", "retry", "autofix"] as const;
export const WORLDS = ["ready", "no_recipe_reason_known", "no_recipe_silent", "recipe_needs_sign_in", "capture_off", "no_ai_source"] as const;
type Kind = (typeof CHECK_KINDS)[number];
type Mode = (typeof RUN_MODES)[number];
type World = (typeof WORLDS)[number];
type Builder = "IMPLEMENT" | "CHECKS";
type Outcome = "carried" | "reported" | "dropped";

const BUILDER_OF: Readonly<Record<Mode, Builder>> = { coding_run: "IMPLEMENT", extra_turn: "IMPLEMENT", checks_run: "CHECKS", retry: "CHECKS", autofix: "CHECKS" };

/**
 * Today's drops, one row per (kind, dispatch, world): every mode that rides that dispatch is dropped in that world. THIS LIST MAY ONLY SHRINK. Adding a row fails (`KNOWN_DROP_CEILING`, and the exact-match test); the step
 * named in `until` deletes the row.
 */
export const KNOWN_DROPS: ReadonlyArray<{ kind: Kind; builder: Builder; world: World; why: string; until: string }> = [
  // Signed-in checks are sent to a CHECKS run only (browser-evidence-part.ts `signedInMember`: `mode !== "CHECKS"` returns {}). A coding run reads "nothing sent" unless the project has no recipe AND a reason is known.
  { kind: "signed_in_check", builder: "IMPLEMENT", world: "ready", why: "signedInMember returns {} unless the mode is CHECKS; no reason is kept", until: "P5" },
  { kind: "signed_in_check", builder: "IMPLEMENT", world: "no_ai_source", why: "signedInMember returns {} unless the mode is CHECKS; no reason is kept", until: "P5" },
  { kind: "signed_in_check", builder: "IMPLEMENT", world: "recipe_needs_sign_in", why: "a recipe with a sign-in is no recipe in a coding run; nothing sent, and no reason is asked for a recipe that exists", until: "P5" },
  { kind: "signed_in_check", builder: "IMPLEMENT", world: "capture_off", why: "keepEvidence is not wired: payload {} and browserNotRunOf returns undefined", until: "P1" },
  { kind: "signed_in_check", builder: "IMPLEMENT", world: "no_recipe_silent", why: "no recipe and no couldntCheck reason: nothing sent and nothing kept", until: "P1" },
  // A CHECKS run with no recipe, or a recipe that needs a sign-in, or capture off: the member is skipped and (where a recipe was sent) the reason is never asked.
  { kind: "signed_in_check", builder: "CHECKS", world: "recipe_needs_sign_in", why: "signedInMember: recipe.signIn !== undefined returns {}; the recipe was sent, so no not-run reason is asked", until: "P4" },
  { kind: "signed_in_check", builder: "CHECKS", world: "capture_off", why: "keepEvidence is not wired: signedInMember is skipped and no reason is kept", until: "P1" },
  { kind: "signed_in_check", builder: "CHECKS", world: "no_recipe_silent", why: "no recipe and no couldntCheck reason: nothing sent and nothing kept", until: "P1" },
  { kind: "page_check", builder: "IMPLEMENT", world: "recipe_needs_sign_in", why: "a recipe with a sign-in is no recipe in a coding run; nothing sent, and no reason is asked for a recipe that exists", until: "P5" },
  { kind: "page_check", builder: "IMPLEMENT", world: "capture_off", why: "keepEvidence is not wired: payload {} and browserNotRunOf returns undefined (run-task.ts `evidenceCapture` guards the worker side too)", until: "P1" },
  { kind: "page_check", builder: "IMPLEMENT", world: "no_recipe_silent", why: "no recipe and no couldntCheck reason: pageChecksMember sends nothing and nothing is kept", until: "P1" },
  { kind: "page_check", builder: "CHECKS", world: "recipe_needs_sign_in", why: "pageChecksMember: recipe.signIn !== undefined sends no page checks; the recipe was sent, so no not-run reason is asked", until: "P4" },
  { kind: "page_check", builder: "CHECKS", world: "capture_off", why: "keepEvidence is not wired: no capture flag, no member, no reason", until: "P1" },
  { kind: "page_check", builder: "CHECKS", world: "no_recipe_silent", why: "no recipe and no couldntCheck reason: pageChecksMember sends nothing and nothing is kept", until: "P1" },
  // The coding dispatch never calls promptChecksPart (only startChecksRerun does) and keeps no reason either.
  ...WORLDS.map((world) => ({ kind: "prompt_check" as const, builder: "IMPLEMENT" as const, world, why: "startImplementation does not call promptChecksPart; AI behaviour checks ride a CHECKS dispatch only", until: "P5" })),
  // Scenarios run in the e2e round the CHECKS builder admits (`workflow.e2e.required`); the coding dispatch carries none.
  ...WORLDS.map((world) => ({ kind: "scenario" as const, builder: "IMPLEMENT" as const, world, why: "scenarios run in the e2e round of a CHECKS stage; the coding dispatch carries none", until: "P5" })),
];
/** The size of the list on 12-13. A bigger list fails here; a smaller one is the point (lower this number in the same change that deletes a row). */
export const KNOWN_DROP_CEILING = 26;

// ---------- the worlds ----------
const RECIPE = { startCommand: "npm run start", port: 4317, routes: [], mask: [] } as never;
const RECIPE_WITH_SIGN_IN = { ...(RECIPE as object), signIn: { kind: "form" } } as never;
const PROFILE = { units: [{ path: ".", language: ["typescript"], app: { state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] },
  auth: { library: "jsonwebtoken", stack: "express", sessionKind: "jwt", secretEnv: "SESSION_SECRET", env: [], signUp: false, repoLogin: [], confirmed: false } } }] } as never;
const PAGE_CHECK = { id: "pc1", proves: ["1"], route: "/orders", expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }] } as const;
const SIGNED_IN_CHECK = { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }] } as const;
const PROMPT_CHECK = { id: "ai1", role: "proves", proves: ["1"], input: "My order is late", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }] } as const;
/** A plan that holds one of every kind the plan itself can carry. */
const PLAN: PlanDocument = planDocument({
  claims: [{ id: "1", text: "Admins see an Export CSV button on the orders page." }, { id: "2", text: "The agent offers a refund when an order is late." }],
  pageChecks: [PAGE_CHECK as never], signedInChecks: [SIGNED_IN_CHECK as never], promptChecks: [PROMPT_CHECK as never], promptRunner: { command: ["python3", "rovara/prompt_runner.py"] },
});

function approvedWith(approved: PlanDocument) {
  const text = canonicalPlanJson(approved);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: "2026-12-13T10:00:00.000Z", format: "structured" };
  const decision = { requestId: "r", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: "2026-12-13T10:00:00.000Z" };
  return { workflow: { artifacts: [artifact], decisions: [decision] } as never, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
}

const task = { taskId: "t1", companyId: "co", ownerKey: "o", workspaceId: "w", project: "p" } as never;
const accessGranted = { row: "vertex" as const, runsOn: "Vertex AI", hold: { company: "co", project: "p", selection: `plan:${"d".repeat(64)}`, inputsDigest: "d".repeat(64), maxCalls: 400, maxCostMicros: 4_000_000 }, judges: [] };

/** What the dispatch of `builder` carries for each browser kind in `world`, and whether a reason is kept when it carries none. */
async function browserProbe(builder: Builder, world: World): Promise<Record<"page_check" | "signed_in_check", Outcome>> {
  const { workflow, artifacts } = approvedWith(PLAN);
  const recipe = world === "ready" || world === "capture_off" || world === "no_ai_source" ? RECIPE : world === "recipe_needs_sign_in" ? RECIPE_WITH_SIGN_IN : undefined;
  const deps = {
    ...(world === "capture_off" ? {} : { keepEvidence: (async () => undefined) as never }),
    artifacts: artifacts as never,
    browserEvidence: { recipe: async () => recipe, linesOf: async () => [], signedInApp: async () => signedInAppOf(PROFILE),
      ...(world === "no_recipe_reason_known" ? { couldntCheck: async () => "app_not_started" as const } : {}) },
  };
  const part = await browserEvidencePart(deps, task, builder, workflow);
  const reason = await browserNotRunOf(deps, task, workflow, { dispatch: { payload: part.payload } });
  const outcomeOf = (carried: boolean): Outcome => (carried ? "carried" : reason !== undefined ? "reported" : "dropped");
  return { page_check: outcomeOf(part.payload.browserEvidencePageChecks !== undefined), signed_in_check: outcomeOf(part.payload.browserEvidenceSignedIn !== undefined) };
}

async function promptProbe(builder: Builder, world: World): Promise<Outcome> {
  // The coding dispatch's own source is the only way to know it never asks: read it, do not assume it.
  if (!builderSource(builder).includes("promptChecksPart(")) return "dropped";
  const { workflow, artifacts } = approvedWith(PLAN);
  const deps = { artifacts: artifacts as never, companyId: "co", store: { query: async () => ({ items: [] }), get: async () => undefined } as never,
    ...(world === "no_ai_source" ? {} : { promptChecksAccess: (async () => accessGranted) as never }) };
  const sent = await promptChecksPart(deps, task, workflow);
  if (sent === undefined) return "dropped";
  return sent.mode === "run" && sent.notRun !== undefined ? "reported" : sent.mode === "run" ? "carried" : "dropped";
}

// ---------- the builders' own source ----------
const START_SOURCE = readFileSync(new URL("../../../packages/broker/src/core/build-step/start.ts", import.meta.url), "utf8");
function builderSource(builder: Builder): string {
  const name = builder === "IMPLEMENT" ? "startImplementation" : "startChecksRerun";
  const from = START_SOURCE.indexOf(`export async function ${name}(`);
  expect(from, `${name} is in start.ts`).toBeGreaterThan(-1);
  const next = START_SOURCE.indexOf("\nexport async function ", from + 10);
  const afterwards = START_SOURCE.indexOf("\nasync function ", from + 10);
  const ends = [next, afterwards].filter((index) => index > -1);
  return START_SOURCE.slice(from, ends.length === 0 ? undefined : Math.min(...ends));
}

function commandProbe(kind: "verified_command" | "planner_command"): Outcome {
  const command = (executable: string) => ({ cwd: "repo/demo", executable, args: ["test"], timeoutSeconds: 60 });
  const policy: WorkflowCheckPolicy = kind === "verified_command"
    ? { required: [{ id: "unit", label: "Unit", kind: "test", command: command("npm") }], optional: [], selectedOptionalIds: [], proposed: [] } as never
    : { required: [], optional: [], selectedOptionalIds: [], proposed: [{ id: "proposed-1", label: "Planner", kind: "test", command: command("pytest") }], selectedProposedIds: ["proposed-1"] } as never;
  expect(workflowSelectedChecks(policy)).toHaveLength(1);
  return (selectedCheckCommands({ checkPolicy: policy }).readiness?.length ?? 0) === 1 ? "carried" : "dropped";
}

/** The outcome of one (kind, builder, world) cell. */
async function probe(kind: Kind, builder: Builder, world: World): Promise<Outcome> {
  switch (kind) {
    case "verified_command":
    case "planner_command": return commandProbe(kind);
    case "static_reader": return "carried"; // judged by the broker from the saved diff at proof time; no run is needed
    case "page_check":
    case "signed_in_check": return (await browserProbe(builder, world))[kind];
    case "prompt_check": return promptProbe(builder, world);
    case "scenario": return builder === "CHECKS" && builderSource("CHECKS").includes("applicationE2E.rounds.retry") ? "carried" : "dropped";
    case "baseline_scan": return builder === "IMPLEMENT" ? (builderSource("IMPLEMENT").includes("requestImplementationBaseline(") ? "carried" : "dropped")
      : (readFileSync(new URL("../../../packages/broker/src/core/e2e/application-rounds.ts", import.meta.url), "utf8").includes("Baseline") ? "carried" : "dropped");
  }
}

const cellId = (kind: Kind, builder: Builder, world: World): string => `${kind} | ${builder} | ${world}`;

describe("check kind x run mode matrix (ONE-PROOF-PATH-DESIGN-1213 section 4.1)", () => {
  it("every check kind in every run mode and world is carried, reported, or a KNOWN drop; the known-drop list only shrinks", async () => {
    const dropped = new Set<string>();
    const cells: Array<{ id: string; mode: Mode; outcome: Outcome }> = [];
    for (const kind of CHECK_KINDS) for (const builder of ["IMPLEMENT", "CHECKS"] as const) for (const world of WORLDS) {
      const outcome = await probe(kind, builder, world);
      if (outcome === "dropped") dropped.add(cellId(kind, builder, world));
      for (const mode of RUN_MODES.filter((candidate) => BUILDER_OF[candidate] === builder)) cells.push({ id: `${cellId(kind, builder, world)} | ${mode}`, mode, outcome });
    }
    // The matrix is complete: every kind x mode x world was asked.
    expect(cells).toHaveLength(CHECK_KINDS.length * RUN_MODES.length * WORLDS.length);
    const known = new Set(KNOWN_DROPS.map((drop) => cellId(drop.kind, drop.builder, drop.world)));
    expect(known.size, "no duplicate row in KNOWN_DROPS").toBe(KNOWN_DROPS.length);
    const unexpected = [...dropped].filter((id) => !known.has(id));
    const fixed = [...known].filter((id) => !dropped.has(id));
    expect(unexpected, "a check is silently dropped and is not in KNOWN_DROPS: carry it, or report why it did not run (never add to the list)").toEqual([]);
    expect(fixed, "a known drop is carried or reported now: delete its row from KNOWN_DROPS and lower KNOWN_DROP_CEILING").toEqual([]);
  });

  it("the known-drop list is never longer than its ceiling, and every row names the step that removes it", () => {
    expect(KNOWN_DROPS.length).toBeLessThanOrEqual(KNOWN_DROP_CEILING);
    for (const drop of KNOWN_DROPS) expect(drop.until, cellId(drop.kind, drop.builder, drop.world)).toMatch(/^P[1-7]$/u);
  });

  it("keeps the dimensions it promises: five run modes, eight check kinds, and each mode on the dispatch the design names", () => {
    expect([...RUN_MODES]).toEqual(["coding_run", "extra_turn", "checks_run", "retry", "autofix"]);
    expect(CHECK_KINDS).toHaveLength(8);
    expect(BUILDER_OF).toEqual({ coding_run: "IMPLEMENT", extra_turn: "IMPLEMENT", checks_run: "CHECKS", retry: "CHECKS", autofix: "CHECKS" });
  });

  it("the probes can tell carried from dropped: a plan with a page check in a ready world is carried, with the capture off it is not", async () => {
    expect((await browserProbe("CHECKS", "ready")).page_check).toBe("carried");
    expect((await browserProbe("CHECKS", "capture_off")).page_check).toBe("dropped");
    expect((await browserProbe("CHECKS", "no_recipe_reason_known")).page_check).toBe("reported");
    expect(await promptProbe("CHECKS", "no_ai_source")).toBe("reported");
    expect(await promptProbe("CHECKS", "ready")).toBe("carried");
  });
});
