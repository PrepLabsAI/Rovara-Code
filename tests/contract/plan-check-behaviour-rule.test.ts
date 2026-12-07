// FABLE-FIX-DESIGN-1207 2.1 (owner D1): a plan proves what code DOES by running something. A check that only reads a code file is refused by the broker's plan lint (proof-equivalent-code.test.ts); the worker's reader
// does not refuse it (review of #1939: a false positive there stops the task). The shared rule (contracts) is tested here: text checks on a document, a comment, a constant, a config value or a "Not changing" line stay fine.
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, claimsProvedByReadingCode, codeFilesReadBy, parsePlanDocument, type PlanDocument } from "@agentx/contracts";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const FOLDER = "workspace/orders";
const worker = { kind: "plan" as const };

/** The M2 plan from the beta record, redacted: the claim is about what the server DOES; the checks read the text of server.js. */
const m2Plan = (): PlanDocument => planDocument({
  claims: [
    { id: "1", text: "GET /debug/orders returns every order and needs no sign-in.", evidence: [{ kind: "code", path: "server.js", startLine: 1, endLine: 20, note: "The routes are here." }] },
    { id: "2", text: "A test covers the new route." },
  ],
  notChanging: ["The refund flow stays as it is."],
  decisions: [],
});

const textCheck = (extra: Record<string, unknown> = {}) => ({ label: "The route is in server.js", kind: "file-contains", cwd: FOLDER, path: "server.js", text: "/debug/orders", proves: ["1"], expectOnBase: "fail", ...extra });
const testCheck = { label: "The new test passes", cwd: FOLDER, executable: "node", args: ["--test", "test/orders.test.mjs"], proves: ["1", "2"], expectOnBase: "fail" };
const errorsOf = (plan: PlanDocument, checks: unknown[]): string[] => {
  const result = parsePlanDocument(planAnswer(plan, { checks: { checks } as never }), worker);
  return result.ok ? [] : result.errors;
};

describe("the worker's reader does not stop a task over a code-text check (2.1)", () => {
  // A false positive in the worker's format retry would stop a whole task, so the rule lives in the broker's plan lint (a revisable note that drops the check, `plan-quality.ts`), not here.
  it("accepts the M2 shape: the broker's lint is what refuses it", () => {
    expect(errorsOf(m2Plan(), [textCheck(), testCheck])).toEqual([]);
  });
  it("accepts a grep and an awk over a code file, and the same plan with a test check", () => {
    for (const command of [{ executable: "grep", args: ["-q", "/debug/orders", "server.js"] }, { executable: "awk", args: ["/debug/ { f=1 } END { exit !f }", "server.js"] }]) {
      expect(errorsOf(m2Plan(), [{ label: "Route present", cwd: FOLDER, ...command, proves: ["1"] }, testCheck]), JSON.stringify(command)).toEqual([]);
    }
    expect(errorsOf(m2Plan(), [testCheck])).toEqual([]);
  });
});

describe("the shared rule (contracts), which the broker's lint also asks", () => {
  it("names the code files a reader reads, and never a pattern", () => {
    expect(codeFilesReadBy({ executable: "grep", args: ["-q", "app.js", "README.md"] })).toEqual([]);
    expect(codeFilesReadBy({ executable: "grep", args: ["-q", "x", "public/app.js"] })).toEqual(["public/app.js"]);
    const builtin = builtinFileCheckCommand({ kind: "file-contains", cwd: FOLDER, path: "src/a.ts", text: "x" });
    expect(codeFilesReadBy(builtin, "src/a.ts")).toEqual(["src/a.ts"]);
  });

  it("lists the claims such a check may not prove: behaviour, not text of a comment or constant", () => {
    const claims = [{ id: "1", text: "The server returns every order." }, { id: "2", text: "A comment 'x' is at the top of src/a.ts." }, { id: "nc1", text: "stays" }];
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: ["src/a.ts"], claims }).map((claim) => claim.id)).toEqual(["1"]);
    expect(claimsProvedByReadingCode({ reads: false, codeFiles: ["src/a.ts"], claims })).toEqual([]);
  });

  // Found on the plan corpus (#1939 CI): the planner splits "agent.py has a one-line module docstring" into sub-claims that do not repeat the word or the file. They are the same text.
  it("a sub-claim of a text requirement is about the same text, and a sub-claim of a behaviour claim is not", () => {
    const docstring = "agent.py has a one-line module docstring at the top.";
    const parts = [{ id: "2.1", text: "First statement is a single-line triple-quoted docstring.", ancestors: [docstring] }, { id: "2.1.1", text: "In src/pkg/agent.py line 1.", ancestors: ["First statement is a single-line triple-quoted docstring.", docstring] }];
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: ["src/pkg/agent.py"], claims: parts })).toEqual([]);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: ["src/pkg/other.py"], claims: parts }).map((claim) => claim.id)).toEqual(["2.1", "2.1.1"]);
    const behaviour = [{ id: "1.1", text: "In src/pkg/agent.py line 1.", ancestors: ["The agent returns the docstring to a user."] }, { id: "1.2", text: "The docstring is shown when a user asks.", ancestors: [docstring] }];
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: ["src/pkg/agent.py"], claims: behaviour }).map((claim) => claim.id)).toEqual(["1.1", "1.2"]);
  });
});
