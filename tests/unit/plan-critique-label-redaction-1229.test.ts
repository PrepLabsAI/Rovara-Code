// r19a (12-29): "Check Existing cache tests still pass: './.venv/bin/pytest' does not exist in the repo" was stored as "'[REDACTED]' does not exist": the check's label ends in "pass", so its colon and the quoted program read as a password
// pair. The check's own program is now kept; every real-looking secret in the same place stays hidden.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PLAN_CRITIQUE_INFO_STRING, readPlanCritique, redactText, type WorkflowCheck } from "@agentx/contracts";
import { planCheckPointsOf } from "../../packages/broker/src/core/decisions/plan-points.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { untrustedPointDoubtsOf } from "../../packages/broker/src/core/plan/doubt-points.js";
import { planCheckOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { BASE, finish, nextJob, plannedStructured, taskOf, world } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

const check = (label: string, executable = "./.venv/bin/pytest", args: string[] = ["tests/test_cache.py", "-q"]): WorkflowCheck => ({ id: "proposed-1", label, command: { cwd: "repo/demo", executable, args, timeoutSeconds: 60 } });
const LABEL = "Existing cache tests still pass";
const answerOf = (text: string, checkId: string | undefined = "proposed-1") => `Read.\n\n\`\`\`${PLAN_CRITIQUE_INFO_STRING}\n${JSON.stringify({ verdict: "revise", points: [{ id: "p1", severity: "blocking", text, checkId, doubt: "broken" }] })}\n\`\`\`\n`;
const stored = (text: string, checks: WorkflowCheck[] = [check(LABEL)], checkId?: string): string => {
  const read = readPlanCritique(answerOf(text, checkId), checks);
  return read.ok ? read.points[0]!.text : "(unread)";
};
const q = "'";

describe("the plan check's sentence about a check keeps the check's own program", () => {
  it.each([
    [`Check ${LABEL}: './.venv/bin/pytest' does not exist in the repo`, `Check ${LABEL} - './.venv/bin/pytest' does not exist in the repo`],
    [`Check "${LABEL}": \`.venv/bin/pytest\` does not exist`, `Check "${LABEL}" - \`.venv/bin/pytest\` does not exist`],
    [`Check ${LABEL}: "./.venv/bin/pytest tests/test_cache.py" cannot run`, `Check ${LABEL} - "./.venv/bin/pytest tests/test_cache.py" cannot run`],
  ])("%s", (said, kept) => {
    expect(stored(said)).toBe(kept);
    // The stored text is redacted again wherever it is used: it stays as it is.
    expect(redactText(kept)).toBe(kept);
    // Without the plan's checks (the worker's own reading) it is hidden as before.
    expect(stored(said, [])).toContain("[REDACTED]");
  });

  it("the label is matched as the check was shown it: redacted, and cut to 80 characters", () => {
    const token = ["ghp_", "Ab12".repeat(9)].join("");
    const rest = "'./.venv/bin/pytest' does not exist";
    expect(stored(`Check Calls with [REDACTED] pass: ${rest}`, [check(`Calls with ${token} pass`)])).toBe(`Check Calls with [REDACTED] pass - ${rest}`);
    const shown = `${"cache ".repeat(12)}all pass`;
    expect(shown).toHaveLength(80);
    expect(stored(`Check ${shown}: ${rest}`, [check(`${shown} on every supported version`)])).toBe(`Check ${shown} - ${rest}`);
  });

  it("through the task flow: the stored doubt, the plan card and the card's points all name the program", async () => {
    const w = await world({ mode: "never", install: true });
    await finish(w, (await nextJob(w)).operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    await finish(w, (await nextJob(w)).operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument(), 1));
    const critic = await nextJob(w);
    // The plan's one revision is behind it, so the doubt is recorded and the plan goes to the person.
    const before = (await taskOf(w)).workflow;
    const policy = { required: [], optional: [], selectedOptionalIds: [], proposed: [check(LABEL)] };
    await w.h.store.update({ key: taskKey(w.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify({ ...before, checkPolicy: policy, critique: { status: "done", revisions: 1, critiques: [{ verdict: "revise", points: [], model: { provider: "p", modelId: "m", company: "other" } }] } })) as never }], condition: { op: "exists", path: ["pk"] } });
    const answer = answerOf(`Check ${LABEL}: './.venv/bin/pytest' does not exist in the repo`);
    w.blobs.set("docs/critique.md", answer);
    await w.h.store.put({ item: { pk: workspaceKey(w.company, w.workspaceId).pk, sk: `ARTIFACT#${critic.operation.id}#1`, entityType: "ARTIFACT", name: "plan-critique.md", objectKey: "docs/critique.md", sha256: createHash("sha256").update(answer, "utf8").digest("hex") } });
    await finish(w, critic.operation, { kind: "ended" });
    const { workflow } = await taskOf(w);
    expect(workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect(workflow.checkPolicy?.doubted).toEqual([{ checkId: "proposed-1", label: LABEL, type: "broken", text: `Check ${LABEL} - './.venv/bin/pytest' does not exist in the repo`, claimIds: ["point:0"] }]);
    // The record names its point of the stored critique, and through the real flow that point is found again (owner 2026-12-30).
    expect(untrustedPointDoubtsOf(workflow)).toMatchObject([{ checkId: "proposed-1", point: true }]);
    expect(workflow.critique?.critiques.at(-1)?.points[0]).toMatchObject({ checkId: "proposed-1", doubt: "broken" });
    expect(planCheckOf(workflow)!.lines[0]!.text).toContain("'./.venv/bin/pytest'");
    expect(planCheckPointsOf(workflow.critique, undefined, workflow.checkPolicy)[0]!.text).toContain("'./.venv/bin/pytest' does not exist in the repo");
  });
});

