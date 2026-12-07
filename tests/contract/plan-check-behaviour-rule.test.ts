// FABLE-FIX-DESIGN-1207 2.1 (owner D1): a plan proves what code DOES by running something. A check that only reads a code file is refused by the worker's reader, inside the same run, with the words
// that tell the planner what to do; the same plan with a test check is accepted. Text checks on a document, a comment, a constant, a config value or a "Not changing" line stay fine.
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

describe("the reader refuses a check that only reads code text (2.1)", () => {
  it("refuses the M2 shape (a text check on server.js proving what the server does) with the sentence that says what to do", () => {
    const errors = errorsOf(m2Plan(), [textCheck(), testCheck]);
    expect(errors.some((line) => line.includes("reads the text of the code file server.js") && line.includes("by running it"))).toBe(true);
    expect(errors.join("\n")).toContain("claim 1");
  });

  it("refuses a grep and an awk over a code file the same way", () => {
    for (const command of [{ executable: "grep", args: ["-q", "/debug/orders", "server.js"] }, { executable: "awk", args: ["/debug/ { f=1 } END { exit !f }", "server.js"] }]) {
      const errors = errorsOf(m2Plan(), [{ label: "Route present", cwd: FOLDER, ...command, proves: ["1"] }, testCheck]);
      expect(errors.some((line) => line.includes("reads the text of the code file")), JSON.stringify(command)).toBe(true);
    }
  });

  it("accepts the same plan once its proof is the test that runs (the plan keeps its tests)", () => {
    expect(errorsOf(m2Plan(), [testCheck])).toEqual([]);
  });

  it("keeps a text check for a README, a config value, a comment or constant, and a Not changing line", () => {
    const plan = planDocument({
      claims: [
        { id: "1", text: "The README says how to run the server.", evidence: [{ kind: "code", path: "README.md", startLine: 1, endLine: 5, note: "Docs." }] },
        { id: "2", text: "A comment 'retry up to three times' is at the top of server.js.", evidence: [{ kind: "code", path: "server.js", startLine: 1, endLine: 5, note: "Top of file." }] },
        { id: "3", text: "The default port is set to 8080 in config.json." },
      ],
      notChanging: ["The refund flow stays as it is."], decisions: [],
    });
    const checks = [
      { label: "README line", kind: "file-contains", cwd: FOLDER, path: "README.md", text: "npm start", proves: ["1"] },
      { label: "Comment is there", kind: "file-contains", cwd: FOLDER, path: "server.js", text: "retry up to three times", proves: ["2"] },
      { label: "Port value", kind: "file-contains", cwd: FOLDER, path: "config.json", text: "8080", proves: ["3"] },
      { label: "Refund flow untouched", kind: "file-contains", cwd: FOLDER, path: "src/refund.js", text: "export function refund", proves: ["nc1"] },
    ];
    expect(errorsOf(plan, checks)).toEqual([]);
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
});
