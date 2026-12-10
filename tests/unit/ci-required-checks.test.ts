// M6a: on a hosted install the base branch's required checks are the checks the CI loop follows when the customer marked none. The customer's own marks always win, a host with no settings port is
// today's pass, and a branch that requires nothing changes nothing.
import { describe, expect, it } from "vitest";
import { CI_EVIDENCE_LIMITS, DEFAULT_CI_EVIDENCE_SETTINGS, type CiEvidenceSettings } from "@agentx/contracts";
import { markedFromRequired, settingsWithRequiredMarked } from "../../packages/broker/src/core/ci-evidence/required-checks.js";
import { trackTask, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { TASK_ID, mergeWorld, type MergeWorld } from "../support/merge-world.js";

const mine: CiEvidenceSettings = { ...DEFAULT_CI_EVIDENCE_SETTINGS, markedChecks: [{ name: "e2e-real", calledAs: "real model", longOrPaid: true }] };

describe("markedFromRequired", () => {
  it("makes one mark per distinct name, called by its own name, never long or paid", () => {
    expect(markedFromRequired([{ name: "unit" }, { name: "lint" }, { name: "unit" }])).toEqual([
      { name: "unit", calledAs: "unit", longOrPaid: false },
      { name: "lint", calledAs: "lint", longOrPaid: false },
    ]);
  });
  it("keeps at most the marked-checks limit and shortens a long name's label, not its name", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `check-${String(i)}` }));
    expect(markedFromRequired(many)).toHaveLength(CI_EVIDENCE_LIMITS.markedChecksMax);
    const long = "x".repeat(150);
    expect(markedFromRequired([{ name: long }])[0]).toMatchObject({ name: long, calledAs: `${"x".repeat(79)}…` });
  });
  it("drops an empty name and a name the settings could not hold", () => {
    expect(markedFromRequired([{ name: "" }, { name: "y".repeat(CI_EVIDENCE_LIMITS.checkNameMax + 1) }])).toEqual([]);
  });
});

describe("settingsWithRequiredMarked", () => {
  const required = [{ name: "unit" }];
  it("is the read settings when the host supplies no port", () => {
    expect(settingsWithRequiredMarked(undefined, false, required)).toBeUndefined();
    expect(settingsWithRequiredMarked(mine, false, required)).toBe(mine);
  });
  it("keeps the customer's own marks and adds nothing", () => {
    expect(settingsWithRequiredMarked(mine, true, required)).toBe(mine);
  });
  it("marks the required checks when nothing is marked, keeping the other settings (the eval check stays)", () => {
    const eval_ = { ...DEFAULT_CI_EVIDENCE_SETTINGS, evalCheck: { name: "eval" } };
    expect(settingsWithRequiredMarked(eval_, true, required)).toEqual({ ...eval_, markedChecks: [{ name: "unit", calledAs: "unit", longOrPaid: false }] });
    expect(settingsWithRequiredMarked(undefined, true, required)?.markedChecks.map((m) => m.name)).toEqual(["unit"]);
  });
  it("is unchanged when the branch requires nothing: no settings stays no settings", () => {
    expect(settingsWithRequiredMarked(undefined, true, [])).toBeUndefined();
    expect(settingsWithRequiredMarked(DEFAULT_CI_EVIDENCE_SETTINGS, true, [])).toBe(DEFAULT_CI_EVIDENCE_SETTINGS);
  });
});

describe("in a tracking pass", () => {
  type Marked = Array<{ name: string; calledAs?: string }> | undefined;
  const pass = async (answer: unknown, port: boolean, required: string[]): Promise<Marked> => {
    const w: MergeWorld = await mergeWorld();
    w.prs[0]!.model.requiredChecks = required;
    const deps: MergeTrackingDependencies = { ...w.tracking, autonomy: () => "run", ...(port ? { ciEvidence: () => answer } : {}) };
    await trackTask(deps, TASK_ID);
    return ((await w.trackingOf(w.prs[0]!)) as { ciMarked?: Marked }).ciMarked;
  };

  it("a hosted pass with no settings follows the required check", async () => {
    expect((await pass(undefined, true, ["unit"]))?.map((m) => m.name)).toEqual(["unit"]);
  });
  it("a pass on a host with no settings port follows nothing, as before", async () => {
    expect(await pass(undefined, false, ["unit"])).toBeUndefined();
  });
  it("a hosted pass on a branch that requires nothing follows nothing", async () => {
    expect(await pass(undefined, true, [])).toBeUndefined();
  });
  it("the customer's own mark wins over the required check", async () => {
    expect((await pass(mine, true, ["unit"]))?.map((m) => m.name)).toEqual(["e2e-real"]);
  });
});
