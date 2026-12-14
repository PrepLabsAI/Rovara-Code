import { describe, expect, it } from "vitest";
import {
  EMPTY_PROOF, ModelRegisterEntrySchema, ModelRegisterSchema, ProjectProfileSchema, ProofSummarySchema, STOP_CODES, STOP_CODE_GROUPS, STOP_GROUP_FIXERS, StopError, TASK_VIEW_TITLE_MAX, TaskViewSchema,
  TypedStopSchema, WAIT_CODES, listOf, missingCapabilities, modelOfferedFor, parseTaskView, proofLevelFor, shortText, stopGroupOf, taskStatusFor, type TaskStatusFacts, type TaskViewStatus,
} from "@agentx/contracts";
import { z } from "zod";

// ONE-PLAN 1210 contracts (PLAN.md Appendix A): the shapes every lane builds on, the precedence rule of section 5.3, and the tolerant reads of P2 and P4.

const action = { id: "plan.approve", label: "Approve plan", allowed: true };
const person = { id: "u_1", name: "Ana" };
const baseView = {
  id: "t_1", version: 3, project: { id: "p_1", name: "web" }, source: { kind: "slack", requestedBy: person }, asked: "fix the footer link", title: "Fix the footer link",
  stage: "plan", status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, action, secondary: [],
  wait: { code: "PLAN_APPROVAL" }, proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] },
  cost: { spentUsd: 0.4, limitUsd: 5 }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-10T20:00:00Z",
};

describe("taskStatusFor: the precedence of section 5.3, first match wins", () => {
  const facts = (over: Partial<TaskStatusFacts>): TaskStatusFacts => ({ ended: false, openStop: false, started: true, ...over });
  const rows: [string, TaskStatusFacts, TaskViewStatus][] = [
    ["ended beats everything", facts({ ended: true, openStop: true, openGate: { readerCanAct: true }, started: false }), "done"],
    ["an open stop beats a gate", facts({ openStop: true, openGate: { readerCanAct: true } }), "stopped"],
    ["an open stop on a task not started", facts({ openStop: true, started: false }), "stopped"],
    ["a gate this reader can act on", facts({ openGate: { readerCanAct: true } }), "needs_you"],
    ["the same gate for someone else", facts({ openGate: { readerCanAct: false } }), "waiting"],
    ["a gate beats not started", facts({ openGate: { readerCanAct: false }, started: false }), "waiting"],
    ["not started", facts({ started: false }), "queued"],
    ["started, nothing open", facts({}), "working"],
  ];
  it.each(rows)("%s", (_name, input, expected) => expect(taskStatusFor(input)).toBe(expected));
});

describe("TaskView: a tolerant read", () => {
  it("reads a whole view and keeps every field", () => {
    const view = parseTaskView(baseView);
    expect(view?.status).toBe("needs_you");
    expect(view?.action).toEqual(action);
    expect(view?.wait?.code).toBe("PLAN_APPROVAL");
    expect(view?.source.kind).toBe("slack");
  });

  it("ignores unknown fields and reads a source kind it does not know as unknown", () => {
    const view = parseTaskView({ ...baseView, newerField: { x: 1 }, source: { ...baseView.source, kind: "email" } });
    expect(view?.source.kind).toBe("unknown");
    expect(view?.status).toBe("needs_you");
  });

  it("keeps the action when the decoration is malformed or too long (P2)", () => {
    const view = parseTaskView({
      ...baseView, headline: "x".repeat(400), title: "y".repeat(400), cost: { spentUsd: "lots" }, wait: { code: "SOMETHING_NEW" }, proof: { level: "bogus" },
      prs: [{ repo: "web", url: "https://example.test/pr/1", number: 1, state: "open", checks: "pass" }, { repo: "" }], secondary: [action, { id: "Bad Id" }, action, action],
      proofHere: 7,
    });
    expect(view).toBeDefined();
    expect(view!.action).toEqual(action);
    expect([...view!.headline]).toHaveLength(140);
    expect(view!.headline.endsWith("…")).toBe(true);
    expect([...view!.title]).toHaveLength(TASK_VIEW_TITLE_MAX);
    expect(view!.cost).toBeUndefined();
    expect(view!.wait).toBeUndefined();
    expect(view!.proof).toEqual(EMPTY_PROOF);
    expect(view!.prs).toHaveLength(1);
    expect(view!.secondary).toHaveLength(3);
    expect(view!.proofHere).toBe("");
  });

  it("refuses a view whose core does not read (no status word)", () => {
    expect(parseTaskView({ ...baseView, status: "blocked" })).toBeUndefined();
    expect(TaskViewSchema.safeParse({ ...baseView, id: "" }).success).toBe(false);
  });
});