describe("no secret that was hidden becomes visible", () => {
  const VALUES = ["hunter2", "Tr0ub4dor&3", "correct horse battery", "c2VjcmV0LXZhbHVlLTEyMw==", "/run/secrets/db", "./.venv/bin/hunter2", "./.venv/bin/pytest-hunter2", "./.venv/bin/pytest hunter2", "./.venv/bin/py", "./.venv"];
  const LABELS = [LABEL, "Sign-in works with the test password", "The db pwd", "The API token", "The client secret", "Tests with PASS"];
  it("a value after the label's colon that is not the check's own program is stored exactly as before, quoted or bare", () => {
    for (const label of LABELS) for (const value of VALUES) for (const quote of [q, '"', "`", ""]) for (const lead of [`Check ${label}:`, `Check "${label}":`]) {
      const said = `${lead} ${quote}${value}${quote} is wrong`;
      expect(stored(said, [check(label)]), said).toBe(stored(said, []));
    }
  });

  it("a password pair anywhere else in the sentence stays hidden, also when the check's program is named first", () => {
    for (const pair of [`pass: ${q}hunter2${q}`, `password: hunter2`, `password: ${q}hunter2${q}`, "pwd=hunter2", `PASS="hunter2"`, "db_pass=hunter2", "token: hunter2", "--password hunter2", "postgres://ada:hunter2@db.test/x"]) {
      for (const said of [`Check ${LABEL}: ${pair}`, `Check ${LABEL}: './.venv/bin/pytest' fails with ${pair}`, `${pair} and Check ${LABEL}: './.venv/bin/pytest'`]) {
        expect(stored(said), said).not.toContain("hunter2");
      }
    }
  });

  it("a secret in the check's own command is not brought into view, and neither is one split over lines or under another check's name", () => {
    const args = ["--password", "hunter2"];
    expect(stored(`Check ${LABEL}: './login.sh --password hunter2' fails`, [check(LABEL, "./login.sh", args)])).not.toContain("hunter2");
    expect(stored(`Check ${LABEL}: './login.sh --password hunter2' fails`, [check(LABEL, "./login.sh", args)])).toBe(stored(`Check ${LABEL}: './login.sh --password hunter2' fails`, []));
    expect(stored(`Check ${LABEL}: 'env API_TOKEN=hunter2' fails`, [check(LABEL, "env", ["API_TOKEN=hunter2", "pytest"])])).not.toContain("hunter2");
    expect(stored(`Check ${LABEL}: 'env API_TOKEN=hunter2' fails`, [check(LABEL, "env", ["API_TOKEN=hunter2", "pytest"])])).toBe(stored(`Check ${LABEL}: 'env API_TOKEN=hunter2' fails`, []));
    const marked = `Check ${LABEL}: './login.sh --password [REDACTED]' and hunter2 is wrong`;
    expect(stored(marked, [check(LABEL, "./login.sh", args)])).toBe(stored(marked, []));
    const lines = `Check ${LABEL}: './.venv/bin/pytest' fails\npass: hunter2\nand more words`;
    expect(stored(lines)).toBe(stored(lines, []));
    const said = `Check ${LABEL}: './.venv/bin/pytest' does not exist`;
    expect(stored(said, [check("Another label")])).toBe(stored(said, []));
    expect(stored(said, [check(LABEL)], "proposed-9")).toBe(stored(said, []));
  });
});
