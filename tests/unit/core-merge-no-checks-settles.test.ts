// A head with no checks reaches a real answer. Before: a head a person pushed (no Rovara push recorded) read `pending` for ever when none reported, with no recheck.
// Now each has a clock (Rovara's push, else the first time the head was seen) and settles: `none` after a sweep interval, `required_missing` where the base requires checks. A pull request that had checks before
// keeps waiting (its CI may be slow; `none` would let a merge through). Required checks stay required, failing stays failing, and Rovara's own push reads exactly as it did.
import { describe, expect, it } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, type ChangeRequestStatus } from "../../packages/contracts/src/index.js";
import { CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, readCi, trackPullRequest } from "../../packages/broker/src/core/merge/index.js";
import { TASK_ID, githubShapedHost, mergeWorld, pressAsOwner } from "../support/merge-world.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-11-09T10:00:00.000Z");
const check = (name: string, conclusion: string) => ({ name, state: "completed", conclusion, required: false, url: "" }) as ChangeRequestStatus["checks"][number];
const running = { name: "unit", state: "pending", required: false, url: "" } as ChangeRequestStatus["checks"][number];
const status = (overrides: Partial<ChangeRequestStatus> = {}): ChangeRequestStatus => ({
  id: "7", state: "open", draft: true, headRevision: HEAD, targetBranch: "main", mergeableState: "blocked", mergeable: true, behindBy: 0, checks: [],
  requiredChecks: [], targetHasRequiredChecks: false, headDefinesChecks: false, requestedReviewers: 0, reviews: [], ...overrides,
});
const required = { requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true };

describe("readCi: a head a person pushed, nothing reported", () => {
  const person = { checksEverSeen: false, lastRovaraPushAt: undefined, headByRovara: false as const };
  it("is pending with a recheck and the head's own clock the first time it is seen", () => {
    expect(readCi(status(), { ...person, now: NOW })).toMatchObject({ ci: "pending", missingSince: NOW, recheckAt: NOW + NO_CI_GRACE_MS });
  });
  it("settles to none a sweep interval after it was first seen, and not before", () => {
    expect(readCi(status(), { ...person, now: NOW + NO_CI_GRACE_MS - 1, missingSince: NOW }).ci).toBe("pending");
    expect(readCi(status(), { ...person, now: NOW + NO_CI_GRACE_MS, missingSince: NOW }).ci).toBe("none");
  });
  it("never reads none at once off an older push of Rovara's: the clock is this head's own", () => {
    const older = { ...person, lastRovaraPushAt: NOW - 10 * NO_CI_GRACE_MS };
    expect(readCi(status(), { ...older, now: NOW }).ci).toBe("pending");
    expect(readCi(status(), { ...older, now: NOW + NO_CI_GRACE_MS, missingSince: NOW }).ci).toBe("none");
  });
  it("keeps the wait for a head with workflow files (to the required-check wait), and for a marked check or a required check (never none there)", () => {
    const late = { ...person, now: NOW + 10 * NO_CI_GRACE_MS, missingSince: NOW };
    // A head with workflow files waits the required-check wait (15 minutes), never less; owner 2026-12-27: past it, with nothing ever reported, the answer is `none` with its own reason (core-merge-no-ci-ran-1227).
    expect(readCi(status({ headDefinesChecks: true }), { ...late, now: NOW + CI_REQUIRED_MISSING_AFTER_MS - 1 })).toMatchObject({ ci: "pending", recheckAt: NOW + CI_REQUIRED_MISSING_AFTER_MS });
    expect(readCi(status({ headDefinesChecks: true }), late)).toMatchObject({ ci: "none", noCiReason: "nothing_ran" });
    expect(readCi(status(), { ...late, marked: [{ name: "unit" }] }).ci).toBe("pending");
    expect(readCi(status(required), { ...late, now: NOW + CI_REQUIRED_MISSING_AFTER_MS - 1 }).ci).toBe("pending");
  });
  it("is required_missing, not none, where the base requires checks, once the required-check wait is over", () => {
    const base = { ...person, missingSince: NOW };
    expect(readCi(status(required), { ...base, now: NOW + NO_CI_GRACE_MS })).toMatchObject({ ci: "pending", recheckAt: NOW + CI_REQUIRED_MISSING_AFTER_MS });
    expect(readCi(status(required), { ...base, now: NOW + CI_REQUIRED_MISSING_AFTER_MS })).toMatchObject({ ci: "required_missing", missingChecks: ["deploy-gate"], missingSince: NOW });
  });
  it("still reads failing as failing and passing as passing once checks report", () => {
    const late = { ...person, now: NOW + 10 * NO_CI_GRACE_MS, missingSince: NOW };
    expect(readCi(status({ checks: [check("unit", "failure")] }), late).ci).toBe("failing");
    expect(readCi(status({ checks: [check("unit", "success")] }), late).ci).toBe("passing");
    expect(readCi(status({ ...required, checks: [check("unit", "success")] }), late).ci).toBe("required_missing");
  });
});

