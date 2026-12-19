// Batch RR (PROD-SMOKE-1219): the session summary follows the STORED merge standing (merge-standing.ts:1-12: every reader reads that record, none works readiness out on its own).
//
// Before, the summary's step and status came from the pull request alone (open, CI, reviews, no conflict): a head whose proof was not complete, or that GitHub held, read "Ready to merge" on the CLI and MCP session
// lists, in the Ask context and as a `ready` Inbox row, while the card, the notice and the Check said "Review needed". Here, for the four stored states (partly proven, held by GitHub, ready, still checking) and a pull request
// that does not read ready yet, each reader of the summary says what the card says:
//   - the attention reader's step and status (the summary's source), and the summary row built from it;
//   - the CLI's `sessions` and `session show` text, and the MCP `agentx_list_sessions` status line;
//   - the Inbox row's kind (`attentionKindOf`);
//   - the Ask context (the session snapshot it reads, rendered);
//   - a queued "needs you" notice for a Review-needed pull request is not dropped as "moved on".
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_PROOF, MERGE_HOST_HEADLINES, type ProofRequirement, type ProofSummary } from "../../packages/contracts/src/index.js";
import { computeMergeStanding, summaryCheckKey, type MergeStandingFacts } from "../../packages/broker/src/core/merge/index.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { computeTaskState } from "../../packages/broker/src/core/sessions/summary.js";
import { sessionSnapshot } from "../../packages/broker/src/core/sessions/read.js";
import { buildAskContext } from "../../packages/broker/src/core/sessions/ask-context.js";
import { attentionKindOf } from "../../packages/broker/src/core/notifier/web-drain.js";
import { taskMovedOn } from "../../packages/broker/src/core/channel/thread-notices.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { DEVELOPER_TOOLS } from "../../packages/mcp/src/index.js";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

const requirement = (id: string, state: "proven" | "not_proven"): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state, state, evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}),
});
const proofOf = (requirements: ProofRequirement[]): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks: [] });
const PROVEN = proofOf([requirement("1", "proven"), requirement("2", "proven")]);
const PARTLY = proofOf([requirement("1", "proven"), requirement("2", "not_proven")]);
const READY_FACTS: Omit<MergeStandingFacts, "proof"> = { taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed" };

type Case = "partly" | "host_blocked" | "ready" | "checking";
const FACTS: Record<Case, MergeStandingFacts> = {
  partly: { ...READY_FACTS, proof: { kind: "summary", summary: PARTLY } },
  host_blocked: { ...READY_FACTS, proof: { kind: "summary", summary: PROVEN }, hostHold: "needs_review" },
  ready: { ...READY_FACTS, proof: { kind: "summary", summary: PROVEN } },
  // Rovara has not judged this head yet: its Check is in progress (first seen now, so it has not given up).
  checking: { ...READY_FACTS, proof: { kind: "summary", summary: PROVEN }, judged: false },
};

/** A task that waits for its merge, its pull request tracked (healthy and approved unless `tracking` changes it), and the head's stored standing for `which`. */
async function worldOf(which: Case | undefined, tracking: Record<string, unknown> = {}) {
  const w = await mergeWorld();
  await w.seedTracking(tracking);
  const pr = w.prs[0]!;
  if (which !== undefined) {
    const standing = computeMergeStanding(FACTS[which])!;
    const at = Date.now();
    await w.store.put({ item: {
      ...summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number), entityType: "ROVARA_CHECK", orgId: ORG, taskId: TASK_ID, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head,
      firstSeenAtMs: at, standing: { ...standing, at }, checkOff: true, digest: "d", version: 1,
    } as never });
  }
  return w;
}

/** The attention reader's answer, and the summary row the sweep stores from it. */
async function summaryOf(which: Case | undefined, tracking: Record<string, unknown> = {}) {
  const w = await worldOf(which, tracking);
  const task = await w.task();
  const attention = await attentionOf({ store: w.store, companyId: ORG }, task as never);
  const { summary } = computeTaskState({
    companyId: ORG, taskId: TASK_ID, project: "payments", ownerDeveloperId: "dev-1", workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" }, runStatus: "IDLE",
    ...(attention.step === undefined ? {} : { step: attention.step }), ...(attention.display === undefined ? {} : { display: attention.display }), pendingApprovals: 0, updatedAt: "2026-12-19T06:42:41.565Z",
  }, 0, undefined, Date.parse("2026-12-19T06:42:41.565Z"));
  return { attention, summary };
}

