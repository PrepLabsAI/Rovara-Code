// N4 (zero-setup browser proof): the build step's use of the login-bypass judge (contracts/src/login-bypass.ts). The judge's own cases are tests/unit/login-bypass.test.ts; here: the diff reader marks the files, the decision
// gives the coder ONE turn and then stops, the block is a code fault Rovara sends back by itself (and a fixed stop the second time), and the owner sees the fixed words.
import { describe, expect, it } from "vitest";
import {
  AUTO_FIX_CODE_CLASS, LOGIN_BYPASS_REVIEW_PREFIX, LOGIN_BYPASS_REVIEW_QUESTION, LOGIN_BYPASS_UNCHECKED_WORDS, LOGIN_BYPASS_WORDS, WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, autoFixDecision, blockWorkflow, createWorkflowSnapshot, loginBypassProblem, sendBackProblems, wholeTaskSpendUsd, workflowSendBackOffered,
  type LoginBypassFinding, type WorkflowLoginBypass,
} from "@agentx/contracts";
import { autoFixCodeSentence } from "../../packages/broker/src/developer/autofix-messages.js";
import { reviewPrompt } from "../../packages/broker/src/core/build-step/prompts.js";
import { builtLoginBypass, decideLoginBypass, loginBypassFindingsOf, withLoginBypass } from "../../packages/broker/src/core/build-step/login-bypass-gate.js";
import { assessRisk } from "../../packages/broker/src/core/proof/risk.js";
import { parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import type { ChangedFileEntry } from "../../packages/broker/src/core/proof/verification-report.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const NOW = "2026-12-10T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const FIRST = "a".repeat(64);
const SECOND = "b".repeat(64);
const FOUND: LoginBypassFinding[] = [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }];

const workspaceDiff = (...sections: string[]): string => ["## app", "### status", "### diff", ...sections].join("\n");
const patch = (path: string, ...lines: string[]): string => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", ...lines].join("\n");

describe("the diff reader marks the files that add a way past sign-in", () => {
  it("marks a file by what the diff ADDS, and leaves a bypass the repository already has alone", () => {
    const read = parseChangedFiles(workspaceDiff(
      patch("src/auth/session.ts", "+  if (process.env.E2E_LOGIN) return adminUser;"),
      patch("src/old.ts", " if (process.env.E2E_LOGIN) return adminUser;", "+export const x = 1;"),
      patch("test/helpers.ts", "+if (process.env.E2E_LOGIN) return adminUser;"),
      patch("src/auth/middleware.ts", "+  if (!req.user) return res.status(401).end();", "+  next();"),
    ));
    const marked = Object.fromEntries(read.files.map((file) => [file.path, file.loginBypass]));
    expect(marked).toEqual({ "src/auth/session.ts": ["auth_skip_flag"], "src/old.ts": undefined, "test/helpers.ts": undefined, "src/auth/middleware.ts": undefined });
    expect(loginBypassFindingsOf(read.files)).toEqual(FOUND);
  });

  it("an added local auth address in an example env file is a note in the risk, not a finding; in a real env file it is a finding", () => {
    const read = parseChangedFiles(workspaceDiff(
      patch(".env.example", "+NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"),
      patch(".env.production", "+NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"),
      patch("README.md", " # p", "+Set up the emulator."),
    ));
    expect(Object.fromEntries(read.files.map((file) => [file.path, file.localAuthExample]))).toEqual({ ".env.example": true, ".env.production": undefined, "README.md": undefined });
    expect(loginBypassFindingsOf(read.files)).toEqual([{ path: ".env.production", kind: "stand_in_switch" }]);
    const reasons = assessRisk({ changedFiles: read.files.filter((file) => file.path === ".env.example"), changedFilesComplete: true, report: { reviewOnly: false, passed: [{ label: "Unit tests" }], failed: [], notChecked: [], testsAdded: [] }, acceptedFindings: [], securityFindings: 0, candidateDigest: FIRST }).reasons;
    expect(reasons).toContain("Added a local auth emulator address to .env.example, an example file that nothing runs from.");
  });

  it("a README line passes on the broker's reader as it does on the worker's; a shipped test route and a CI note are read the same", () => {
    const read = parseChangedFiles(workspaceDiff(
      patch("README.md", "+Set FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 or if (process.env.SKIP_AUTH) return adminUser;"),
      patch(".github/workflows/ci.yml", "+        run: export FIREBASE_AUTH_EMULATOR_HOST=localhost:9099"),
      ["diff --git a/app/api/test/login/route.ts b/app/api/test/login/route.ts", "new file mode 100644", "--- /dev/null", "+++ b/app/api/test/login/route.ts", "@@ -0,0 +1 @@", "+import { signSession } from '@/lib/session';"].join("\n"),
    ));
    expect(loginBypassFindingsOf(read.files).map((finding) => finding.path)).toEqual(["app/api/test/login/route.ts", "app/api/test/login/route.ts"]);
    expect(Object.fromEntries(read.files.map((file) => [file.path, file.localAuthExample]))).toEqual({ "README.md": undefined, ".github/workflows/ci.yml": true, "app/api/test/login/route.ts": undefined });
    const reasons = assessRisk({ changedFiles: read.files.filter((file) => file.localAuthExample === true), changedFilesComplete: true, report: { reviewOnly: false, passed: [{ label: "Unit tests" }], failed: [], notChecked: [], testsAdded: [] }, acceptedFindings: [], securityFindings: 0, candidateDigest: FIRST }).reasons;
    expect(reasons).toContain("Added a local auth emulator address to .github/workflows/ci.yml, which sets up the tests.");
  });

  it("marks a new untracked file named like Rovara's sandbox helper", () => {
    const text = ["## app", "### status", "?? test/rovara-session.mjs", "### diff", ""].join("\n");
    expect(loginBypassFindingsOf(parseChangedFiles(text).files)).toEqual([{ path: "test/rovara-session.mjs", kind: "session_helper_file" }]);
  });
});