describe("readCi: checks were seen on the pull request before, none report now", () => {
  // Review fix: the repository has CI, and it may only be slow to start (a queued external CI). `none` there would let the merge press through before the checks report, so it stays pending.
  it("stays pending from Rovara's push however long nothing reports (never none)", () => {
    const own = { checksEverSeen: true, lastRovaraPushAt: NOW };
    expect(readCi(status(), { ...own, now: NOW + NO_CI_GRACE_MS }).ci).toBe("pending");
    expect(readCi(status(), { ...own, now: NOW + 10 * CI_REQUIRED_MISSING_AFTER_MS }).ci).toBe("pending");
  });
  it("does the same from the first time a person's head was seen", () => {
    const person = { checksEverSeen: true, lastRovaraPushAt: NOW - 10 * CI_REQUIRED_MISSING_AFTER_MS, headByRovara: false as const, missingSince: NOW };
    expect(readCi(status(), { ...person, now: NOW + 10 * CI_REQUIRED_MISSING_AFTER_MS }).ci).toBe("pending");
  });
  it("keeps required checks required: required_missing, never none", () => {
    const own = { checksEverSeen: true, lastRovaraPushAt: NOW, now: NOW + 10 * CI_REQUIRED_MISSING_AFTER_MS };
    expect(readCi(status(required), own)).toMatchObject({ ci: "required_missing", missingChecks: ["deploy-gate"] });
  });
  it("does not settle a head that defines workflow files (they are still expected to report)", () => {
    expect(readCi(status({ headDefinesChecks: true }), { checksEverSeen: true, lastRovaraPushAt: NOW, now: NOW + 10 * CI_REQUIRED_MISSING_AFTER_MS }).ci).toBe("pending");
  });
});

describe("readCi: slow CI that reports after none was read", () => {
  it("flips back to pending, then failing, the moment a check reports (none is never sticky)", () => {
    const person = { checksEverSeen: false, lastRovaraPushAt: undefined, headByRovara: false as const, missingSince: NOW };
    expect(readCi(status(), { ...person, now: NOW + NO_CI_GRACE_MS }).ci).toBe("none");
    // The tracking pass sets checksEverSeen once a check is seen; the press reads the same.
    const later = { ...person, checksEverSeen: true, now: NOW + 2 * NO_CI_GRACE_MS };
    expect(readCi(status({ checks: [running] }), later).ci).toBe("pending");
    expect(readCi(status({ checks: [check("unit", "failure")] }), later).ci).toBe("failing");
    // And if its checks vanish again, it waits rather than reading none.
    expect(readCi(status(), { ...later, now: NOW + 100 * NO_CI_GRACE_MS }).ci).toBe("pending");
  });
});