const SESSION = `ses_${"a".repeat(20)}`;
const sessionOf = (summary: unknown) => ({ sessionId: SESSION, title: "Add a", project: "payments", summary, createdAt: "2026-12-19T06:00:00.000Z", updatedAt: "2026-12-19T06:42:41.565Z" }) as never;

// ---- the CLI against a scripted server (the same shape as tests/contract/session-cli.test.ts)
const ORIGIN = "http://127.0.0.1:4410";
const ISSUER = `${ORIGIN}/v1/auth`;
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function cliText(argv: string[], body: Record<string, unknown>): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "rovara-rr-cli-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` });
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "local-owner-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [];
  const fetchImplementation: typeof fetch = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const code = await executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, stdout: { write: (text: string) => out.push(text) }, stderr: { write: () => undefined } });
  expect(code).toBe(0);
  return out.join("");
}

/** What every reader of the summary says for one stored state. */
async function readersOf(summary: Record<string, unknown>) {
  const tile = { sessionId: SESSION, kind: "task", title: "Add a", project: "payments", owner: { name: "Dana" }, summary, level: "edit", updatedAt: "2026-12-19T06:42:41.565Z" };
  const list = DEVELOPER_TOOLS.find((entry) => entry.name === "agentx_list_sessions")!;
  const mcp = await list.handler({ client: { listSessions: async () => ({ sessions: [tile] }) } } as never, {}, {} as never);
  const row = (mcp.structured["sessions"] as Array<Record<string, unknown>>)[0]!;
  const snapshot = sessionSnapshot(sessionOf(summary));
  const ask = buildAskContext("web", { title: "Add a", status: snapshot.statusText, nextStep: snapshot.next ?? "Rovara carries on by itself.", ...(snapshot.step === undefined ? {} : { step: snapshot.step }), timeline: {} }, "a1b2c3d4e5f60718").text;
  return {
    cliList: await cliText(["sessions"], { sessions: [tile] }),
    // `session show`: the route serves the summary's status and step (session-routes.ts).
    cliShow: await cliText(["session", "show", SESSION], { session: { sessionId: SESSION, title: "Add a", status: summary["status"], step: summary["step"], owner: { name: "Dana" } } }),
    mcpStatus: row["status_text"], mcpStep: row["step"], inbox: attentionKindOf(summary as never), ask,
  };
}

const READY_WORDS = /ready to merge/iu;

