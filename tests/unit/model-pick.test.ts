// The pick record (model system slice 4, the kept part): the words every surface shows, the record of a company's pin and of a person's change for one task, and the change's own shape. Rovara picks no model
// here: there is no rule by a change's tier or a model's rating (owner decisions 2026-12-07), so a step nobody set has no record. Every model has a plainly fake id.
import { describe, expect, it } from "vitest";
import {
  ACCEPT_WORDS_VERSION, ModelPickSchema, TASK_MODEL_CHANGE_MODES, TaskModelChangeInputSchema, TaskModelChangeSchema, latestPicks, modelPickLines, pickJobWords, pickLine, pickWords,
  type ModelPick, type ModelPin, type TaskModelChange,
} from "@agentx/contracts";
import { PICK_JOB_OF, changeRecordFor, pinRecordFor, taskChangeFor } from "../../packages/broker/src/core/model-selection/pick-record.js";

const WHO = { by: "Priya", at: "2026-12-03T09:00:00.000Z" };
const MODEL = { provider: "fakeco", modelId: "model-a" };
const OTHER = { provider: "fakeco", modelId: "model-b" };
const PICK: ModelPick = { job: "code_review", model: MODEL, source: "rovara", rule: "PINNED", by: "pin", who: WHO, ruleVersion: 1 };
const pin = (extra: Partial<ModelPin> = {}): ModelPin => ({ model: MODEL, source: "rovara", by: "person-priya", at: WHO.at, ...extra });
const CHANGE: TaskModelChange = { mode: "one_job", job: "build", model: OTHER, by: "Sam", at: "2026-12-07T09:00:00.000Z" };

describe("the words of a pick, the same on every surface", () => {
  it("every reason has its words, with the person and the day for a pin and an accept, the person for a change", () => {
    expect(pickWords({ rule: "PINNED", who: WHO })).toBe("pinned by Priya on 2026-12-03");
    expect(pickWords({ rule: "KEPT_FROM_BEFORE" })).toBe("kept from your earlier settings");
    expect(pickWords({ rule: "BELOW_BAR_ACCEPTED", who: WHO })).toBe("below Rovara's bar, accepted by Priya on 2026-12-03");
    expect(pickWords({ rule: "CHANGED_FOR_TASK", who: WHO })).toBe("changed for this task by Priya");
    expect(pickWords({ rule: "PINNED" })).toBe("pinned by a person");
  });
  it("a line names the job and the model by its plain name, then the reason; the job words are fixed", () => {
    expect(pickLine(PICK)).toBe("Code review: Model A (pinned by Priya on 2026-12-03)");
    expect(pickJobWords("plan_check")).toBe("Plan check");
    expect(modelPickLines([PICK, { ...PICK, job: "build", rule: "KEPT_FROM_BEFORE", who: undefined }])).toEqual([pickLine(PICK), "Build: Model A (kept from your earlier settings)"]);
  });
  it("no word of the rating rule is left: a pick never says a model is rated, strongest or lowest cost", () => {
    const all = (["PINNED", "KEPT_FROM_BEFORE", "BELOW_BAR_ACCEPTED", "CHANGED_FOR_TASK"] as const).map((rule) => pickWords({ rule, who: WHO })).join(" | ");
    expect(all).not.toMatch(/rated for|strongest|lowest-cost|scores higher|risky|Rovara.s AI/u);
  });
});

describe("what a task shows of its picks", () => {
  it("the newest pick of each job in the page's order; a record this build cannot read (another rule, a tier, a band) is no pick", () => {
    const newer = { ...PICK, model: OTHER };
    const build = { ...PICK, job: "build" as const };
    const plan = { ...PICK, job: "plan" as const };
    expect(latestPicks([PICK, newer, build, plan, { nope: true }, null, { ...PICK, rule: "FROM_THE_FUTURE" }, { ...PICK, job: "security_review", rule: "STRONGER_THAN_BUILDER", tier: "standard", band: "full", by: "rovara" }]).map((pick) => [pick.job, pick.model.modelId]))
      .toEqual([["plan", "model-a"], ["build", "model-a"], ["code_review", "model-b"]]);
  });
  it("the record is strict: a key this build does not know is not a pick", () => {
    expect(ModelPickSchema.safeParse(PICK).success).toBe(true);
    expect(ModelPickSchema.safeParse({ ...PICK, tier: "standard" }).success).toBe(false);
    expect(ModelPickSchema.safeParse({ ...PICK, by: "rovara" }).success).toBe(false);
  });
});