describe("readCi: Rovara's own push, nothing ever reported, reads as it did", () => {
  const own = { checksEverSeen: false, lastRovaraPushAt: NOW };
  it("is pending with a recheck until a sweep interval after the push, then none", () => {
    expect(readCi(status(), { ...own, now: NOW })).toEqual({ ci: "pending", ciBasis: "all_checks", failingChecks: [], failingDetails: [], recheckAt: NOW + NO_CI_GRACE_MS });
    expect(readCi(status(), { ...own, now: NOW + NO_CI_GRACE_MS })).toEqual({ ci: "none", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
  });
  it("writes no clock of its own onto the row (the push is the clock)", () => {
    expect(readCi(status(), { ...own, now: NOW }).missingSince).toBeUndefined();
  });
  it("is required_missing at the required wait where checks are required, unchanged", () => {
    expect(readCi(status(required), { ...own, now: NOW + CI_REQUIRED_MISSING_AFTER_MS - 1 }).ci).toBe("pending");
    expect(readCi(status(required), { ...own, now: NOW + CI_REQUIRED_MISSING_AFTER_MS })).toMatchObject({ ci: "required_missing" });
  });
  it("a row with no recorded push at all has the first-seen clock instead of waiting for ever", () => {
    expect(readCi(status(), { checksEverSeen: false, lastRovaraPushAt: undefined, now: NOW + NO_CI_GRACE_MS, missingSince: NOW }).ci).toBe("none");
  });
});

describe("tracking a head a person pushed with no checks", () => {
  it("keeps the first-seen time on the row, reads pending, then none a sweep interval later (not pending for ever)", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    const cr = pr.model.getChangeRequest(String(pr.number));
    cr.draft = true;
    const head = pr.model.commit(cr.sourceBranch, { "src/b.ts": "x\n" });
    pr.model.setChecks(head, []);
    pr.model.setChecks(pr.head, []);
    const person = { ...world.tracking, recordedHead: async () => pr.head };
    await trackPullRequest(person, TASK_ID);
    const first = (await world.trackingOf(pr))!;
    expect(first).toMatchObject({ ci: "pending", headByRovara: false, ciMissingSince: new Date(world.now.value).toISOString() });
    world.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(person, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "none", headByRovara: false });
    // A person's head is never taken out of draft by Rovara, whatever its CI reads.
    expect(cr.draft).toBe(true);
  });
});

describe("tracking Rovara's own head whose checks stopped reporting", () => {
  it("stays pending after the not-reported wait and does not mark the draft ready (the repository has CI)", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    const cr = pr.model.getChangeRequest(String(pr.number));
    cr.draft = true;
    pr.model.setChecks(pr.head, [running]);
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "pending", checksEverSeen: true });
    pr.model.setChecks(pr.head, []);
    world.now.value += NO_CI_GRACE_MS + 1;
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "pending", checksEverSeen: true });
    world.now.value += 4 * CI_REQUIRED_MISSING_AFTER_MS;
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "pending", checksEverSeen: true });
    expect(cr.draft).toBe(true);
  });
  it("where the base requires checks it reads required_missing instead", async () => {
    const world = await mergeWorld({
      codeHost: (model) => {
        const host = githubShapedHost(model);
        const read = host.changeRequestStatus.bind(host);
        return Object.create(host, { changeRequestStatus: { value: async (...args: Parameters<typeof read>) => ({ ...(await read(...args)), requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true }) } }) as typeof host;
      },
    });
    const pr = world.prs[0]!;
    pr.model.setChecks(pr.head, [running]);
    await trackPullRequest(world.tracking, TASK_ID);
    pr.model.setChecks(pr.head, []);
    world.now.value += 2 * CI_REQUIRED_MISSING_AFTER_MS;
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "required_missing", ciMissingChecks: ["deploy-gate"] });
  });
});

describe("the merge press reads the same clock", () => {
  it("a person's head with no checks is not merged as none off an older Rovara push: the press's live read waits the head's own first-seen clock", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    pr.model.setChecks(pr.head, []);
    const old = new Date(world.now.value - 10 * NO_CI_GRACE_MS).toISOString();
    // The stored item says none (what the page last showed); the press reads the host again with the same clock as tracking.
    await world.seedTracking({ ci: "none", checksEverSeen: false, headByRovara: false, lastRovaraPushAt: old, ciMissingSince: new Date(world.now.value).toISOString() });
    const prepared = await world.prepare();
    const refused = await pressAsOwner(world.deps, prepared).then(() => "merged", (error: Error) => error.message);
    expect(refused).toContain(M.checks);
    expect(pr.model.getChangeRequest(String(pr.number)).state).toBe("open");
  });
});