describe("the session summary follows the stored merge standing", () => {
  it("partly proven: Review before merging, Needs you, with the card's headline; never Ready to merge on any reader", async () => {
    const { attention, summary } = await summaryOf("partly");
    expect(attention.step).toBe("Review before merging");
    expect(attention.display).toEqual({ state: "needs_you", reason: "Review before merging", next: "Review needed: 1 of 2 requirements proven. Read the proof, then merge, ask for changes, or close.", nextOthers: "The pull request is in review." });
    expect(attention.view.merge?.lines).toContain("Review needed: 1 of 2 requirements proven. Read the proof, then merge, ask for changes, or close.");
    expect(attention.view.merge?.lines.join(" ")).not.toMatch(READY_WORDS);
    expect(summary.step).toBe("Review before merging");
    expect(summary.display?.state).toBe("needs_you");
    const seen = await readersOf(summary);
    expect(seen.cliList).toContain("Needs you: review before merging");
    expect(seen.cliShow).toContain(": Review before merging");
    expect(seen.mcpStatus).toBe("Needs you: review before merging");
    expect(seen.mcpStep).toBe("Review before merging");
    expect(seen.inbox).toBe("needs_you");
    expect(seen.ask).toContain("Status: Needs you: review before merging");
    expect(seen.ask).toContain("Next: Review needed: 1 of 2 requirements proven.");
    for (const text of [seen.cliList, seen.cliShow, seen.mcpStatus, seen.ask]) expect(String(text)).not.toMatch(READY_WORDS);
  });

  it("held by GitHub (a required review): the host's ask and reason, Needs you; never Ready to merge", async () => {
    const { attention, summary } = await summaryOf("host_blocked");
    expect(attention.step).toBe("Waiting on a GitHub review");
    expect(attention.display).toEqual({ state: "needs_you", reason: "Waiting on a GitHub review", next: MERGE_HOST_HEADLINES.needs_review, nextOthers: "The pull request is in review." });
    const seen = await readersOf(summary);
    expect(seen.cliList).toContain("Needs you: waiting on a GitHub review");
    expect(seen.mcpStatus).toBe("Needs you: waiting on a GitHub review");
    expect(seen.inbox).toBe("needs_you");
    expect(seen.ask).toContain("Status: Needs you: waiting on a GitHub review");
    for (const text of [seen.cliList, seen.cliShow, seen.mcpStatus, seen.ask]) expect(String(text)).not.toMatch(READY_WORDS);
  });

  it("ready (the stored standing is ready, the Check green): Ready to merge on every reader; the same green pull request with a partly proven standing is not", async () => {
    const { attention, summary } = await summaryOf("ready");
    expect(attention.step).toBe("Ready to merge");
    expect(attention.display).toEqual({ state: "ready_to_merge", next: "Review the pull request and merge it on the code host." });
    expect(attention.view.merge?.lines).toContain("Ready to merge. Rovara never merges by itself: a person merges it on the code host.");
    const seen = await readersOf(summary);
    expect(seen.cliList).toContain("Needs you: ready to merge");
    expect(seen.cliShow).toContain(": Ready to merge");
    expect(seen.mcpStatus).toBe("Needs you: ready to merge");
    expect(seen.inbox).toBe("ready");
    // Only the stored standing differs (the tracking row is the same healthy, approved one): the summary follows it.
    const other = await summaryOf("partly");
    expect([other.attention.step, other.summary.display?.state, attentionKindOf(other.summary as never)]).toEqual(["Review before merging", "needs_you", "needs_you"]);
  });

  it("still checking (the head is not judged yet), and no standing stored at all: Checking, never Ready, no Inbox row", async () => {
    for (const which of ["checking", undefined] as const) {
      const { attention, summary } = await summaryOf(which);
      expect(attention.step, String(which)).toBe("Checking this pull request");
      expect(attention.display?.state).toBe("checking");
      expect(attention.view.merge?.lines).toContain("Rovara is watching it. It is not ready to merge yet.");
      const seen = await readersOf(summary);
      expect(seen.mcpStatus).toBe("Working: checking");
      expect(seen.cliList).toContain("Working: checking");
      expect(seen.inbox).toBeUndefined();
      expect(seen.ask).not.toContain("Ready to merge");
    }
  });

  it("the pull request reading ready stays the precondition: a ready standing beside pending CI waits for the checks, a partly one beside green CI is Review needed", async () => {
    const { attention } = await summaryOf("ready", { ci: "pending" });
    expect(attention.step).toBe("Waiting for the pull request's checks");
    expect(attention.display?.state).toBe("checking");
    expect((await summaryOf("partly")).attention.display?.state).toBe("needs_you");
  });
});

describe("a queued notice for a pull request that waits is not dropped as moved on", () => {
  it("a needs-you (Review needed) and a ready notice are both current while the task waits for its merge; either is dropped once it merged", async () => {
    const store = new (await import("../../packages/broker/src/ports/memory-document-store.js")).MemoryDocumentStore();
    const session = { orgId: ORG, sessionId: SESSION, subject: { kind: "task", taskId: TASK_ID } } as never;
    const moved = taskMovedOn({ store });
    await store.put({ item: { ...taskKey(TASK_ID), entityType: "DEVELOPER_TASK", companyId: ORG, orgId: ORG, taskId: TASK_ID, workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" } } });
    expect(await moved(session, "needs_you")).toBe(false);
    expect(await moved(session, "ready")).toBe(false);
    await store.put({ item: { ...taskKey(TASK_ID), entityType: "DEVELOPER_TASK", companyId: ORG, orgId: ORG, taskId: TASK_ID, workflow: { stage: "MERGED", state: "COMPLETE" } } });
    expect(await moved(session, "needs_you")).toBe(true);
    expect(await moved(session, "ready")).toBe(true);
  });
});
