// Code's audit write sites and the action list of the event formats (`CODE_AUDIT_ACTIONS` in the Code API package). A write site cannot name an action that is not in the list: the audit port types `AuditEvent.action` as
// `CodeAuditAction`, so `tsc -b` refuses it. Two things the compiler cannot see are held here: a cast that would defeat that proof, and a list entry that no write site names any more (a stale entry).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CODE_AUDIT_ACTIONS } from "@preplabsai/rovara-code-api";

const sources = (): string[] => execFileSync("git", ["ls-files", "packages"], { encoding: "utf8" }).split("\n")
  .filter((file) => /^packages\/[^/]+\/src\/.*\.ts$/u.test(file) && !file.endsWith(".d.ts") && !/\.test\.ts$/u.test(file));
const LIST_MODULE = "packages/code-api/src/events/audit-actions.ts";

/** Families whose names a write site builds from a template over a typed union (`saved_env.${entry.action}`): the compiler checks each name; here only that the template still exists. */
const TEMPLATED = ["browser_testing.", "decision.", "mcp_server.", "saved_env.", "setup_repair.", "upkeep.", "wiki_build."];

describe("the audit action list and Code's audit write sites", () => {
  const blob = sources().filter((file) => file !== LIST_MODULE).map((file) => readFileSync(file, "utf8")).join("\n");

  it("reads the write sites it is meant to read (a scan that finds nothing would pass anything)", () => {
    expect(sources().length).toBeGreaterThan(300);
    for (const action of ["task.started", "pull_request.merged", "tracker.account_unlinked", "mcp_server.removed", "lesson.promoted", "signin.succeeded"]) expect(blob.includes(`"${action}"`), action).toBe(true);
  });

  it("holds no action that no write site names any more (a list entry whose write site was deleted)", () => {
    const stale = CODE_AUDIT_ACTIONS.filter((action) => !blob.includes(`"${action}"`) && !TEMPLATED.some((prefix) => action.startsWith(prefix) && blob.includes(`\`${prefix}$\{`)));
    expect(stale).toEqual([]);
  });

  it("has no cast that would let a name outside the list through the compiler's proof", () => {
    const cast = /\bas\s+(?:CodeAuditAction|AuditEvent\["action"\]|AuditEventV2\["action"\])/u;
    expect(sources().filter((file) => file !== LIST_MODULE && cast.test(readFileSync(file, "utf8")))).toEqual([]);
  });
});
