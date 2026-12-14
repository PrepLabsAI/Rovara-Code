// PR 2158 review: a coding run (IMPLEMENT) carries the approved plan's page checks, whose verdicts can read "Proven". They are judged ONLY in a clean proof round (the CHECKS stage's own: the agent's processes stopped, a fresh
// container over a clean checkout of the exact commits), never in the sandbox the agent worked in. Without such a round the pictures are kept and the checks are not sent to the capture.
import { describe, expect, it } from "vitest";
import type { PageCheck } from "@agentx/contracts";
import { CODING_PAGE_CHECKS_NOT_CLEAN_SENTENCE, codingPageChecksNotMadeSentence, saveCodingRunBrowserEvidence, type BrowserStageOutcome, type StageBrowserEvidenceInput } from "../../packages/worker/src/browser-evidence-stage.js";
import { AgentFilesRestoreError } from "../../packages/worker/src/verification/original-code.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";

const pc1: PageCheck = { id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { text: "SHIPPED" } }] };
const NOT_RUN = { isolation: "sandbox" as const, durationMs: 1, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" as const };
const runners = (name: string): CheckRunners => ({ kind: "sandbox", runProjectCommand: async () => { throw new Error(name); } } as unknown as CheckRunners);

function stage(pageChecks: readonly PageCheck[] | undefined, seen: Array<Record<string, unknown>>, progress: string[]): StageBrowserEvidenceInput {
  return {
    recipe: { startCommand: "npm start", port: 3000, routes: [{ path: "/", files: ["**"] }] }, ...(pageChecks === undefined ? {} : { pageChecks }),
    repositories: [{ repositoryId: "demo", directory: "/w/demo", baseCommitSha: "c".repeat(40) }] as never, candidate: [{ repositoryId: "demo", treeSha: "b".repeat(40) }], rootPath: "/w",
    runners: runners("agent-sandbox"), sandboxName: "agent-sandbox", discardReports: async () => undefined, docker: undefined, signal: new AbortController().signal, budgetMs: 60_000,
    progress: async (message) => { progress.push(message); },
    dependencies: { collectBrowserEvidence: async (input) => { seen.push({ ...input }); return NOT_RUN; }, browserEvidenceSink: async () => undefined },
  };
}

describe("a coding run's page checks", () => {
  it("are judged in the clean round's runners, never the agent sandbox's, and the round is closed after", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const clean = runners("clean-round");
    let closed = 0;
    await saveCodingRunBrowserEvidence({ ...stage([pc1], seen, []), cleanRound: () => ({ runners: clean, close: async () => { closed += 1; } }) });
    expect(seen).toHaveLength(1);
    expect(seen[0]!["pageChecks"]).toEqual([pc1]);
    expect(seen[0]!["runners"]).toBe(clean);
    expect(closed).toBe(1);
  });

  it("are left out when no clean round can be made: the pictures are still taken in the agent's sandbox, and the run says why", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const progress: string[] = [];
    await saveCodingRunBrowserEvidence({ ...stage([pc1], seen, progress), cleanRound: () => undefined });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("pageChecks");
    expect((seen[0]!["runners"] as CheckRunners).kind).toBe("sandbox");
    expect(progress).toContain(CODING_PAGE_CHECKS_NOT_CLEAN_SENTENCE);
  });

  // W6, 14 Dec beta: the clean round of a manifest-only npm project could not install, so its side was never made. That failure surfaced only inside the capture, as "the app did not start" on both sides: no verdict AND no picture.
  it("a clean round whose side cannot be made: the pictures are still taken in the agent's sandbox, the checks are not judged, the run says why, and the round is closed", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const progress: string[] = [];
    const outcome: BrowserStageOutcome = {};
    let closed = 0;
    const broken = { ...runners("clean-round"), sandboxName: async () => { throw new Error("Rovara did not run this check on a clean copy of the code: Rovara's offline install of the npm packages from its dependency store failed (exit 1): npm error code EUSAGE"); } } as unknown as CheckRunners;
    await saveCodingRunBrowserEvidence({ ...stage([pc1], seen, progress), outcome, cleanRound: () => ({ runners: broken, close: async () => { closed += 1; } }) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("pageChecks");
    expect(seen[0]!["runners"]).not.toBe(broken);
    expect(closed).toBeGreaterThanOrEqual(1);
    expect(outcome).toEqual({ saved: true, pageChecksJudged: false });
    expect(progress).toContain(codingPageChecksNotMadeSentence("Rovara did not run this check on a clean copy of the code: Rovara's offline install of the npm packages from its dependency store failed (exit 1): npm error code EUSAGE"));
    expect(progress.join("\n")).toContain("(Rovara's offline install of the npm packages from its dependency store failed (exit 1): npm error code EUSAGE), so it took the pictures");
  });

  it("the reason in the not-made sentence is redacted", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    expect(codingPageChecksNotMadeSentence(`Rovara did not run this check on a clean copy of the code: the install failed ${token}`)).not.toContain(token);
  });

  it("a fault that must stop the task while the round's side is made is thrown, never absorbed", async () => {
    const unsafe = { ...runners("clean-round"), sandboxName: async () => { throw new AgentFilesRestoreError("not restored"); } } as unknown as CheckRunners;
    await expect(saveCodingRunBrowserEvidence({ ...stage([pc1], [], []), cleanRound: () => ({ runners: unsafe, close: async () => undefined }) })).rejects.toBeInstanceOf(AgentFilesRestoreError);
  });

  it("a clean round whose side is made: the checks go to its runners", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const made = { ...runners("clean-round"), sandboxName: async () => "rovara-round-1" } as unknown as CheckRunners;
    await saveCodingRunBrowserEvidence({ ...stage([pc1], seen, []), cleanRound: () => ({ runners: made, close: async () => undefined }) });
    expect(seen[0]!["pageChecks"]).toEqual([pc1]);
    expect(seen[0]!["runners"]).toBe(made);
  });

  it("a run with no page checks never makes a round (its pictures as before)", async () => {
    const seen: Array<Record<string, unknown>> = [];
    let asked = 0;
    await saveCodingRunBrowserEvidence({ ...stage(undefined, seen, []), cleanRound: () => { asked += 1; return undefined; } });
    await saveCodingRunBrowserEvidence({ ...stage([], seen, []), cleanRound: () => { asked += 1; return undefined; } });
    expect(asked).toBe(0);
    expect(seen).toHaveLength(2);
    for (const input of seen) expect(input).not.toHaveProperty("pageChecks");
  });
});

describe("what the stage reports for the proof pack's ledger (ONE-PROOF-PATH P1)", () => {
  it("says whether the upload was accepted and whether the page checks were judged on a clean copy", async () => {
    const judged: BrowserStageOutcome = {};
    await saveCodingRunBrowserEvidence({ ...stage([pc1], [], []), outcome: judged, cleanRound: () => ({ runners: runners("clean-round"), close: async () => undefined }) });
    expect(judged).toEqual({ saved: true, pageChecksJudged: true });
    const notClean: BrowserStageOutcome = {};
    await saveCodingRunBrowserEvidence({ ...stage([pc1], [], []), outcome: notClean, cleanRound: () => undefined });
    expect(notClean).toEqual({ saved: true, pageChecksJudged: false });
    const noChecks: BrowserStageOutcome = {};
    await saveCodingRunBrowserEvidence({ ...stage(undefined, [], []), outcome: noChecks, cleanRound: () => undefined });
    expect(noChecks).toEqual({ saved: true });
  });
});

