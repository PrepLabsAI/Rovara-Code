// BETA 2026-12-01 (Task C, a pull request with no CI that grew to "standard"): the tier pass threw, logged `tier_checks.unavailable error=Error` (the name and nothing else), wrote nothing, and the card kept saying
// "Rovara is running the standard reviews". Now a thrown pass says what it was (kind, where it stopped, the words of the error), is recorded on the head as a review that did not run (so the card says so, with why),
// and a stop by the pass's own allowance is logged but never recorded.
import { describe, expect, it } from "vitest";
import { GROWTH_WORDS, agentXError } from "../../packages/contracts/src/index.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { describeFailure, logTierStop, noteTierUnavailable, unavailableAttempt } from "../../packages/broker/src/core/build-step/tier-unavailable.js";
import { runTierChecks } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { growthOwedOf } from "../../packages/broker/src/core/merge/grown-owed.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const COMPANY = "org_corehost00000000000a";
const HEAD = "a".repeat(40);
const AT = "2026-12-01T07:13:00.000Z";
const flowOf = (details: string[] = []) => ({ rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at: AT, headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at: AT },
  quickChecks: details.map((detail) => ({ kind: "code_config", outcome: "failed", detail: `check ${detail}`, at: AT })) });

async function world(flow = flowOf()) {
  const store = new MemoryDocumentStore();
  const lines: Array<Record<string, unknown>> = [];
  const task = { ...taskKey("t1"), entityType: "TASK", taskId: "t1", companyId: COMPANY, workspaceId: "w1", project: "demo", startingRevision: 1, workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING", flow, pullRequests: [{ repositoryId: "web", number: 1, state: "OPEN", headSha: HEAD }] } };
  await store.put({ item: task });
  const deps = { store, companyId: COMPANY, now: () => new Date(AT), log: (entry: Record<string, unknown>) => { lines.push(entry); } } as never;
  const stored = async () => ((await store.get(taskKey("t1"))) as unknown as { workflow: { flow?: ReturnType<typeof flowOf> } }).workflow.flow;
  return { store, lines, deps, task: task as never, stored };
}
const items = [{ repositoryId: "web", number: 1, headSha: HEAD, state: "open" as const }];
const owed = async (w: Awaited<ReturnType<typeof world>>) => growthOwedOf({ flow: await w.stored() } as never, items);

describe("describeFailure", () => {
  it("names a bare Error by its words, a host that did not answer by its code, and the pass's own allowance by its kind", () => {
    expect(describeFailure(new Error("GitHub said no\nsecond line"))).toEqual({ name: "Error", kind: "error", message: "GitHub said no second line" });
    const host = describeFailure(agentXError("RUNTIME_UNAVAILABLE", "GitHub pull request lookup failed with HTTP 502"));
    expect(host).toMatchObject({ name: "AgentXError", kind: "host", code: "RUNTIME_UNAVAILABLE" });
    expect(host.message).toContain("HTTP 502");
    const budget = new Error("the sweep used its request allowance");
    budget.name = "GithubBudgetExhaustedError";
    expect(describeFailure(budget)).toMatchObject({ name: "GithubBudgetExhaustedError", kind: "pass_budget" });
    expect(describeFailure("text")).toMatchObject({ name: "unknown", message: "text" });
  });
  it("cuts a long message and keeps secrets and markup out of it", () => {
    const failure = describeFailure(new Error(`<b>${"x".repeat(500)}</b>`));
    expect(failure.message.length).toBeLessThanOrEqual(200);
    expect(failure.message).not.toContain("<b>");
  });
});

describe("a pass that threw", () => {
  it("logs its kind, where it stopped and the words of the error (never the bare name)", async () => {
    const w = await world();
    const deps = { ...(w.deps as object), codeHosts: {}, projects: { revision: async () => { throw new Error("the project store did not answer"); } } } as never;
    expect(await runTierChecks(deps, w.task)).toBe("unavailable");
    expect(w.lines).toContainEqual(expect.objectContaining({ event: "tier_checks.unavailable", taskId: "t1", error: "Error", kind: "error", phase: "read_host", message: "the project store did not answer" }));
  });

  it("an 'unavailable' that did not throw is logged with a fixed kind and words as well (no silent answer)", async () => {
    const w = await world();
    // The project's saved version does not name the pull request's repository.
    const deps = { ...(w.deps as object), codeHosts: {}, projects: { revision: async () => ({ definition: { repositories: [] } }) } } as never;
    expect(await runTierChecks(deps, w.task)).toBe("unavailable");
    const stop = w.lines.find((line) => line["kind"] === "no_repository");
    expect(stop).toMatchObject({ event: "tier_checks.unavailable", taskId: "t1", phase: "read_host" });
    expect(stop?.["message"]).toContain("does not name");
    expect(logTierStop(w.deps, w.task, { phase: "write" }, { kind: "head_moved", message: "moved" })).toBe("unavailable");
    expect(w.lines.at(-1)).toMatchObject({ kind: "head_moved", phase: "write", message: "moved" });
  });

  it("is recorded on the head as a review that did not run, once per pass, and the card says so and why (not 'is running')", async () => {
    const w = await world();
    await noteTierUnavailable(w.deps, w.task, { phase: "read_changes", level: "standard", head: HEAD }, new Error("boom"));
    expect(w.lines).toContainEqual(expect.objectContaining({ event: "tier_checks.unavailable", kind: "error", phase: "read_changes", message: "boom" }));
    expect((await w.stored())?.quickChecks?.map((check) => check.detail)).toEqual([`check ${unavailableAttempt("standard", HEAD, 1, "read_changes")}`]);
    const first = await owed(w);
    expect(first).toMatchObject({ state: "reviewing", couldNotRun: true, words: GROWTH_WORDS.retrying("standard", GROWTH_WORDS.why["read_changes"]!), next: GROWTH_WORDS.nextTryingAgain });
    expect(first?.words).not.toBe(GROWTH_WORDS.running("standard"));
    // The runs count up like any outage of the reviews, and the third is the last: then a person has to act (the words keep the reason).
    await noteTierUnavailable(w.deps, w.task, { phase: "read_changes", level: "standard", head: HEAD }, new Error("boom"));
    expect((await w.stored())?.quickChecks?.map((check) => check.detail)).toEqual([`check ${unavailableAttempt("standard", HEAD, 2, "read_changes")}`]);
    await noteTierUnavailable(w.deps, w.task, { phase: "read_changes", level: "standard", head: HEAD }, new Error("boom"));
    expect(await owed(w)).toMatchObject({ state: "needs_you", words: GROWTH_WORDS.couldNotRun("standard", GROWTH_WORDS.why["read_changes"]), next: GROWTH_WORDS.nextRetry });
    await noteTierUnavailable(w.deps, w.task, { phase: "read_changes", level: "standard", head: HEAD }, new Error("boom"));
    expect((await w.stored())?.quickChecks, "spent runs are not written again").toHaveLength(1);
  });

  it("is not recorded when the pass's own allowance ran out, or before the head is known (the log line says it)", async () => {
    const w = await world();
    const budget = new Error("the sweep used its request allowance");
    budget.name = "GithubBudgetExhaustedError";
    await noteTierUnavailable(w.deps, w.task, { phase: "read_changes", level: "standard", head: HEAD }, budget);
    await noteTierUnavailable(w.deps, w.task, { phase: "read_host", level: "standard" }, new Error("boom"));
    expect((await w.stored())?.quickChecks).toEqual([]);
    expect(w.lines.map((line) => line["kind"])).toEqual(["pass_budget", "error"]);
    expect(await owed(w)).toMatchObject({ state: "reviewing", words: GROWTH_WORDS.running("standard") });
  });

  it("an outage the reviewer itself had says so in the same words (no 'is running' for a review that could not run)", async () => {
    const w = await world(flowOf([`review level=standard head=${HEAD} 0 findings, 0 must be fixed; did not run (unavailable); runs=1`]));
    expect(await owed(w)).toMatchObject({ state: "reviewing", couldNotRun: true, words: GROWTH_WORDS.retrying("standard", GROWTH_WORDS.why["reviewer"]!) });
    const refused = await world(flowOf([`review level=standard head=${HEAD} 0 findings, 0 must be fixed; did not run (refused); runs=1`]));
    expect((await owed(refused))?.words).toBe(GROWTH_WORDS.retrying("standard", GROWTH_WORDS.why["refused"]!));
  });
});
