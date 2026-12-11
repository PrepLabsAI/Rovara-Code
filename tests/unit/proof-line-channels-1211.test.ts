// UX lane I (1211): the proof line that goes to a channel or a ticket says the level and the method, and nothing from the repository: no check name, no evidence label, no file name. The page-only sentence
// (`proofLine`, with the labels) is for the task page and the pull request.
import { describe, expect, it, vi } from "vitest";
import { proofLine, proofLineForChannels, type ProofSummary } from "@agentx/contracts";
import { hostedProofLineOf } from "../../packages/broker/src/core-host/proof-line.js";
import { renderReplies, renderRoot } from "../../packages/broker/src/core/ticket-updates/thread-render.js";
import { pullRequestEntryOf, statusEntryOf } from "../../packages/broker/src/core/task-log/index.js";

/** A real record shape: two requirements proven by a test and a file read, with labelled evidence, and named checks. */
const LABELLED: ProofSummary = vi.hoisted(() => ({
  level: "proven",
  requirements: [
    { id: "1", text: "Refunds over 100 work", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "pytest unit tests", link: "https://ci.example.test/1" }] },
    { id: "2", text: "The README names the flag", status: "proven", provenBy: "file-read", evidence: [{ kind: "file", label: "README.md contains the new line", link: "https://git.example.test/README.md" }] },
  ],
  checks: [{ name: "pytest unit tests", command: "pytest tests/unit", result: "pass", link: "https://ci.example.test/1" }],
  pictures: [], notChecked: [],
}));
// The host's proof reader runs on the real record: the record is read where the task page reads it (`proofSummaryOfTask`), and the line it gives is the channel's.
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", () => ({ proofSummaryOfTask: async () => LABELLED }));
vi.mock("../../packages/broker/src/core/task-flow/reads.js", () => ({ readTask: async (_flow: unknown, taskId: string) => (taskId === "task-1" ? { taskId, companyId: "org_aaaaaaaaaaaaaaaaaaaa", workflow: undefined } : undefined) }));
const LEAKS = [/pytest/iu, /README/u, /\.md\b/u, /tests\/unit/u, /contains the new line/u, /ci\.example/u];

describe("the proof line for a channel or a ticket", () => {
  it("the page's own sentence carries the labels (the control); the channel's has the level and the method only", () => {
    expect(proofLine(LABELLED)).toMatch(/pytest|README/u);
    const line = proofLineForChannels(LABELLED);
    expect(line).toBe("Proven: 2 of 2 requirements. Proven: test. Proven: file contents read.");
    for (const leak of LEAKS) expect(line).not.toMatch(leak);
  });

  it("says the level of a record that is not proven, with no method and no label; a failed check names no method", () => {
    const unproven: ProofSummary = { level: "not_proven", requirements: [{ id: "1", text: "x", status: "not_checked", evidence: [] }], checks: [], pictures: [], notChecked: [] };
    expect(proofLineForChannels(unproven)).toBe("Couldn't check: no check could run for 1 requirement.");
    const failed: ProofSummary = { ...LABELLED, checks: [{ name: "pytest unit tests", result: "fail", link: "https://ci.example.test/1" }] };
    const line = proofLineForChannels(failed);
    expect(line).toContain("a check failed");
    expect(line).not.toMatch(/Proven: (test|file)/u);
    for (const leak of LEAKS) expect(line).not.toMatch(leak);
  });

  it("the host's reader gives the label-free line for this company's task, and nothing for another company's or a missing task", async () => {
    const read = hostedProofLineOf({ companyId: "org_aaaaaaaaaaaaaaaaaaaa" } as never);
    const line = await read("org_aaaaaaaaaaaaaaaaaaaa" as never, "task-1");
    expect(line).toBe("Proven: 2 of 2 requirements. Proven: test. Proven: file contents read.");
    for (const leak of LEAKS) expect(line).not.toMatch(leak);
    expect(await read("org_bbbbbbbbbbbbbbbbbbbb" as never, "task-1")).toBeUndefined();
    expect(await read("org_aaaaaaaaaaaaaaaaaaaa" as never, "missing")).toBeUndefined();
  });

  it("reaches the Linear root and the pull request reply as written, and the task log holds no proof of its own", () => {
    const at = "2026-12-11T10:00:00.000Z";
    const entries = [statusEntryOf({ kind: "pr_ready", at })!, pullRequestEntryOf({ at, pullRequests: [{ repository: "demo", number: 7, url: "https://github.com/example/demo/pull/7" }] })!];
    expect(entries[1]).not.toHaveProperty("proof");
    const proof = proofLineForChannels(LABELLED);
    const root = renderRoot({ title: "Refunds fail", level: "full", entries, proof });
    const replies = renderReplies({ title: "Refunds fail", level: "full", entries, proof }).map((reply) => reply.text).join("\n");
    expect(root).toContain(`Proof: ${proof}`);
    expect(replies).toContain(`Proof: ${proof}`);
    for (const leak of LEAKS) { expect(root).not.toMatch(leak); expect(replies).not.toMatch(leak); }
    // No proof line for a task with no pull request, whatever is passed.
    expect(renderRoot({ title: "Refunds fail", level: "full", entries: [entries[0]!], proof })).not.toContain("Proof:");
  });
});
