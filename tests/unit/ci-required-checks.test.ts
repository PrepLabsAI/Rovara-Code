// M6a: on a hosted install the base branch's required checks are the checks the CI loop follows when the customer marked none. The customer's own marks always win, a host with no settings port is
// today's pass, and a branch that requires nothing changes nothing.
import { describe, expect, it } from "vitest";
import { CI_EVIDENCE_LIMITS, DEFAULT_CI_EVIDENCE_SETTINGS, type ChangeRequestStatus, type CiEvidenceSettings } from "@agentx/contracts";
import { markedFromRequired, settingsWithRequiredMarked } from "../../packages/broker/src/core/ci-evidence/required-checks.js";
import { readCi, trackTask, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/merge-tracking.js";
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

describe("the app a required check names", () => {
  it("is carried onto the mark, one mark per name and app", () => {
    expect(markedFromRequired([{ name: "unit", source: "15368" }, { name: "unit", source: "99" }, { name: "unit", source: "15368" }, { name: "lint" }])).toEqual([
      { name: "unit", source: "15368", calledAs: "unit", longOrPaid: false },
      { name: "unit", source: "99", calledAs: "unit", longOrPaid: false },
      { name: "lint", calledAs: "lint", longOrPaid: false },
    ]);
  });
  it("is dropped only when it is empty or longer than a mark can hold", () => {
    const marks = markedFromRequired([{ name: "a", source: "" }, { name: "b", source: "s".repeat(CI_EVIDENCE_LIMITS.sourceMax + 1) }]);
    expect(marks.map((mark) => mark.source)).toEqual([undefined, undefined]);
  });
  it("a same-named check from another app does not satisfy the required one: CI stays pending, never passing", () => {
    const status = (checks: Array<{ name: string; source?: string }>): ChangeRequestStatus => ({
      state: "open", draft: false, headRevision: "h", checksUnavailable: false, headDefinesChecks: true, targetHasRequiredChecks: true,
      requiredChecks: [{ name: "unit", source: "15368" }],
      checks: checks.map((check, index) => ({ name: check.name, state: "completed" as const, conclusion: "success" as const, required: false, url: "", runId: String(index), ...(check.source === undefined ? {} : { source: check.source }) })),
    }) as unknown as ChangeRequestStatus;
    const marked = markedFromRequired([{ name: "unit", source: "15368" }]);
    const input = { checksEverSeen: true, lastRovaraPushAt: undefined, now: 1_000_000, marked };
    const spoof = readCi(status([{ name: "unit", source: "666" }]), input);
    expect(spoof.ci).not.toBe("passing");
    expect(spoof.ci).toBe("pending");
    expect(readCi(status([{ name: "unit", source: "15368" }]), input).ci).toBe("passing");
  });
});

describe("a required check whose job was skipped", () => {
  const skipped = (source?: string, conclusion = "skipped") => [{ name: "unit", ...(source === undefined ? {} : { source }), state: "completed", conclusion }];
  it("is not marked, as GitHub counts it as passed; a check still running or red stays marked", () => {
    const required = [{ name: "unit", source: "15368" }, { name: "lint" }];
    expect(settingsWithRequiredMarked(undefined, true, required, skipped("15368"))?.markedChecks.map((m) => m.name)).toEqual(["lint"]);
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], skipped("15368"))).toBeUndefined();
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], [{ name: "unit", state: "completed", conclusion: "failure" }])?.markedChecks).toHaveLength(1);
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], [{ name: "unit", state: "in_progress" }])?.markedChecks).toHaveLength(1);
    // A skip from another app does not stand for the required app's check.
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit", source: "15368" }], skipped("666"))?.markedChecks).toHaveLength(1);
  });
  it("a neutral required check is read as passed too, as GitHub counts it; a mix of skipped and neutral reports as well", () => {
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], skipped(undefined, "neutral"))).toBeUndefined();
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], [...skipped(undefined, "neutral"), ...skipped()])).toBeUndefined();
    // One report that ran and failed, beside a neutral one, keeps the mark.
    expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], [...skipped(undefined, "neutral"), { name: "unit", state: "completed", conclusion: "failure" }])?.markedChecks).toHaveLength(1);
    // Not a conclusion GitHub counts as passed without a run.
    for (const conclusion of ["cancelled", "timed_out", "action_required", "stale"]) expect(settingsWithRequiredMarked(undefined, true, [{ name: "unit" }], skipped(undefined, conclusion))?.markedChecks, conclusion).toHaveLength(1);
  });
  it("the customer's own mark keeps its reading: a skip is not run, never a pass", () => {
    expect(settingsWithRequiredMarked(mine, true, [{ name: "e2e-real" }], [{ name: "e2e-real", state: "completed", conclusion: "skipped" }])).toBe(mine);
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
  it("a hosted pass reads a skipped required check as passing, as GitHub does", async () => {
    const w: MergeWorld = await mergeWorld();
    w.prs[0]!.model.requiredChecks = ["unit"];
    w.prs[0]!.model.setChecks(w.prs[0]!.head, [{ name: "unit", state: "completed", conclusion: "skipped", required: true, url: "", runId: "11" }]);
    await trackTask({ ...w.tracking, autonomy: () => "run", ciEvidence: () => undefined }, TASK_ID);
    const stored = (await w.trackingOf(w.prs[0]!)) as { ci: string; ciMarked?: unknown };
    expect(stored.ci).toBe("passing");
    expect(stored.ciMarked).toBeUndefined();
  });
  it("a hosted pass reads a neutral required check as passing, as GitHub does", async () => {
    const w: MergeWorld = await mergeWorld();
    w.prs[0]!.model.requiredChecks = ["unit"];
    w.prs[0]!.model.setChecks(w.prs[0]!.head, [{ name: "unit", state: "completed", conclusion: "neutral", required: true, url: "", runId: "11" }]);
    await trackTask({ ...w.tracking, autonomy: () => "run", ciEvidence: () => undefined }, TASK_ID);
    const stored = (await w.trackingOf(w.prs[0]!)) as { ci: string; ciMarked?: unknown };
    expect(stored.ci).toBe("passing");
    expect(stored.ciMarked).toBeUndefined();
  });
  it("the customer's own mark that was neutral stays pending too", async () => {
    const w: MergeWorld = await mergeWorld();
    w.prs[0]!.model.requiredChecks = ["e2e-real"];
    w.prs[0]!.model.setChecks(w.prs[0]!.head, [{ name: "e2e-real", state: "completed", conclusion: "neutral", required: true, url: "", runId: "11" }]);
    await trackTask({ ...w.tracking, autonomy: () => "run", ciEvidence: () => mine }, TASK_ID);
    expect(((await w.trackingOf(w.prs[0]!)) as { ci: string }).ci).toBe("pending");
  });
  it("the customer's own mark that was skipped stays pending (a skip is not a pass)", async () => {
    const w: MergeWorld = await mergeWorld();
    w.prs[0]!.model.requiredChecks = ["e2e-real"];
    w.prs[0]!.model.setChecks(w.prs[0]!.head, [{ name: "e2e-real", state: "completed", conclusion: "skipped", required: true, url: "", runId: "11" }]);
    await trackTask({ ...w.tracking, autonomy: () => "run", ciEvidence: () => mine }, TASK_ID);
    expect(((await w.trackingOf(w.prs[0]!)) as { ci: string }).ci).toBe("pending");
  });
});