describe("the record of a company's pin", () => {
  it("a pin is recorded in its own words: pinned by the person who pinned it, or kept from before (nobody)", () => {
    expect(pinRecordFor({ stage: "code_review", pin: pin(), chosen: MODEL, viaPin: true, belowTheBar: false })).toEqual({ job: "code_review", model: MODEL, source: "rovara", rule: "PINNED", by: "pin", who: { by: "person-priya", at: WHO.at }, ruleVersion: 1 });
    const kept = pinRecordFor({ stage: "build", pin: pin({ keptFromBefore: true }), chosen: MODEL, viaPin: true, belowTheBar: false });
    expect(kept).toMatchObject({ job: "build", rule: "KEPT_FROM_BEFORE", by: "pin" });
    expect(kept).not.toHaveProperty("who");
  });
  it("an owner's accept of a model below the bar says that, and names the owner who accepted; an accept on a model that is not below the bar is just the pin", () => {
    const accepted = pin({ accept: { by: "person-owner", at: "2026-12-04T09:00:00.000Z", wordsVersion: ACCEPT_WORDS_VERSION } });
    expect(pinRecordFor({ stage: "security_review", pin: accepted, chosen: MODEL, viaPin: true, belowTheBar: true })).toMatchObject({ job: "security_review", rule: "BELOW_BAR_ACCEPTED", who: { by: "person-owner", at: "2026-12-04T09:00:00.000Z" } });
    expect(pinRecordFor({ stage: "security_review", pin: accepted, chosen: MODEL, viaPin: true, belowTheBar: false })).toMatchObject({ rule: "PINNED", who: { by: "person-priya" } });
  });
  it("a model that did not run through its pin (another model chosen, a backup, a default) has no pin's record", () => {
    expect(pinRecordFor({ stage: "build", pin: pin(), chosen: OTHER, viaPin: true, belowTheBar: false })).toBeUndefined();
    expect(pinRecordFor({ stage: "build", pin: pin(), chosen: MODEL, viaPin: false, belowTheBar: false })).toBeUndefined();
    expect(pinRecordFor({ stage: "build", pin: undefined, chosen: MODEL, viaPin: true, belowTheBar: false })).toBeUndefined();
  });
});

describe("a person's change for one task", () => {
  it("is for the job of the step it names (plan: the understand and plan steps; build: the build and the pull request step) and a company lock beats it", () => {
    for (const stage of ["understand", "plan"] as const) expect(taskChangeFor({ ...CHANGE, job: "plan" }, stage, undefined)).toBeDefined();
    for (const stage of ["build", "pull_request"] as const) expect(taskChangeFor(CHANGE, stage, undefined)).toBe(CHANGE);
    for (const stage of ["plan", "plan_check", "code_review", "security_review"] as const) expect(taskChangeFor(CHANGE, stage, undefined)).toBeUndefined();
    expect(taskChangeFor(CHANGE, "build", { model: MODEL, locked: true })).toBeUndefined();
    expect(taskChangeFor(CHANGE, "build", { model: MODEL, locked: false })).toBe(CHANGE);
    expect(taskChangeFor(undefined, "build", undefined)).toBeUndefined();
    expect(PICK_JOB_OF.pull_request).toBe("build");
  });
  it("is recorded as the person's, with who and when, only for a step that ran on the model they named", () => {
    expect(changeRecordFor({ stage: "build", change: CHANGE, chosen: OTHER, source: "rovara" })).toEqual({ job: "build", model: OTHER, source: "rovara", rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: "Sam", at: CHANGE.at }, ruleVersion: 1 });
    expect(changeRecordFor({ stage: "build", change: CHANGE, chosen: MODEL, source: "rovara" })).toBeUndefined();
  });
  it("what a person sends is a model for one job and nothing else; the stronger-checks and lower-cost changes of the rating rule are not offered", () => {
    expect([...TASK_MODEL_CHANGE_MODES]).toEqual(["one_job"]);
    expect(TaskModelChangeInputSchema.safeParse({ mode: "one_job", job: "build", model: OTHER }).success).toBe(true);
    for (const bad of [{ mode: "stronger_checks" }, { mode: "lower_cost" }, { mode: "one_job" }, { mode: "one_job", job: "build" }, { mode: "one_job", job: "quick", model: OTHER }, { mode: "one_job", job: "build", model: OTHER, by: "x" }, {}]) {
      expect(TaskModelChangeInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(TaskModelChangeSchema.safeParse(CHANGE).success).toBe(true);
  });
});