describe("the one extra turn, then the stop", () => {
  const kept = (digest: string, turnGiven = false): WorkflowLoginBypass => ({ candidateDigest: digest, files: FOUND, turnGiven });

  it("nothing found: nothing to keep (and a record from earlier code is dropped)", () => {
    expect(decideLoginBypass(undefined, FIRST, [])).toEqual({ record: undefined });
    expect(decideLoginBypass(kept(FIRST), SECOND, [])).toEqual({ record: null });
  });

  it("found the first time: the coder's turn (blocked as a fault the code fixes)", () => {
    expect(decideLoginBypass(undefined, FIRST, FOUND)).toEqual({ record: { candidateDigest: FIRST, files: FOUND, turnGiven: false }, block: "added" });
  });

  it("found again in the same code (a rerun of the checks): still the first turn, not the stop", () => {
    expect(decideLoginBypass(kept(FIRST), FIRST, FOUND)).toMatchObject({ block: "added", record: { turnGiven: false } });
  });

  it("found in other code than the turn was given for: the final stop", () => {
    expect(decideLoginBypass(kept(FIRST), SECOND, FOUND)).toEqual({ record: { candidateDigest: SECOND, files: FOUND, turnGiven: true }, block: "stopped" });
  });

  it("a stop stays a stop", () => {
    expect(decideLoginBypass(kept(SECOND, true), SECOND, FOUND)).toMatchObject({ block: "stopped" });
  });
});

describe("the second layer: the reviewers are asked", () => {
  it("every review request carries the question, with the words a finding starts with, beside the other questions", () => {
    for (const roles of [["CRITIC"], ["SECURITY"], ["CRITIC", "SECURITY"]] as const) {
      const prompt = reviewPrompt({ candidateDigest: FIRST, roles, testChangeQuestion: "TEST QUESTION" });
      expect(prompt).toContain(LOGIN_BYPASS_REVIEW_QUESTION);
      expect(prompt).toContain("TEST QUESTION");
    }
    expect(LOGIN_BYPASS_REVIEW_QUESTION).toContain(`"${LOGIN_BYPASS_REVIEW_PREFIX}"`);
    expect(LOGIN_BYPASS_REVIEW_QUESTION).toContain("outside the tests");
  });
});

describe("builtLoginBypass reads the task's own diff", () => {
  const deps = { companyId: TEST_COMPANY, log: () => undefined } as unknown as TaskFlowDeps;
  const task = { taskId, workspaceId: "w" } as unknown as TaskRecord;
  const workflow = (loginBypass?: WorkflowLoginBypass) => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), ...(loginBypass === undefined ? {} : { loginBypass }) });
  const read = (files: ChangedFileEntry[], complete = true) => async () => ({ files, complete });
  const flagged: ChangedFileEntry = { repository: "app", path: "src/auth/session.ts", loginBypass: ["auth_skip_flag"] };

  it("blocks a flagged build", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, read([flagged]))).toMatchObject({ block: "added" });
  });
  it("lets a clean build go on", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, read([{ repository: "app", path: "src/a.ts" }]))).toEqual({ record: undefined });
  });
  it("a host with no diff reader wired at all leaves the change to the worker's own check", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, async () => undefined)).toBeUndefined();
  });
  it("fails CLOSED when the diff cannot be read: held for a person, never a pass", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, read([], false))).toEqual({ record: undefined, block: "unchecked" });
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, async () => { throw new Error("boom"); })).toEqual({ record: undefined, block: "unchecked" });
    // The held build keeps the task's earlier record as it is.
    expect(await builtLoginBypass(deps, task, workflow({ candidateDigest: FIRST, files: FOUND, turnGiven: false }), SECOND, read([], false))).toEqual({ record: undefined, block: "unchecked" });
  });
  it("a cut-short diff that shows no file is held; one that shows a clean file is held too (the rest is unseen)", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, read([{ repository: "app", path: "src/a.ts" }], false))).toEqual({ record: undefined, block: "unchecked" });
  });
  it("still judges a diff that is cut short, by the files it does show", async () => {
    expect(await builtLoginBypass(deps, task, workflow(), FIRST, read([flagged], false))).toMatchObject({ block: "added" });
  });
  it("keeps, drops or leaves the record", () => {
    const base = workflow();
    const record = { candidateDigest: FIRST, files: FOUND, turnGiven: false };
    const withRecord = withLoginBypass(base, record);
    expect(withRecord.loginBypass).toEqual(record);
    expect(withLoginBypass(withRecord, undefined).loginBypass).toEqual(record);
    expect(Object.hasOwn(withLoginBypass(withRecord, null), "loginBypass")).toBe(false);
  });
});

