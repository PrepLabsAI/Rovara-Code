// Code's audit write sites and the action list of the event formats (`CODE_AUDIT_ACTIONS` in the Code API package). The list says it holds the actions Code itself emits, so this test reads the broker's
// source for every action name written next to an `action` member and fails when one is neither in the list nor in one of two explicit allow-lists: names that are not audit events (they key spending
// requests or tag session controls), and the learning ("lesson.*") family, which is left out of the list for now. A new audit action in the broker therefore forces an edit of the list, or a named exception here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CODE_AUDIT_ACTIONS } from "@preplabsai/rovara-code-api";

/** Names written next to an `action` member that are not audit events: spending-request keys, a session-control tag, and the names of log lines (their `event` field shares the line with an `action` field). */
const NOT_AUDIT = new Set([
  "automation.run", "machine.start", "model.call", "session.message_sent", "task.start",
  "github_webhook.accepted", "pull_request.acceptance_cancelled", "signin.refused", "task_action.answered", "task_flow.audit_failed", "workflow.broker_handoff",
]);
/** The learning family: left out of the list for now (its write sites move on their own). */
const LESSONS_LATER = /^lesson\./u;

const sources = (): string[] => execFileSync("git", ["ls-files", "packages/broker/src"], { encoding: "utf8" }).split("\n").filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && !/\.test\.ts$/u.test(file));

/** Every dotted name written on a line that has an `action` member or parameter, with the file it is in. */
function actionLiterals(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sources()) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!/\baction\??\s*:/u.test(line)) continue;
      for (const match of line.matchAll(/"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/gu)) if (!found.has(match[1]!)) found.set(match[1]!, file);
    }
  }
  return found;
}

describe("the audit action list covers Code's audit write sites", () => {
  const known = new Set<string>(CODE_AUDIT_ACTIONS);
  it("finds the write sites it is meant to read (a scan that finds nothing would pass anything)", () => {
    const found = actionLiterals();
    expect(found.size).toBeGreaterThan(100);
    for (const action of ["task.started", "pull_request.merged", "tracker.account_unlinked", "mcp_server.removed", "lesson.promoted"]) expect(found.has(action), action).toBe(true);
  });

  it("has every action a write site names, apart from the two allow-lists", () => {
    const missing = [...actionLiterals()].filter(([action]) => !known.has(action) && !NOT_AUDIT.has(action) && !LESSONS_LATER.test(action)).map(([action, file]) => `${action} (${file})`);
    expect(missing).toEqual([]);
  });

  it("names no action that is both in the list and an allow-list, and no lesson action", () => {
    expect(CODE_AUDIT_ACTIONS.filter((action) => NOT_AUDIT.has(action) || LESSONS_LATER.test(action))).toEqual([]);
  });

  it("holds no action that no write site names any more (a list entry whose write site was deleted)", () => {
    const found = actionLiterals();
    expect(CODE_AUDIT_ACTIONS.filter((action) => !found.has(action))).toEqual([]);
  });
});
