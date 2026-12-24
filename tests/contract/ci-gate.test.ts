import { describe, expect, it } from "vitest";
import { GATED_JOBS, expectedResults, gateVerdict, needsVerdict, type PlanOutputs } from "../../scripts/ci-gate.js";
import { planCi, planOutputs } from "../../scripts/ci-plan.js";

const FULL: PlanOutputs = { mode: "full", docs_only: "false", tests: "all", shards: "[1,2,3,4,5,6,7,8]", lint: "all", linux: "true", release: "true", worker_image: "true" };
const AFFECTED: PlanOutputs = { mode: "affected", docs_only: "false", tests: "changed", shards: "[1,2]", lint: "changed", linux: "false", release: "false", worker_image: "false" };
const AFFECTED_LINUX: PlanOutputs = { ...AFFECTED, linux: "true" };
// The tests run once, in the merge queue: a pull request's ordinary plan has no tests (build and test skipped by design), the queue's has them.
const FAST: PlanOutputs = { mode: "affected", docs_only: "false", tests: "none", shards: "[1]", lint: "changed", linux: "false", release: "false", worker_image: "false" };
const fastRan = { plan: "success", quick: "success", typecheck: "success", lint: "skipped", build: "skipped", test: "skipped", "linux-runtime": "skipped", "ci-mode": "skipped", "release-check": "skipped", "worker-image": "skipped" };
const DOCS: PlanOutputs = { mode: "affected", docs_only: "true", tests: "none", shards: "[1]", lint: "none", linux: "false", release: "false", worker_image: "false" };

const fullRan = { plan: "success", quick: "success", typecheck: "success", lint: "success", build: "success", test: "success", "linux-runtime": "success", "ci-mode": "success", "release-check": "success", "worker-image": "success" };
const affectedRan = { plan: "success", quick: "success", typecheck: "success", lint: "skipped", build: "success", test: "success", "linux-runtime": "skipped", "ci-mode": "skipped", "release-check": "skipped", "worker-image": "skipped" };
const docsRan = { plan: "success", quick: "skipped", typecheck: "skipped", lint: "skipped", build: "skipped", test: "skipped", "linux-runtime": "skipped", "ci-mode": "skipped", "release-check": "skipped", "worker-image": "skipped" };

