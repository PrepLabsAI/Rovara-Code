// Owner decision 12-13: the worker marks the checks an approved docs fake answered (docs-fake-marks.ts), per check, from the fake's own ledger summary; it fails closed to the strict label, and a general fake that also
// answered a check takes the service mark away.
import { describe, expect, it } from "vitest";
import type { CheckEntry } from "@agentx/contracts";
import { isDocsFixtureSet, withDocsFakeMarks } from "../../packages/worker/src/docs-fake-marks.js";
import type { FakeUsagePort } from "../../packages/worker/src/fake-usage.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { fakeDependencyIdsOf } from "../../packages/broker/src/core/test-env/fixture-lookup.js";
import { detectOutsideApi } from "../../packages/environment/src/env-detect/outside-api.js";

const entry = (id: string, after: CheckEntry["after"] = "passed"): CheckEntry => ({ id, label: id, source: "project", before: "passed", after, class: "passing", output: "", durationMs: 1 });
const summary = (calls: number, trusted = true) => ({ schemaVersion: 1 as const, trusted, matched: calls, unmatched: 0, synthesized: 0, faults: 0, foreign: 0 });
const DOCS = [{ id: "stripe", service: "Stripe" }];

/** Runners whose commands make the fake answer `callsBy[checkId]` calls; the usage port reads the running total. */
function world(callsBy: Record<string, number>, options: { unreadable?: boolean } = {}) {
  let total = 0;
  let current = "";
  const base: CheckRunners = {
    beginCheck(id: string) { current = id; },
    runProjectCommand: () => { total += callsBy[current] ?? 0; return Promise.resolve({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }); },
    runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
  };
  const read: FakeUsagePort = () => Promise.resolve([{ id: "stripe", summary: options.unreadable === true ? undefined : summary(total) }]);
  return { runners: withDocsFakeMarks(base, { fakes: DOCS, read }) };
}
async function run(runners: CheckRunners, ids: string[]): Promise<void> {
  for (const id of ids) { runners.beginCheck?.(id); await runners.runProjectCommand({} as never, new AbortController().signal); }
}

describe("marking the checks an approved docs fake answered", () => {
  it("marks only the checks whose commands the fake answered, with the service", async () => {
    const { runners } = world({ "readiness:0": 2, "readiness:1": 0 });
    await run(runners, ["readiness:0", "readiness:1"]);
    expect(runners.markEntries!([entry("readiness:0"), entry("readiness:1")])).toEqual([{ ...entry("readiness:0"), madeByRovara: true, docsFake: "Stripe" }, entry("readiness:1")]);
  });

  it("marks a failed or timed-out result too, and never a check that did not run", async () => {
    const { runners } = world({ "readiness:0": 1, "readiness:1": 1, "readiness:2": 1 });
    await run(runners, ["readiness:0", "readiness:1", "readiness:2"]);
    const marked = runners.markEntries!([entry("readiness:0", "failed"), entry("readiness:1", "timed_out"), entry("readiness:2", "not_run")]);
    expect(marked.map((item) => [item.madeByRovara, item.docsFake])).toEqual([[true, "Stripe"], [true, "Stripe"], [undefined, undefined]]);
  });

  it("fails closed: a ledger that cannot be read marks the check Made by Rovara with NO service, so it keeps the strict reading", async () => {
    const { runners } = world({ "readiness:0": 1 }, { unreadable: true });
    await run(runners, ["readiness:0"]);
    expect(runners.markEntries!([entry("readiness:0")])).toEqual([{ ...entry("readiness:0"), madeByRovara: true }]);
  });

  it("an untrusted summary is unreadable, and a round with no docs fake is left exactly as it was", async () => {
    const untrusted: FakeUsagePort = () => Promise.resolve([{ id: "stripe", summary: summary(1, false) }]);
    const base = { runProjectCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }) } as unknown as CheckRunners;
    const marked = withDocsFakeMarks(base, { fakes: DOCS, read: untrusted });
    marked.beginCheck?.("readiness:0");
    await marked.runProjectCommand({} as never, new AbortController().signal);
    expect(marked.markEntries!([entry("readiness:0")])[0]).toMatchObject({ madeByRovara: true });
    expect(marked.markEntries!([entry("readiness:0")])[0]).not.toHaveProperty("docsFake");
    expect(withDocsFakeMarks(base, { fakes: [], read: untrusted })).toBe(base);
  });

  it("a fixture set counts as a docs set only when it is imported and names its source page", () => {
    expect(isDocsFixtureSet(JSON.stringify({ origin: "imported", source: { url: "https://docs.stripe.com/api/x" } }))).toBe(true);
    expect(isDocsFixtureSet(JSON.stringify({ origin: "imported" }))).toBe(false);
    expect(isDocsFixtureSet(JSON.stringify({ origin: "recorded", source: { url: "https://x.example.com/" } }))).toBe(false);
    expect(isDocsFixtureSet("not json")).toBe(false);
    expect(isDocsFixtureSet(undefined)).toBe(false);
  });
});

describe("the detector and the lookup ids", () => {
  it("reports http: candidates for the outside APIs a project calls, with the base-address variable names, and nothing otherwise", async () => {
    const files: Record<string, string> = { "src/pay.ts": 'import Stripe from "stripe";\nconst stripe = new Stripe(k, { host: process.env.STRIPE_API_BASE });\nstripe.charges.create({});' };
    const repo = { paths: Object.keys(files), read: (path: string) => Promise.resolve(files[path]) };
    const found = await detectOutsideApi({ repo } as never);
    expect(found.dependencies).toMatchObject([{ family: "http:api.stripe.com", kind: "http_api", strength: "used", hints: { envNames: ["STRIPE_API_BASE"], seenBy: ["outside-api"] } }]);
    expect(await detectOutsideApi({ repo: { paths: ["a.ts"], read: () => Promise.resolve("export const x = 1;") } } as never)).toEqual({});
  });

  it("names the dependency ids of the candidates a fake can be filed for (a host with no table entry under its own name)", () => {
    expect(fakeDependencyIdsOf([{ family: "http:api.stripe.com" }, { family: "http:api.example-pay.com" }, { family: "postgres" }, { family: "http:api.twilio.com" }])).toEqual(["stripe", "api-example-pay-com", "twilio"]);
  });
});