describe("typed stops and waits", () => {
  it("has the closed list of Appendix A.2, each code in one group with a fixer, and PLATFORM_ERROR as the only catch-all", () => {
    expect(STOP_CODES).toHaveLength(19);
    expect(new Set(STOP_CODES).size).toBe(STOP_CODES.length);
    expect(STOP_CODE_GROUPS.last_resort).toEqual(["PLATFORM_ERROR"]);
    for (const code of STOP_CODES) expect(STOP_GROUP_FIXERS[stopGroupOf(code)].length).toBeGreaterThan(0);
    expect(stopGroupOf("SECRET_MISSING")).toBe("setup");
    expect(stopGroupOf("RATE_LIMITED")).toBe("model");
    expect(WAIT_CODES).toContain("TASK_LIMIT_REACHED");
  });

  it("reads a stop tolerantly: an unknown code is PLATFORM_ERROR, the cause and the action stay", () => {
    const stop = TypedStopSchema.parse({ code: "FUTURE_CODE", params: "bad", cause: "c".repeat(500), fixer: "martian", action: { id: "step.retry", label: "Retry now", allowed: true }, extra: 1 });
    expect(stop.code).toBe("PLATFORM_ERROR");
    expect(stop.params).toEqual({});
    expect(stop.fixer).toBe("rovara");
    expect(stop.action.id).toBe("step.retry");
    expect([...stop.cause]).toHaveLength(300);
  });

  it("refuses a stop without an action: the action is always present", () => {
    expect(TypedStopSchema.safeParse({ code: "SECRET_MISSING", params: {}, cause: "A secret is missing.", fixer: "requester" }).success).toBe(false);
  });

  it("raises a StopError whose code and params are fixed at the source", () => {
    const error = new StopError("SECRET_MISSING", { name: "NPM_TOKEN" });
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("SECRET_MISSING");
    expect(Object.isFrozen(error.params)).toBe(true);
  });
});

describe("proof record", () => {
  it("derives the level from the requirements, never a false proven", () => {
    const pass = [{ result: "pass" as const }];
    expect(proofLevelFor([{ status: "proven" }, { status: "proven" }], pass)).toBe("proven");
    expect(proofLevelFor([{ status: "proven" }, { status: "not_checked" }], pass)).toBe("partly_proven");
    expect(proofLevelFor([{ status: "not_proven" }], pass)).toBe("not_proven");
    expect(proofLevelFor([], pass)).toBe("not_proven");
    expect(proofLevelFor([{ status: "not_checked" }], [{ result: "could_not_run" }])).toBe("could_not_run");
    expect(proofLevelFor([], [])).toBe("could_not_run");
  });

  it("links claims to evidence and keeps the not-checked list; a malformed item is dropped, not the proof", () => {
    const proof = ProofSummarySchema.parse({
      level: "partly_proven",
      requirements: [{ id: "r1", text: "Footer link works", status: "proven", evidence: [{ kind: "browser", label: "click", link: "https://example.test/e/1" }, { kind: "nope" }] }, { id: 5 }],
      checks: [{ name: "Unit tests", result: "pass", link: "https://example.test/c/1" }],
      pictures: [],
      notChecked: [{ what: "CI", why: "CI logs are not readable", fix: { id: "ci.connect", label: "Connect CI", allowed: false, whyNot: "Only an admin can connect CI." } }],
    });
    expect(proof.requirements).toHaveLength(1);
    expect(proof.requirements[0]!.evidence).toHaveLength(1);
    expect(proof.notChecked[0]!.fix?.allowed).toBe(false);
    expect(proof.candidate).toBeUndefined();
  });
});

