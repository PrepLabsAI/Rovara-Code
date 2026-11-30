// SAVE (owner 2026-11-30): when Rovara does not save by itself, the person sees exactly WHAT the AI changed: a short, bounded list of added / changed / removed lines and checks against the repository's files and the saved
// revision, in fixed words with the AI's one-line reason when it gave one, on the session's repository and on the Environment read; nothing for a run that changed nothing, and never a secret.
import { describe, expect, it } from "vitest";
import { ENVIRONMENT_REVIEW_MAX } from "@preplabsai/rovara-code-api";
import { reviewOf } from "../../packages/broker/src/core/environment/review.js";
import { environmentRoute } from "../../packages/broker/src/aws/environment-routes.js";
import { readEnvironmentSession, startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { COMMIT_API, ORG, PROJECT, REQUEST, report, scanOf, world } from "../support/environment-session-world.js";

const API = { name: "api", url: "https://github.com/acme/api", path: "repo/api" };
type Review = { items: Array<{ kind: string; area: string; text: string; before?: string; why?: string; words: string; from?: { kind: string; file?: string } }>; more: number };

async function run(options: { saved?: boolean; scan?: unknown } = {}, body: Record<string, unknown> = {}) {
  const w = await world({ autoSave: true, scan: options.scan ?? scanOf(COMMIT_API) });
  if (options.saved === true) await w.save("api", 0, ["npm ci"], [["unit", "npm test"]]);
  const { started } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
  await w.record(started.taskId, report("api", COMMIT_API, { startedFrom: options.saved === true ? "record" : "scan", ...body }));
  const view = await readEnvironmentSession(w.deps, PROJECT, started.taskId);
  const review = (view.repos.find((repo) => repo.repo === "api") as { review?: Review } | undefined)?.review;
  return { w, review, taskId: started.taskId };
}
const readView = async (w: Awaited<ReturnType<typeof world>>) => {
  const answer = await environmentRoute({ method: "GET", store: w.store, audit: w.audit, now: () => 1, orgId: ORG, project: PROJECT, repositories: [API], personId: "p1", maySave: async () => true }) as { repos: Array<{ repo: string; review?: Review }> };
  return answer.repos[0]!.review;
};

describe("what the AI changed, for a person to review", () => {
  it("nothing for a run that changed nothing", async () => {
    const { review } = await run();
    expect(review).toBeUndefined();
  });
  it("added: a line the AI vouches for, with its one-line reason, in fixed words", async () => {
    const { review, w } = await run({}, { install: [{ text: "npm ci" }, { text: "apt-get install -y libpq-dev", why: "pg build failed (libpq-fe.h missing)" }] });
    expect(review).toEqual({ more: 0, items: [{ kind: "added", area: "install", text: "apt-get install -y libpq-dev", why: "pg build failed (libpq-fe.h missing)", words: "Added by Rovara's AI: `apt-get install -y libpq-dev` (pg build failed (libpq-fe.h missing))" }] });
    // The same list is on the Environment read of the repository, since nothing was saved.
    expect(await readView(w)).toEqual(review);
  });
  it("removed: a check the repository's files hold that the AI left out, and its claim of no automated tests", async () => {
    const { review } = await run({}, { checks: [], noAutomatedTests: { looked: [] } });
    expect(review?.items).toEqual([{ kind: "removed", area: "check", text: "npm test", from: { kind: "ci", file: ".github/workflows/ci.yml" }, why: "AI said: no automated tests", words: "Removed: check `npm test` (from .github/workflows/ci.yml) (AI said: no automated tests)" }]);
  });
  it("removed: an install line the scan found; a claim with nothing removed is its own item", async () => {
    const dropped = await run({}, { install: [] });
    expect(dropped.review?.items.map((item) => [item.kind, item.area, item.text])).toEqual([["removed", "install", "npm ci"]]);
    const claim = await run({ scan: scanOf(COMMIT_API, { checks: [] }) }, { checks: [], noAutomatedTests: { looked: [] } });
    expect(claim.review?.items).toEqual([{ kind: "added", area: "claim", text: "", words: "Rovara's AI says this repository has no automated tests" }]);
  });
  it("changed: a check whose command changed under the same id, and a check that kept its command but changed what it reports", async () => {
    const swapped = await run({}, { checks: [{ id: "unit", label: "Unit tests", text: "npm run lint", kind: "test", why: "tests need a database" }] });
    expect(swapped.review?.items).toEqual([{ kind: "changed", area: "check", text: "npm run lint", before: "npm test", from: { kind: "ci", file: ".github/workflows/ci.yml" }, why: "tests need a database", words: "Changed: check `npm test` (from .github/workflows/ci.yml) -> `npm run lint` (tests need a database)" }]);
    const fields = await run({}, { checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "lint", reportPath: "x.xml" }] });
    expect(fields.review?.items).toMatchObject([{ kind: "changed", area: "check", text: "npm test", words: "Changed: check `npm test` (from .github/workflows/ci.yml): its kind, report path changed" }]);
  });
  it("against the saved revision, not the scan: what a person left out of it is not the AI's removal; what the AI drops from it is", async () => {
    const kept = await run({ saved: true, scan: scanOf(COMMIT_API, { install: [{ text: "npm ci", source: { kind: "scan", file: "package-lock.json" } }, { text: "npm run build", source: { kind: "scan", file: "package.json" } }] }) },
      { install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "unit", text: "npm test" }] });
    expect(kept.review).toBeUndefined();
    const dropped = await run({ saved: true }, { install: [], checks: [{ id: "unit", label: "unit", text: "npm test" }] });
    expect(dropped.review?.items.map((item) => [item.kind, item.text, item.from?.kind])).toEqual([["removed", "npm ci", "person"]]);
  });
  it("is bounded: ten items and the rest counted", async () => {
    const many = Array.from({ length: 13 }, (_, index) => ({ text: `make step-${index}` }));
    const { review } = await run({}, { install: [{ text: "npm ci" }, ...many] });
    expect(review?.items).toHaveLength(ENVIRONMENT_REVIEW_MAX);
    expect(review?.more).toBe(3);
  });
  it("a reason that looks like a value is not shown, and a repository that was saved has no review waiting", async () => {
    const odd = await run({}, { install: [{ text: "npm ci" }, { text: "make seed", why: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" }] });
    expect(odd.review?.items[0]).toMatchObject({ kind: "added", words: "Added by Rovara's AI: `make seed`" });
    expect(JSON.stringify(odd.review)).not.toContain("ghp_");
    const { w } = await run({ saved: true }, { install: [{ text: "npm ci" }, { text: "make seed" }] });
    expect(await readView(w)).toBeDefined();
    await w.save("api", 1, ["npm ci", "make seed"], [["unit", "npm test"]]);
    expect(await readView(w)).toBeUndefined();
  });
});

// Review round 3: against a saved version ANY line it lacks is listed (a person may have removed it on purpose), a reorder is a change, and nothing shown can hold a value.
describe("what a saved version lacks, a changed order, and the redactor", () => {
  const e2eScan = scanOf(COMMIT_API, { checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "ci", file: ".github/workflows/ci.yml" } }, { id: "e2e", label: "E2E", text: "npm run e2e", kind: "test", source: { kind: "ci", file: ".github/workflows/ci.yml" } }] });
  it("a check the person took out of the saved version, back from ci.yml: listed in words that say where it came from", async () => {
    const { review } = await run({ saved: true, scan: e2eScan }, { checks: [{ id: "unit", label: "unit", text: "npm test" }, { id: "e2e", label: "E2E", text: "npm run e2e" }] });
    expect(review?.items).toMatchObject([{ kind: "added", area: "check", text: "npm run e2e", from: { kind: "ci", file: ".github/workflows/ci.yml" }, words: "Not in your saved version, added (from .github/workflows/ci.yml): check `npm run e2e`" }]);
  });
  it("without a saved version, lines of the repository's files are the reference, not an addition", async () => {
    const { review } = await run({ scan: e2eScan }, { checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test" }, { id: "e2e", label: "E2E", text: "npm run e2e", kind: "test" }] });
    expect(review).toBeUndefined();
  });
  it("a reorder of the install lines is one `changed` item", async () => {
    const scan = scanOf(COMMIT_API, { install: [{ text: "npm ci", source: { kind: "scan", file: "package-lock.json" } }, { text: "npm run build", source: { kind: "scan", file: "package.json" } }] });
    const { review } = await run({ scan }, { install: [{ text: "npm run build" }, { text: "npm ci" }] });
    expect(review?.items).toEqual([{ kind: "changed", area: "install", text: "npm run build ; npm ci", before: "npm ci ; npm run build", words: "Changed: the order of the install lines" }]);
  });
  it("text and before are redacted too: a stored line that holds a value is never shown", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const base = { state: "ok" as const, lines: { install: [{ text: `echo ${token}`, source: { kind: "person" } }], checks: [] } };
    const review = reviewOf({ scan: undefined, base, install: [], checks: [], noAutomatedTests: false, why: new Map() });
    expect(review?.items).toHaveLength(1);
    expect(JSON.stringify(review)).not.toContain("ghp_");
  });
  it("SF-C: a check that shares its command with a kept check, saved without it, is listed as ADDED, not as a change", async () => {
    const scan = scanOf(COMMIT_API, { checks: [{ id: "unit", label: "unit", text: "npm test", source: { kind: "ci", file: "ci.yml" } }, { id: "unit-ci", label: "unit-ci", text: "npm test", source: { kind: "ci", file: "ci.yml" } }] });
    const { review } = await run({ saved: true, scan }, { checks: [{ id: "unit", label: "unit", text: "npm test" }, { id: "unit-ci", label: "unit-ci", text: "npm test" }] });
    expect(review?.items).toMatchObject([{ kind: "added", area: "check", words: "Not in your saved version, added (from ci.yml): check `npm test`" }]);
  });
  it("SF-D: a value is redacted BEFORE the clip, so a clip cannot leave a fragment of it", () => {
    const token = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const base = { state: "ok" as const, lines: { install: [{ text: `${"x".repeat(145)}${token}`, source: { kind: "person" } }], checks: [] } };
    const review = reviewOf({ scan: undefined, base, install: [], checks: [], noAutomatedTests: false, why: new Map() });
    expect(JSON.stringify(review)).not.toContain("ghp_");
  });
  it("SF-E: a reorder's before and text are clipped like the rest", () => {
    const lines = Array.from({ length: 40 }, (_, index) => ({ text: `${"y".repeat(150)}${index}`, source: { kind: "person" } }));
    const base = { state: "ok" as const, lines: { install: lines, checks: [] } };
    const review = reviewOf({ scan: undefined, base, install: [...lines].reverse(), checks: [], noAutomatedTests: false, why: new Map() });
    expect(review?.items).toHaveLength(1);
    expect(review?.items[0]?.before?.length).toBeLessThanOrEqual(165);
    expect(review?.items[0]?.text.length).toBeLessThanOrEqual(165);
  });
});
