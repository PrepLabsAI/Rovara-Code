// OP-ALLREPOS 1226: the test review of a change that is in TWO repositories. Beta (task 994e2b88, Code 00796124a): the merge job's verify and the reviews pass judged the whole change while only the first repository's pull request was
// registered (`verifyPublishedChanges` and `publishedAndOpen` asked "does every registered pull request hold the checked code?", never "is there one for every repository the change is in?"), so the reviewer saw one repository's test, the
// requirements that name both repositories read "not proven", and a paid fix round was started for tests that were already good. The same half view could just as well have PROVEN a requirement whose test in the other repository was
// weak, and the answer was kept as final. Every test below runs the real path (`twoRepoWorld`): the merge job's verify, the reviews pass, the proof every surface reads.
import { describe, expect, it } from "vitest";
import { TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { keptTestFilesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { reviewContextOf } from "../../packages/broker/src/core/build-step/test-review-context.js";
import { testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { addedNonTestTextOf } from "../../packages/broker/src/core/build-step/kind-review-run.js";
import { answersFine, CODE, P, keyOf } from "../support/review-owed-world-1225.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";

const MINUTE = 60_000;
const NOTHING_ASKED = { review: 0, kind: 0 };
/** A reviewer that fails every requirement when the test it is shown asserts nothing (the second repository's weak test), and passes them otherwise. */
const strictReviewer = (prompt: string): string | undefined => {
  if (!prompt.includes("API_TEST_ASSERTS_NOTHING")) return undefined;
  const ids = [...new Set([...prompt.matchAll(/"id":"([0-9.]+)"/g)].map((m) => m[1]!))];
  return prompt.includes("addedText") ? undefined : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour", false) })) });
};
const verifiedRowOf = async (w: TwoRepoWorld) => w.store.get(verifiedFilesKey(w.workspace, TWO.digest));
const nothingProven = (results: Record<string, string | undefined>): boolean => !Object.values(results).includes("proven");

describe("a change in two repositories is reviewed only once both pull requests are registered", () => {
  // Kills: the cause. Before: the merge job verified the registered half, the pass asked the reviewer with one repository's files and kept a final answer.
  it("with one of two pull requests registered, nothing is verified, nothing is asked, nothing reads Proven", async () => {
    const w = await twoRepoWorld();
    for (let minute = 0; minute < 4; minute += 1) { await w.minute(); }
    expect(w.calls).toEqual(NOTHING_ASKED);
    expect(w.prompts).toEqual([]);
    expect(await verifiedRowOf(w)).toBeUndefined();
    const s = await w.surfaces();
    expect(nothingProven(s.results)).toBe(true);
    expect(s.ready).toBe(false);
    expect(s.held).toBeGreaterThan(0);
    expect(Object.values(s.reasons)).toEqual(["review_not_asked", "review_not_asked", "review_not_asked"]);
  });

  // Kills: a hold that ends by the pass's own luck: nothing can hang. The existing bound (2 h + 5 min) turns "being reviewed" into "Couldn't check", and still nothing is asked or Proven.
  it("a publication that never completes: being reviewed until the bound, then Couldn't check, never Proven, never asked", async () => {
    const w = await twoRepoWorld();
    await w.minute();
    w.advance(TEST_REVIEW_HOLD_MS - 10 * MINUTE);
    await w.minute();
    expect(Object.values((await w.surfaces()).reasons)).toEqual(["review_not_asked", "review_not_asked", "review_not_asked"]);
    w.advance(11 * MINUTE);
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
    expect(s.ask.state).toBe("could_not_check");
    expect(nothingProven(s.results)).toBe(true);
    expect(s.ready).toBe(false);
    expect(w.calls).toEqual(NOTHING_ASKED);
  });

  // Kills: the end rules not settling a half-published task: a task that ends (closed, or its one pull request closed) before the second pull request exists reads Couldn't check at once.
  it.each([["closed", "closed"], ["its pull request closed", "pull-request-closed"]] as const)("the task ends (%s) before the second pull request: Couldn't check, nothing asked", async (_label, how) => {
    const w = await twoRepoWorld();
    await w.minute();
    w.ended(how);
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
    expect(nothingProven(s.results)).toBe(true);
    expect(w.calls).toEqual(NOTHING_ASKED);
  });

  // Kills: the review asked with one repository's files after the second pull request registered; and a prompt that cannot tell the two same-path files apart.
  it("when the second pull request registers: ONE review sees both repositories' tests, each named, and the requirements read Proven", async () => {
    const w = await twoRepoWorld();
    for (let minute = 0; minute < 2; minute += 1) { await w.minute(); }
    expect(w.calls).toEqual(NOTHING_ASKED);
    await w.registerApi();
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    expect(w.calls.review).toBe(1);
    const prompt = w.reviewPrompts()[0]!;
    expect(prompt).toContain("--- [fx-web] test/status.test.ts");
    expect(prompt).toContain("--- [fx-api] test/status.test.ts");
    expect(prompt).toContain("in the api");
    expect(prompt).toContain("GET /status'");
    const row = await verifiedRowOf(w);
    expect([...new Set((row?.["files"] as Array<{ repository: string }>).map((file) => file.repository))].sort()).toEqual([API, WEB]);
    const s = await w.surfaces();
    expect(s.results["1.1"]).toBe("proven");
    expect(s.held).toBe(0);
  });

  // Kills: the whole test file read from the first repository's head for the second's (the same path), or the two files shown with nothing to tell them apart.
  it("the whole test file of each repository is read from its own head and shown with its repository's name", async () => {
    const w = await twoRepoWorld();
    await w.registerApi();
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    const lines = w.reviewPrompts()[0]!.split("\n");
    const data = JSON.parse(lines[lines.findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA ")) + 1]!) as { testFiles: Array<{ repository: string; path: string; text: string }> };
    expect(data.testFiles.map((file) => [file.repository, file.path, file.text.trim()]).sort()).toEqual([[API, "test/status.test.ts", `// WHOLE FILE OF ${API}`], [WEB, "test/status.test.ts", `// WHOLE FILE OF ${WEB}`]]);
    expect(w.reviewPrompts()[0]).toContain("The change is in several repositories.");
  });

  // Kills: the serious direction. The first repository's test is good and the second's asserts nothing: a reviewer shown only the first passed every requirement and the answer was kept as final (Proven).
  it("a weak test in the second repository is never hidden by a good one in the first: not Proven, before and after it registers", async () => {
    const w = await twoRepoWorld({ weakApi: true, decide: strictReviewer });
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    expect(nothingProven((await w.surfaces()).results)).toBe(true);
    await w.registerApi();
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    const prompt = w.reviewPrompts()[0]!;
    expect(prompt).toContain("API_TEST_ASSERTS_NOTHING");
    const s = await w.surfaces();
    expect(s.results["1.1"]).not.toBe("proven");
    expect(s.ready).toBe(false);
  });

  // Kills: answers kept under the half view being read as final (rows kept before this fix: a verified row of the first repository's files only, and a settled answer judged on them).
  it("a verified row kept from only the first repository is read again once both pull requests are registered; its answers are not read as final", async () => {
    const w = await twoRepoWorld({ noVerifiedRow: false });
    // The row an earlier release kept: one repository's files, verified, and a review that ran on them.
    await w.store.put({ item: { ...verifiedFilesKey(w.workspace, TWO.digest), entityType: "VERIFIED_FILES", candidateDigest: TWO.digest, complete: true, verifiedAt: new Date(w.now()).toISOString(), files: [{ repository: WEB, path: "test/status.test.ts", added: 6, removed: 0, status: "added", created: true }], testReviewsByPass: true } });
    await w.keep(keyOf("1"), "1", { ran: true, verdict: { checks: { pass: true, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind: "behaviour" } } as never);
    await w.registerApi();
    expect(nothingProven((await w.surfaces()).results)).toBe(true);
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    expect(w.calls.review).toBe(1);
    expect(w.reviewPrompts()[0]).toContain("--- [fx-api] test/status.test.ts");
    const row = await verifiedRowOf(w);
    expect([...new Set((row?.["files"] as Array<{ repository: string }>).map((file) => file.repository))].sort()).toEqual([API, WEB]);
    expect((await w.surfaces()).results["1.1"]).toBe("proven");
  });
});

describe("a change in one repository is unchanged", () => {
  // Kills: any change to what an ordinary task is asked: the test review's and the kind review's prompts are byte for byte what they were (boundary aside), the review is asked once, and the verified row has no new field.
  it("asks the same prompts, byte for byte", async () => {
    const { world, FLAT, answersFine: reply } = await import("../support/review-owed-world-1225.js");
    const { keepTask } = await import("../support/review-owed-stored-1225.js");
    const { default: golden } = await import("../fixtures/review-prompts/one-repository-1226.json", { with: { type: "json" } });
    const prompts: string[] = [];
    const w = await world((ids, n, kind) => reply(ids, n, kind), { shape: FLAT });
    const deps = w.deps as unknown as { tierReviewCall: (input: { prompt: string }) => Promise<string> };
    const inner = deps.tierReviewCall;
    deps.tierReviewCall = async (input) => { prompts.push(input.prompt); return inner(input); };
    await keepTask(w);
    await w.minute();
    await w.minute();
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
    expect(prompts.map((prompt) => prompt.replace(uuid, "<B>"))).toEqual(golden);
    expect(answersFine).toBeDefined();
    expect(CODE.repositories.length).toBe(1);
  });
});

describe("the same path in two repositories is never one file (S2)", () => {
  const reader = async (repository: string | undefined, path: string) => `// ${repository ?? "none"}:${path}`;
  // Kills: a kept test's file read from the first repository's head only (`input.files[0]?.repository`): the second repository's test was shown as the first's text, or not at all.
  it("a kept test's file is looked for in every repository, and each one found is named", async () => {
    const files = await keptTestFilesOf(["test/old.test.ts::works"], reader, WEB, [WEB, API]);
    expect(files).toEqual([{ repository: WEB, path: "test/old.test.ts", text: `// ${WEB}:test/old.test.ts` }, { repository: API, path: "test/old.test.ts", text: `// ${API}:test/old.test.ts` }]);
  });
  it("in one repository it is read exactly as it was: one read, no repository on the file", async () => {
    expect(await keptTestFilesOf(["test/old.test.ts::works"], reader, WEB)).toEqual([{ path: "test/old.test.ts", text: `// ${WEB}:test/old.test.ts` }]);
    expect(await reviewContextOf([{ repository: WEB, path: "test/a.test.ts" }], reader)).toEqual({ testFiles: [{ path: "test/a.test.ts", text: `// ${WEB}:test/a.test.ts` }], readFiles: [] });
  });
  it("the review context names the repository of every file when the tests are in several", async () => {
    const context = await reviewContextOf([{ repository: WEB, path: "test/a.test.ts" }, { repository: API, path: "test/a.test.ts" }], reader);
    expect(context.testFiles).toEqual([{ repository: WEB, path: "test/a.test.ts", text: `// ${WEB}:test/a.test.ts` }, { repository: API, path: "test/a.test.ts", text: `// ${API}:test/a.test.ts` }]);
  });
  it("the kind review's added text heads each file with its repository only when there are several", () => {
    const file = (repository: string) => ({ repository, path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+const a = 1;" });
    expect(addedNonTestTextOf([file(WEB)])).toBe("--- src/app.ts\nconst a = 1;");
    expect(addedNonTestTextOf([file(WEB), file(API)])).toBe("--- [fx-web] src/app.ts\nconst a = 1;\n--- [fx-api] src/app.ts\nconst a = 1;");
  });
  it("the prompt says how the files are named only for several repositories", () => {
    const base = { requirements: [{ id: "1", text: "t" }], testDiff: "--- [fx-web] a", results: { candidate: "passed" as const } } as never;
    expect(testReviewPrompt(base, "B")).not.toContain("several repositories");
    expect(testReviewPrompt({ ...(base as object), severalRepositories: true } as never, "B")).toContain("The change is in several repositories.");
  });
});