describe("project profile", () => {
  it("reads capabilities per unit; a capability that does not read is left out, and missing ones list their gap", () => {
    const profile = ProjectProfileSchema.parse({
      projectId: "p_1", version: 2, updatedAt: "2026-12-10T20:00:00Z",
      units: [{
        path: ".", language: ["typescript"],
        read: { state: "verified", source: "scan", value: { rules: ["AGENTS.md"], canPush: true } },
        test: { state: "verified", source: "ci", value: { command: "npm test", tests: 120, minutes: 3, baselineRef: "s3://b/k" } },
        ci: { state: "missing", source: "ci", gap: { why: "CI logs are not readable", fix: { id: "ci.connect", label: "Connect CI", allowed: true } } },
        app: { state: "space" },
      }, { path: 7 }],
    });
    expect(profile.units).toHaveLength(1);
    const unit = profile.units[0]!;
    expect(unit.app).toBeUndefined();
    expect(unit.test?.value?.tests).toBe(120);
    expect(missingCapabilities(unit)).toEqual([{ name: "ci", gap: { why: "CI logs are not readable", fix: { id: "ci.connect", label: "Connect CI", allowed: true } } }]);
  });
});

describe("model register", () => {
  const entry = {
    provider: "anthropic", model: "claude-sonnet-5-5", friendlyName: "Sonnet 5.5",
    prices: { context: "flat", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, cacheReadUsdPerMillion: 0.3 },
    qualified: [{ step: "build", environment: "beta", runIds: ["m_1"], at: "2026-12-10T20:00:00Z" }],
    holds: [{ environment: "prod", reason: "Not qualified on prod yet", since: "2026-12-10T20:00:00Z" }],
  };

  it("is strict: money data refuses unknown fields and falling long-context rows", () => {
    expect(ModelRegisterEntrySchema.safeParse(entry).success).toBe(true);
    expect(ModelRegisterEntrySchema.safeParse({ ...entry, surprise: 1 }).success).toBe(false);
    const banded = { ...entry.prices, context: "banded", longContext: [{ aboveTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }, { aboveTokens: 100_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }] };
    expect(ModelRegisterEntrySchema.safeParse({ ...entry, prices: banded }).success).toBe(false);
    expect(ModelRegisterSchema.safeParse({ version: 1, updatedAt: "2026-12-10T20:00:00Z", entries: [entry, entry] }).success).toBe(false);
  });

  it("offers a model only where it is qualified for the step and not held", () => {
    const parsed = ModelRegisterEntrySchema.parse(entry);
    expect(modelOfferedFor(parsed, "beta", "build")).toBe(true);
    expect(modelOfferedFor(parsed, "beta", "plan")).toBe(false);
    expect(modelOfferedFor({ ...parsed, qualified: [...parsed.qualified, { ...parsed.qualified[0]!, environment: "prod" }] }, "prod", "build")).toBe(false);
  });
});

describe("tolerant pieces", () => {
  it("shortens by characters, not code units, and drops bad list items up to the cap", () => {
    expect(shortText(3).parse("\u{1F600}\u{1F600}\u{1F600}")).toBe("\u{1F600}\u{1F600}\u{1F600}");
    expect(shortText(3).parse("abcd")).toBe("ab…");
    expect(listOf(z.number(), 2).parse([1, "x", 2, 3])).toEqual([1, 2]);
    expect(listOf(z.number()).parse(undefined)).toEqual([]);
  });
});
