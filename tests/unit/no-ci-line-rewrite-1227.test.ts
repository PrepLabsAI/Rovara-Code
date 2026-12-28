// Owner 2026-12-27: the description's line "No CI ran on this pull request" is written by merge tracking (`core/merge/no-ci-line.ts`) and every later rewrite of the description keeps it while the pull request's record says it is there.
import { describe, expect, it } from "vitest";
import { PULL_REQUEST_NO_CI_RAN_LINE, change, when } from "@agentx/contracts";
import { DISAGREES, FOLLOW_UP, live, taskId, world } from "../support/evidence-hold-world-1226.js";
import { verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { withNoCiRanLine } from "../../packages/broker/src/core/proof/pull-request-body.js";

const said = (text: string) => text.split(PULL_REQUEST_NO_CI_RAN_LINE).length - 1;

describe("a rewrite of the description", () => {
  it.each([[true, 1], [false, 0], [undefined, 0]] as const)("with the record's noCiLine %s, says it %i time(s)", async (noCiLine, times) => {
    expect(taskId).toBeTruthy();
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    if (noCiLine !== undefined) await w.store.update({ key: pullRequestRecordKey(l.workspace, "fx-node", 49), ops: [change.set("noCiLine", noCiLine)], condition: when.present() });
    const written = w.bodies.length;
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.bodies.length).toBeGreaterThan(written);
    expect(said(l.body())).toBe(times);
    // A second pass finds the same text: nothing more is written.
    await w.store.update({ key: verifiedFilesKey(l.workspace, FOLLOW_UP.digest), ops: [change.set("descriptionPending", [49]), change.set("descriptionTries", 0)], condition: when.present() });
    const again = w.bodies.length;
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.bodies.length).toBe(again);
  });
  it("only Rovara's own line is ever taken out", () => {
    expect(withNoCiRanLine(`Quote.\n  - ${PULL_REQUEST_NO_CI_RAN_LINE}`, false)).toEqual({ kind: "same" });
    expect(withNoCiRanLine("Quote.", true)).toEqual({ kind: "no_block" });
  });
});