describe("the gate behind the local check: what each job must have done, from the plan", () => {
  it("passes a full run only when every job succeeded, ci-mode (full) included", () => {
    expect(gateVerdict({ plan: FULL, results: fullRan })).toEqual({ ok: true, reason: "FULL run; 9 jobs succeeded" });
    for (const job of GATED_JOBS) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        const verdict = gateVerdict({ plan: FULL, results: { ...fullRan, [job]: result } });
        expect(verdict.ok, `${job} ${result}`).toBe(false);
      }
    }
    expect(gateVerdict({ plan: FULL, results: { ...fullRan, test: "skipped" } }).reason).toBe("test was skipped, but the plan needs it to succeed");
    expect(gateVerdict({ plan: FULL, results: { ...fullRan, "ci-mode": "skipped" } }).reason).toBe("ci-mode was skipped, but the plan needs it to succeed");
    expect(gateVerdict({ plan: FULL, results: { ...fullRan, "linux-runtime": "failure" } }).reason).toBe("linux-runtime was failure, not success");
  });

  it("passes an affected run when the jobs the plan skipped by design were skipped and the rest succeeded", () => {
    expect(gateVerdict({ plan: AFFECTED, results: affectedRan })).toEqual({ ok: true, reason: "affected run; 4 jobs succeeded, 5 skipped by design (lint, linux-runtime, ci-mode, release-check, worker-image)" });
    expect(gateVerdict({ plan: AFFECTED_LINUX, results: { ...affectedRan, "linux-runtime": "success" } }).ok).toBe(true);
  });

  it("passes a pull request's ordinary run on the fast checks alone: no test shard and no build for them, and says so", () => {
    expect(gateVerdict({ plan: FAST, results: fastRan, event: "pull_request" })).toEqual({ ok: true, reason: "fast checks only (the tests run in the merge queue); 2 jobs succeeded, 7 skipped by design (lint, build, test, linux-runtime, ci-mode, release-check, worker-image)" });
    // The fast checks still have to pass, and a test shard that ran although the plan has none is a disagreement.
    expect(gateVerdict({ plan: FAST, results: { ...fastRan, quick: "failure" }, event: "pull_request" }).ok).toBe(false);
    expect(gateVerdict({ plan: FAST, results: { ...fastRan, typecheck: "skipped" }, event: "pull_request" }).reason).toBe("typecheck was skipped, but the plan needs it to succeed");
    expect(gateVerdict({ plan: FAST, results: { ...fastRan, test: "success" }, event: "pull_request" }).reason).toBe("test was success, but the plan skipped it");
    expect(gateVerdict({ plan: FAST, results: { ...fastRan, build: "success" }, event: "pull_request" }).reason).toBe("build was success, but the plan skipped it");
  });

  it("refuses a merge-queue run whose plan has no tests, unless it is Markdown-only: the queue is the one run of the tests, so a plan that skips them there would let a change merge untested", () => {
    expect(gateVerdict({ plan: FAST, results: fastRan, event: "merge_group" })).toEqual({ ok: false, reason: "the plan runs no tests in a merge-queue run that is neither Markdown-only nor a reuse" });
    expect(gateVerdict({ plan: DOCS, results: docsRan, event: "merge_group" }).ok).toBe(true);
    expect(gateVerdict({ plan: AFFECTED, results: affectedRan, event: "merge_group" }).ok).toBe(true);
    expect(gateVerdict({ plan: FULL, results: fullRan, event: "merge_group" }).ok).toBe(true);
    // The real planner: the queue's plan for a source change has the shards, so the gate holds `test` to success there.
    const queued = planOutputs(planCi({ event: "merge_group", labels: [], title: "", changed: ["packages/other-d/src/x.ts"], testSources: new Map(), packages: [] }));
    expect(queued.tests).not.toBe("none");
    expect(gateVerdict({ plan: queued, results: { ...affectedRan }, event: "merge_group" }).ok).toBe(true);
    expect(gateVerdict({ plan: queued, results: { ...affectedRan, test: "skipped" }, event: "merge_group" }).reason).toBe("test was skipped, but the plan needs it to succeed");
  });

  it("fails an affected run when a job the plan needed was skipped, missing or failed (the heart of it: skipped by design is a pass, skipped by accident is not)", () => {
    for (const job of ["quick", "typecheck", "build", "test"]) {
      expect(gateVerdict({ plan: AFFECTED, results: { ...affectedRan, [job]: "skipped" } }).reason, job).toBe(`${job} was skipped, but the plan needs it to succeed`);
      expect(gateVerdict({ plan: AFFECTED, results: { ...affectedRan, [job]: "failure" } }).ok, job).toBe(false);
      const without = Object.fromEntries(Object.entries(affectedRan).filter(([name]) => name !== job));
      expect(gateVerdict({ plan: AFFECTED, results: without }).reason, job).toBe(`${job} was missing`);
    }
    // The Linux job is needed when the plan says its area changed.
    expect(gateVerdict({ plan: AFFECTED_LINUX, results: affectedRan }).reason).toBe("linux-runtime was skipped, but the plan needs it to succeed");
  });

  it("fails a job that ran although the plan skipped it, so a plan and a workflow that disagree cannot pass", () => {
    expect(gateVerdict({ plan: AFFECTED, results: { ...affectedRan, "linux-runtime": "success" } }).reason).toBe("linux-runtime was success, but the plan skipped it");
    // An affected run cannot stand in for a full one: ci-mode must be skipped there
    expect(gateVerdict({ plan: AFFECTED, results: { ...affectedRan, "ci-mode": "success" } }).ok).toBe(false);
  });

  // X86 PR-2: a change to the worker image's files must not merge unless the image built and every language ran.
  it("holds a planned worker-image job to success, and a skipped one to skipping", () => {
    const planned: PlanOutputs = { ...AFFECTED, worker_image: "true" };
    expect(gateVerdict({ plan: planned, results: { ...affectedRan, "worker-image": "success" } }).ok).toBe(true);
    expect(gateVerdict({ plan: planned, results: affectedRan }).reason).toBe("worker-image was skipped, but the plan needs it to succeed");
    expect(gateVerdict({ plan: planned, results: { ...affectedRan, "worker-image": "failure" } }).reason).toBe("worker-image was failure, not success");
    expect(gateVerdict({ plan: AFFECTED, results: { ...affectedRan, "worker-image": "success" } }).reason).toBe("worker-image was success, but the plan skipped it");
  });

  it("passes a Markdown-only change only when every heavy job was skipped", () => {
    expect(gateVerdict({ plan: DOCS, results: docsRan })).toEqual({ ok: true, reason: "Markdown-only change; 0 jobs succeeded, 9 skipped by design (quick, typecheck, lint, build, test, linux-runtime, ci-mode, release-check, worker-image)" });
    expect(gateVerdict({ plan: DOCS, results: { ...docsRan, test: "success" } }).reason).toBe("test was success, but the plan skipped it");
    expect(gateVerdict({ plan: DOCS, results: { ...docsRan, quick: "failure" } }).ok).toBe(false);
  });

  it("fails when the plan itself did not succeed, even though every job it feeds was skipped", () => {
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(gateVerdict({ plan: DOCS, results: { ...docsRan, plan: result } }).reason).toBe(`plan was ${result}, not success`);
    }
    expect(gateVerdict({ plan: DOCS, results: {} }).reason).toBe("plan was missing, not success");
  });

  it("does not trust a plan that is malformed, or that says full yet skips part of the run", () => {
    expect(expectedResults({})).toHaveProperty("problem");
    expect(gateVerdict({ plan: { ...AFFECTED, mode: "sometimes" }, results: affectedRan }).ok).toBe(false);
    expect(gateVerdict({ plan: { ...AFFECTED, tests: "most" }, results: affectedRan }).ok).toBe(false);
    expect(gateVerdict({ plan: { ...AFFECTED, linux: "maybe" }, results: affectedRan }).ok).toBe(false);
    for (const thinner of [{ tests: "changed" }, { release: "false" }, { docs_only: "true" }]) {
      const verdict = gateVerdict({ plan: { ...FULL, ...thinner }, results: fullRan });
      expect(verdict.ok, JSON.stringify(thinner)).toBe(false);
      expect(verdict.reason).toMatch(/the plan says full but also skips|says Markdown-only/);
    }
    expect(gateVerdict({ plan: { ...DOCS, tests: "changed" }, results: docsRan }).ok).toBe(false);
  });

  // #1246: a Batch or Sync mainline pull request lints only its changed files (ci-plan.ts fullLint); every job is still held to the full run's results.
  it("accepts a full run that lints only the changed files, or none, with the whole lint's legs skipped and every other job still required", () => {
    for (const lint of ["changed", "none"]) {
      const ran = { ...fullRan, lint: "skipped" };
      expect(gateVerdict({ plan: { ...FULL, lint }, results: ran }).ok, lint).toBe(true);
      expect(gateVerdict({ plan: { ...FULL, lint }, results: { ...ran, quick: "skipped" } }).ok, lint).toBe(false);
      expect(gateVerdict({ plan: { ...FULL, lint }, results: fullRan }).reason, lint).toBe("lint was success, but the plan skipped it");
    }
  });

  it("holds the whole lint's legs, and the build they read, to success on every event whenever the plan lints everything, tests or no tests", () => {
    const wholeLint: PlanOutputs = { ...FAST, lint: "all" };
    const ran = { ...fastRan, lint: "success", build: "success" };
    for (const event of ["pull_request", "schedule"]) {
      expect(gateVerdict({ plan: wholeLint, results: ran, event }).ok, event).toBe(true);
      expect(gateVerdict({ plan: wholeLint, results: { ...ran, build: "failure", lint: "skipped" }, event }).ok, event).toBe(false);
    }
    const cases: [PlanOutputs, Record<string, string>, string][] = [
      [wholeLint, ran, "pull_request"], [wholeLint, ran, "schedule"], [{ ...AFFECTED, lint: "all" }, { ...affectedRan, lint: "success" }, "merge_group"],
      [FULL, fullRan, "pull_request"], [FULL, fullRan, "push"], [FULL, fullRan, "workflow_dispatch"],
    ];
    for (const [plan, results, event] of cases) {
      expect(gateVerdict({ plan, results, event }).ok, event).toBe(true);
      for (const result of ["failure", "cancelled", "skipped"]) expect(gateVerdict({ plan, results: { ...results, lint: result }, event }).ok, `${event} ${result}`).toBe(false);
      expect(gateVerdict({ plan, results: Object.fromEntries(Object.entries(results).filter(([job]) => job !== "lint")), event }).reason, event).toBe("lint was missing");
    }
  });

  // #1185: a FULL run (a Batch or Sync mainline pull request whose change does not reach the Linux runtime area) may skip linux-runtime by design.
  it("accepts a full run that skips the Linux runtime check by design, and holds it to that skip", () => {
    const fullNoLinux = { ...FULL, linux: "false" };
    expect(gateVerdict({ plan: fullNoLinux, results: { ...fullRan, "linux-runtime": "skipped" } })).toEqual({ ok: true, reason: "FULL run; 8 jobs succeeded, 1 skipped by design (linux-runtime)" });
    expect(gateVerdict({ plan: fullNoLinux, results: fullRan }).ok).toBe(false);
    expect(gateVerdict({ plan: FULL, results: { ...fullRan, "linux-runtime": "skipped" } }).ok).toBe(false);
  });

  it("fails a plan that runs the whole suite in fewer than eight shards", () => {
    for (const shards of ["[1]", "[1,2]", "[1,2,3,4,5,6,7]", "[]", "", "[1,2,3,4,5,6,7,8,9]"]) {
      const verdict = gateVerdict({ plan: { ...FULL, shards }, results: fullRan });
      expect(verdict.ok, shards).toBe(false);
      expect(verdict.reason).toMatch(/shard list/);
    }
    expect(gateVerdict({ plan: { ...AFFECTED, tests: "all", shards: "[1,2]" }, results: affectedRan }).ok).toBe(false);
    expect(gateVerdict({ plan: { ...AFFECTED, tests: "all", shards: "[1,2,3,4,5,6,7,8]" }, results: affectedRan }).ok).toBe(true);
  });

  it("holds every plan the planner can make to the same jobs the workflow gives them", () => {
    const changes = [["docs/sample/guide.md"], ["packages/other-d/src/x.ts"], ["package.json"], ["packages/worker/src/x.ts"], []];
    for (const changed of changes) {
      for (const [event, labels] of [["pull_request", []], ["pull_request", ["full-ci"]], ["merge_group", []], ["push", []], ["workflow_dispatch", []]] as const) {
        const outputs = planOutputs(planCi({ event, labels, title: "x", changed, testSources: new Map(), packages: [] }));
        const decided = expectedResults(outputs);
        expect(decided, `${event} ${labels.join()} ${changed.join()}`).toHaveProperty("expected");
        // A run where every job does what the plan expects passes.
        const results = { plan: "success", ...Object.fromEntries(Object.entries((decided as { expected: Record<string, string> }).expected)) };
        expect(gateVerdict({ plan: outputs, results, event }).ok, `${event} ${labels.join()} ${changed.join()}`).toBe(true);
        // and any push or manual run, or a labelled pull request, is a full run
        if ((event !== "pull_request" && event !== "merge_group") || labels.length > 0) expect(outputs.mode).toBe("full");
      }
    }
  });

  it("reads the needs context GitHub provides", () => {
    const needs = (plan: PlanOutputs, results: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result, outputs: job === "plan" ? plan : {} }])));
    expect(needsVerdict(needs(FULL, fullRan)).ok).toBe(true);
    expect(needsVerdict(needs(AFFECTED, affectedRan)).ok).toBe(true);
    expect(needsVerdict(needs(DOCS, docsRan)).ok).toBe(true);
    expect(needsVerdict(needs(AFFECTED, { ...affectedRan, test: "skipped" })).ok).toBe(false);
    expect(needsVerdict("not json").ok).toBe(false);
    expect(needsVerdict("[]").ok).toBe(false);
    expect(needsVerdict(JSON.stringify({ quick: { result: "success", outputs: {} } })).ok).toBe(false);
    // a plan whose outputs are empty (the job failed before writing them) is not trusted
    expect(needsVerdict(JSON.stringify({ plan: { result: "success", outputs: {} }, ...Object.fromEntries(GATED_JOBS.map((job) => [job, { result: "success", outputs: {} }])) })).ok).toBe(false);
  });
});