describe("the block is a code fault Rovara sends back once, then a stop a person decides", () => {
  const blocked = (reason: string, loginBypass: WorkflowLoginBypass): ReturnType<typeof WorkflowSnapshotSchema.parse> => {
    const verifying = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING" });
    return WorkflowSnapshotSchema.parse({ ...blockWorkflow(verifying, reason, NOW), loginBypass });
  };
  const budget = { enabled: true, spend: { spentUsd: wholeTaskSpendUsd(1), roundEstimateUsd: 3, capUsd: 15 }, dayBudgetHasRoom: true, baselineRequests: 1 };
  const first = blocked(WORKFLOW_BLOCK_REASONS.loginBypassAdded, { candidateDigest: FIRST, files: FOUND, turnGiven: false });
  const last = blocked(WORKFLOW_BLOCK_REASONS.loginBypassStopped, { candidateDigest: SECOND, files: FOUND, turnGiven: true });

  it("both blocks start with the fixed words", () => {
    expect(WORKFLOW_BLOCK_REASONS.loginBypassAdded.startsWith(LOGIN_BYPASS_WORDS)).toBe(true);
    expect(WORKFLOW_BLOCK_REASONS.loginBypassStopped.startsWith(LOGIN_BYPASS_WORDS)).toBe(true);
    expect(LOGIN_BYPASS_WORDS).toBe("This change adds a way to skip sign-in outside tests. Rovara will not open it.");
  });

  it("the first is sent back to coding by Rovara itself, within the usual limits", () => {
    expect(AUTO_FIX_CODE_CLASS["login-bypass-added"]).toBe("code");
    expect(autoFixDecision(first, {}, budget)).toEqual({ action: "SEND_BACK", codes: ["login-bypass-added"] });
    expect(workflowSendBackOffered(first)).toBe(true);
    expect(autoFixDecision(first, {}, { ...budget, dayBudgetHasRoom: false })).toMatchObject({ action: "ASK", reason: "day-budget" });
  });

  it("the second is a person's: Rovara asks and sends nothing back by itself", () => {
    expect(AUTO_FIX_CODE_CLASS["login-bypass-stopped"]).toBe("person");
    expect(autoFixDecision(last, {}, budget)).toEqual({ action: "ASK", reason: "needs-a-person", codes: ["login-bypass-stopped"] });
    // The owner may still send it back, to have it removed.
    expect(workflowSendBackOffered(last)).toBe(true);
  });

  it("tells the coder each file, in fixed words with the file's own name, and the card says it in plain words", () => {
    expect(sendBackProblems(first).map((problem) => problem.text)).toEqual(FOUND.map(loginBypassProblem));
    expect(autoFixCodeSentence("login-bypass-added")).toBe(LOGIN_BYPASS_WORDS);
    expect(autoFixCodeSentence("login-bypass-stopped").startsWith(LOGIN_BYPASS_WORDS)).toBe(true);
  });
});


describe("the held build says so in fixed words and goes to a person", () => {
  const verifying = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING" });
  const held = blockWorkflow(verifying, WORKFLOW_BLOCK_REASONS.loginBypassUnchecked, NOW);
  const budget = { enabled: true, spend: { spentUsd: wholeTaskSpendUsd(1), roundEstimateUsd: 3, capUsd: 15 }, dayBudgetHasRoom: true, baselineRequests: 1 };

  it("says it could not check, and is held for a person", () => {
    expect(WORKFLOW_BLOCK_REASONS.loginBypassUnchecked).toBe(LOGIN_BYPASS_UNCHECKED_WORDS);
    expect(LOGIN_BYPASS_UNCHECKED_WORDS).toContain("couldn't check");
    expect(LOGIN_BYPASS_UNCHECKED_WORDS).toContain("held for a person");
  });

  it("Rovara asks and never sends it back by itself; the owner may send it back for a fresh look", () => {
    expect(AUTO_FIX_CODE_CLASS["login-bypass-unchecked"]).toBe("person");
    expect(autoFixDecision(held, {}, budget)).toEqual({ action: "ASK", reason: "needs-a-person", codes: ["login-bypass-unchecked"] });
    expect(workflowSendBackOffered(held)).toBe(true);
    expect(autoFixCodeSentence("login-bypass-unchecked")).toBe(LOGIN_BYPASS_UNCHECKED_WORDS);
  });
});
