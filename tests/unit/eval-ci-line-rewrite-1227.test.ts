// OP-FIX-PROOFWORDS 1227 (item 2): the customer's own eval line ("Eval (reported by your CI): passed, ...") is written by merge tracking (`writeEvalDescription`) and, like the "No CI ran" line, must survive every later rewrite of the
// description (`writeDescription`), which writes the whole text again. It used to be lost: the rewrite is made from the proof and knows no line of tracking's, and the eval entry says "announced", so nothing wrote it back.
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE, change, evalCiLine, when } from "@agentx/contracts";
import { DISAGREES, FOLLOW_UP, HEAD, live, pullRequest, world } from "../support/evidence-hold-world-1226.js";
import { ORG } from "../support/service-host.js";
import { verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { writeEvalDescription } from "../../packages/broker/src/core/ci-evidence/eval-ci.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";

const PASSED = evalCiLine({ outcome: "passed", counts: { passed: 12, failed: 0, skipped: 0 }, url: "https://ci.example.com/run/1" });
const FAILED = evalCiLine({ outcome: "failed", counts: { passed: 9, failed: 3, skipped: 0 } });
const said = (text: string, line: string) => text.split(`  - ${line}`).length - 1;

/** A world whose code host keeps the body it was given, settable, and the pull request's record in step with what Rovara wrote. */
async function setup() {
  const w = world({ host: true });
  w.vision.answer = DISAGREES;
  const l = await live(w);
  let body = "";
  const host = {
    kind: "fake",
    getChangeRequest: async () => ({ state: "open", headRevision: HEAD, body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }),
    changedFiles: async () => ({ files: [{ path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))", additions: 1, deletions: 0 }, { path: "test/route.test.ts", status: "added", patch: "@@ -0,0 +1 @@\n+test('status', () => {});", additions: 1, deletions: 0 }] }),
    updateChangeRequest: async (_r: unknown, u: { body: string }) => { body = u.body; w.bodies.push(u.body); },
  };
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", host as never);
  (w.deps as unknown as Record<string, unknown>)["codeHosts"] = registry;
  const sink = { host: host as never, store: w.store, companyId: ORG, workspaceId: "ws-1", repositoryId: "fx-node", number: 49, ref: { repository: { url: "https://github.com/acme/fx-node" }, id: "49", url: pullRequest.url } as never, scope: { orgId: ORG } as never, now: () => Date.now() };
  /** Another text from the same proof (the task's title, which the description's first line says, changed), so the whole description is written again. */
  let edition = 0;
  const rewrite = async (same = false) => {
    if (!same) edition += 1;
    (w.task as unknown as { title: string }).title = `Add a status route (edition ${edition})`;
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    const before = w.bodies.length;
    await verifyPublishedChanges(w.deps, w.task);
    return w.bodies.length > before;
  };
  const record = async () => (await pullRequestRecordOf({ store: w.store, companyId: ORG }, "ws-1", "fx-node", 49))!;
  return { w, l, host, sink, rewrite, body: () => body, record };
}

describe("the customer's eval line is kept through a rewrite of the description", () => {
  it("written, then the whole description is written again: the line stays, once, under the Proven line", async () => {
    const t = await setup();
    await verifyPublishedChanges(t.w.deps, t.w.task);
    expect(t.body()).toContain("**Proven** ");
    expect(await writeEvalDescription(t.sink, PASSED)).toBe("written");
    expect(said(t.body(), PASSED)).toBe(1);
    const first = t.body();
    expect(await t.rewrite()).toBe(true);
    expect(t.body()).not.toBe(first);
    expect(said(t.body(), PASSED)).toBe(1);
    const lines = t.body().split("\n");
    expect(lines[lines.findIndex((line) => line.startsWith("**Proven** ")) + 1]).toBe(`  - ${PASSED}`);
    // The record is in step with the host, so the next pass finds nothing to write.
    expect((await t.record()).body).toBe(t.body());
    expect(await t.rewrite(true)).toBe(false);
  });
  it("replaced by a new result, then rewritten: the new line stays and the old one is gone", async () => {
    const t = await setup();
    await verifyPublishedChanges(t.w.deps, t.w.task);
    await writeEvalDescription(t.sink, PASSED);
    await writeEvalDescription(t.sink, FAILED);
    await t.rewrite();
    expect(said(t.body(), FAILED)).toBe(1);
    expect(said(t.body(), PASSED)).toBe(0);
  });
  it("taken out when the head moved, then rewritten: the rewrite does not bring it back", async () => {
    const t = await setup();
    await verifyPublishedChanges(t.w.deps, t.w.task);
    await writeEvalDescription(t.sink, PASSED);
    expect(await writeEvalDescription(t.sink, undefined)).toBe("written");
    await t.rewrite();
    expect(t.body()).not.toContain("Eval (reported by your CI)");
    // Taken out on purpose: recorded as "" with the text, so no rewrite and no other writer brings it back.
    expect((await t.record()).evalCiLine).toBe("");
  });
  it("beside the No CI line: both stay, each once", async () => {
    const t = await setup();
    await verifyPublishedChanges(t.w.deps, t.w.task);
    await t.w.store.update({ key: pullRequestRecordKey(t.l.workspace, "fx-node", 49), ops: [change.set("noCiLine", true)], condition: when.present() });
    await writeEvalDescription(t.sink, PASSED);
    await t.rewrite();
    expect(said(t.body(), PASSED)).toBe(1);
    expect(said(t.body(), PULL_REQUEST_NO_CI_RAN_LINE)).toBe(1);
  });
  it("a description a person edited is left alone by the rewrite", async () => {
    const t = await setup();
    await verifyPublishedChanges(t.w.deps, t.w.task);
    await writeEvalDescription(t.sink, PASSED);
    const edited = `${t.body()}\nA person wrote this.`;
    await t.host.updateChangeRequest(t.sink.ref, { body: edited });
    expect(await t.rewrite()).toBe(false);
    expect(t.body()).toBe(edited);
  });
});
