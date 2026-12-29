// Which kept tests come first (a repository with 338 of them, 2026-12-29): the worker wrote the first 100 in report order and the reviewer was shown the first 20, all of one big file, none of the file that tests the changed code.
// The order before BOTH cuts: the plan's links, then tests related to the changed code by what their files really say, then a spread. The caps, and which tests are kept, stay as they were.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, TEST_PROOF_CONTROL_IDS_MAX, changedCodeOf, orderKeptTests, plannedLinksOf, plannedTestLines, plannedTestsIn, type KeptTestPlace, type PlanDocument } from "@agentx/contracts";
import { TestProofSchema } from "../../../packages/contracts/src/test-proof.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import { keptTestsInOrder, withTextFirst } from "../../../packages/broker/src/core/build-step/kept-tests-shown.js";
import { runTestReviews } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";
import { controlRunOf, type ReadReport } from "../../../packages/worker/src/verification/old-code-control.js";
import { keptTestFactsOf, keptTestOrder } from "../../../packages/worker/src/verification/kept-test-places.js";
import { runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { ORG } from "../../support/service-host.js";
import { sidesRunner } from "../../support/old-code-sides-fake.js";
import { promptRequirements } from "../../support/test-review-replies.js";
import { git, passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const many = (file: string, count: number, name = "test_case"): string[] => Array.from({ length: count }, (_, index) => `${file}::${name}_${String(index)}`);
const fileOf = (test: string): string => test.slice(0, test.indexOf("::"));
const countIn = (tests: readonly string[], file: string): number => tests.filter((test) => fileOf(test) === file).length;

// ---- the shape that was seen: 338 kept tests in report order, one huge file first, the change in one class of a package's only source file
const SHAPE = [...many("tests/test_cache.py", 200), ...many("tests/test_cached.py", 30), ...many("tests/test_fifo.py", 20), ...many("tests/test_keys.py", 8), ...many("tests/test_lru.py", 25), ...many("tests/test_tlru.py", 25), ...many("tests/test_ttl.py", 30)];
const PATCH = [
  "@@ -400,9 +400,12 @@ class TTLCache(_TimedCache):", "     def __getitem__(self, key):", "         link = self.__links[key]", "-        return link.value", "+        if link.expired():", "+            return self.__missing__(key)", "+        return link.value",
].join("\n");
const SHAPE_TEXTS: Record<string, string> = {
  "tests/test_cache.py": "import unittest\nimport cachebox\nclass CacheTest(unittest.TestCase):\n    cache = cachebox.Cache\n", "tests/test_cached.py": "import cachebox\ncachebox.cached(cachebox.LRUCache(2))\n", "tests/test_fifo.py": "from cachebox import FIFOCache\n",
  "tests/test_keys.py": "import cachebox.keys\n", "tests/test_lru.py": "from cachebox import LRUCache\n", "tests/test_tlru.py": "from cachebox import TLRUCache\n", "tests/test_ttl.py": "from cachebox import TTLCache\nclass TTLCacheTest: pass\n",
};
const SOURCE = "src/cachebox/__init__.py";
const placesOf = (texts: Record<string, string>) => (test: string): KeptTestPlace => ({ file: fileOf(test), path: fileOf(test), text: texts[fileOf(test)] });
const report = (tests: readonly string[], digest: string): ReadReport => ({ digest: digest.repeat(64), truncated: false, totals: { passed: tests.length, failed: 0, skipped: 0, error: 0 }, tests: tests.map((id) => ({ id, status: "passed" })) });

describe("the kept tests are ordered before they are cut", () => {
  it("338 tests, one huge first file, a change in one class: the class's own test file is among the first shown and every file is there", () => {
    expect(SHAPE).toHaveLength(338);
    const ordered = orderKeptTests({ tests: SHAPE, changed: changedCodeOf([{ path: SOURCE, patch: PATCH }]), placeOf: placesOf(SHAPE_TEXTS), limit: 20 });
    expect(fileOf(ordered[0]!)).toBe("tests/test_ttl.py");
    expect(countIn(ordered.slice(0, 20), "tests/test_ttl.py")).toBeGreaterThanOrEqual(10);
    expect(new Set(orderKeptTests({ tests: SHAPE, changed: changedCodeOf([{ path: SOURCE, patch: PATCH }]), placeOf: placesOf(SHAPE_TEXTS), limit: 100 }).slice(0, 100).map(fileOf)).size).toBe(7);
    // Only an order: the same tests, each once.
    expect([...ordered].sort()).toEqual([...SHAPE].sort());
  });

  it("the worker's list: nothing known gives a spread over the files under the same cap, and the counts are what they were", () => {
    const run = controlRunOf({ checkId: "readiness:0", planned: false, after: "passed", exitCode: 0, trusted: true, touchedTests: [], testFilesOnlyAdded: true, headTestFiles: [], idOut: (id) => id, control: report(SHAPE, "a"), head: report(SHAPE, "b") });
    expect(run.keptPassed).toHaveLength(TEST_PROOF_CONTROL_IDS_MAX);
    expect(run.keptPassedCount).toBe(338);
    expect(new Set(run.keptPassed.map(fileOf)).size).toBe(7);
    expect(countIn(run.keptPassed, "tests/test_ttl.py")).toBeGreaterThan(10);
    expect(new Set(run.keptPassed.slice(0, 20).map(fileOf)).size).toBe(7);
  });

  it("the plan's links come first, a few of each in turn, then related tests, then the rest", () => {
    const links = ["tests/test_lru.py::test_case_24", "tests/test_keys.py::test_case_3"];
    const ordered = orderKeptTests({ tests: SHAPE, links, changed: changedCodeOf([{ path: SOURCE, patch: PATCH }]), placeOf: placesOf(SHAPE_TEXTS), limit: 20 });
    expect(ordered.slice(0, 2)).toEqual(links);
    expect(fileOf(ordered[2]!)).toBe("tests/test_ttl.py");
    // A link that names a whole big file does not take every place.
    const whole = orderKeptTests({ tests: SHAPE, links: ["tests/test_cache.py", "tests/test_fifo.py::test_case_1"], limit: 20 }).slice(0, 20);
    expect(whole).toContain("tests/test_fifo.py::test_case_1");
  });

  it("many links to whole files: every one of them has a test in the list", () => {
    const files = Array.from({ length: 30 }, (_, index) => `t/f${String(index)}.py`);
    const kept = orderKeptTests({ tests: files.flatMap((file) => many(file, 20)), links: files, limit: 100 }).slice(0, 100);
    expect(new Set(kept.map(fileOf)).size).toBe(30);
  });

  it("is the same every time, whatever is run, and one file alone keeps its own order", () => {
    const input = { tests: SHAPE, changed: changedCodeOf([{ path: SOURCE, patch: PATCH }]), placeOf: placesOf(SHAPE_TEXTS), limit: 20 };
    expect(orderKeptTests(input)).toEqual(orderKeptTests(input));
    const one = many("tests/a.py", 30);
    expect(orderKeptTests({ tests: one, limit: 20 })).toEqual(one);
    expect(orderKeptTests({ tests: [], limit: 20 })).toEqual([]);
  });

  it("a file that only imports the changed file comes after those that name what changed, and before the rest", () => {
    const tests = [...many("t/other.test.ts", 30), ...many("t/imports.test.ts", 3), ...many("t/names.test.ts", 3)];
    const texts = { "t/other.test.ts": 'import { b } from "../src/b.js";', "t/imports.test.ts": 'import { size } from "../src/ttl-store.js";', "t/names.test.ts": 'import { evict } from "../src/ttl-store.js";\nevict();' };
    const ordered = orderKeptTests({ tests, changed: changedCodeOf([{ path: "src/ttl-store.ts", patch: "@@ -1,3 +1,3 @@\n export function evict(now: number) {\n-  return 1;\n+  return 2;\n }" }]), placeOf: placesOf(texts), limit: 20 });
    expect(ordered.slice(0, 7).map(fileOf)).toEqual(["t/names.test.ts", "t/names.test.ts", "t/names.test.ts", "t/imports.test.ts", "t/imports.test.ts", "t/imports.test.ts", "t/other.test.ts"]);
  });
});

// ---- several languages, over real Git repositories: the ids are what each runner reports
interface Language { name: string; source: string; before: string; after: string; related: string; relatedText: string; others: Record<string, string>; idOf: (path: string, n: number) => string }
const LANGUAGES: Language[] = [
  { name: "pytest", source: "src/box/__init__.py", before: "class Lru:\n    def get(self):\n        return 1\n\nclass Ttl:\n    def get(self):\n        return 1\n", after: "class Lru:\n    def get(self):\n        return 1\n\nclass Ttl:\n    def get(self):\n        return 2\n",
    related: "tests/test_expiry.py", relatedText: "from box import Ttl\ndef test_0(): Ttl()\n", others: { "tests/test_a.py": "from box import Lru\n", "tests/test_b.py": "import os\n" }, idOf: (path, n) => `${path}::test_${String(n)}` },
  { name: "vitest", source: "src/money.ts", before: "export const round = (n: number) => n;\n", after: "export const round = (n: number) => Math.round(n);\n",
    related: "src/zz/sum.test.ts", relatedText: 'import { round } from "../money.js";\nit("case 0", () => round(1));\n', others: { "src/a.test.ts": 'import { a } from "./a.js";\n', "src/b.test.ts": 'import { b } from "./b.js";\n' }, idOf: (path, n) => `${path}::sum > case ${String(n)}` },
  { name: "JUnit", source: "src/main/java/demo/Calc.java", before: "package demo;\npublic class Calc {\n  public int add(int a, int b) {\n    return a;\n  }\n}\n", after: "package demo;\npublic class Calc {\n  public int add(int a, int b) {\n    return a + b;\n  }\n}\n",
    related: "src/test/java/demo/ZetaTest.java", relatedText: "package demo;\nclass ZetaTest { @Test void case0() { new Calc().add(1, 2); } }\n", others: { "src/test/java/demo/ATest.java": "class ATest {}\n", "src/test/java/demo/BTest.java": "class BTest {}\n" }, idOf: (path, n) => `${path.replace("src/test/java/", "").replace(".java", "")}::case${String(n)}` },
  { name: "Go", source: "store/ttl.go", before: "package store\n\nfunc (c *Cache) Expire() int {\n\treturn 1\n}\n", after: "package store\n\nfunc (c *Cache) Expire() int {\n\treturn 2\n}\n",
    related: "store/ttl_test.go", relatedText: "package store\nfunc TestExpire0(t *testing.T) {}\n", others: { "api/api_test.go": "package api\n", "web/web_test.go": "package web\n" }, idOf: (path, n) => (path.startsWith("store/") ? `example.com/m/store::TestExpire${String(n)}` : `example.com/m/${path.split("/")[0]!}::TestOther${String(n)}`) },
];
async function factsFor(language: Language) {
  const texts = { ...language.others, [language.related]: language.relatedText };
  const made = await repositoryWithCandidate({ [language.source]: language.before, ...texts }, { [language.source]: language.after });
  try {
    return await keptTestFactsOf([{ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha, sources: [language.source], testFiles: Object.keys(texts).map((path) => ({ path, shown: path })) }]);
  } finally { await rm(made.directory, { recursive: true, force: true }); }
}

describe("related rests on what the change and the test files say, in any language", () => {
  for (const language of LANGUAGES) {
    it(`${language.name}: the tests of the changed code come before 150 tests of files listed first`, async () => {
      const [first, second] = Object.keys(language.others);
      const own = [0, 1, 2].map((n) => language.idOf(language.related, n));
      const tests = [...Array.from({ length: 120 }, (_, n) => language.idOf(first!, n)), ...Array.from({ length: 30 }, (_, n) => language.idOf(second!, n)), ...own];
      const facts = await factsFor(language);
      expect(facts.texts.size).toBe(3);
      const ordered = keptTestOrder(facts, undefined)(tests);
      expect(ordered.slice(0, 3)).toEqual(own);
      expect(ordered).toHaveLength(153);
    });
  }

  it("node:test ids name no file: a test is placed by the one file whose text holds its name", async () => {
    const texts = { "test/a.test.js": 'test("adds a row", () => {});', "test/z.test.js": 'const { expire } = require("../lib/ttl");\ntest("goes stale", () => expire());' };
    const made = await repositoryWithCandidate({ "lib/ttl.js": "function expire() {\n  return 1;\n}\n", ...texts }, { "lib/ttl.js": "function expire() {\n  return 2;\n}\n" });
    try {
      const facts = await keptTestFactsOf([{ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha, sources: ["lib/ttl.js"], testFiles: Object.keys(texts).map((path) => ({ path, shown: path })) }]);
      expect(keptTestOrder(facts, undefined)(["test::adds a row", "test::goes stale"])).toEqual(["test::goes stale", "test::adds a row"]);
    } finally { await rm(made.directory, { recursive: true, force: true }); }
  });

  it("a very large test file is left out, the others are read", async () => {
    const made = await repositoryWithCandidate({ "lib/a.js": "function expire() {\n  return 1;\n}\n", "test/big.test.js": "x".repeat(1_100_000), "test/a.test.js": "expire();\n" }, { "lib/a.js": "function expire() {\n  return 2;\n}\n" });
    try {
      const facts = await keptTestFactsOf([{ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha, sources: ["lib/a.js"], testFiles: ["test/big.test.js", "test/a.test.js"].map((path) => ({ path, shown: path })) }]);
      expect([...facts.texts.keys()]).toEqual(["test/a.test.js"]);
    } finally { await rm(made.directory, { recursive: true, force: true }); }
  });

  it("a path Git would read as a pattern is read as itself, and a repository Git cannot read gives the spread", async () => {
    const source = "src/[id]/page.ts";
    const made = await repositoryWithCandidate({ [source]: "export function load() {\n  return 1;\n}\n", "src/i/page.ts": "export function wrong() {\n  return 1;\n}\n" }, { [source]: "export function load() {\n  return 2;\n}\n", "src/i/page.ts": "export function wrong() {\n  return 2;\n}\n" });
    try {
      const facts = await keptTestFactsOf([{ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha, sources: [source], testFiles: [] }]);
      expect([...facts.changed.names.keys()]).toEqual(["load"]);
      const none = await keptTestFactsOf([{ directory: made.directory, startCommit: "0".repeat(40), candidateTreeSha: "0".repeat(40), sources: [source], testFiles: [{ path: "a.test.ts", shown: "a.test.ts" }] }]);
      expect([none.changed.names.size, none.texts.size]).toEqual([0, 0]);
      expect(keptTestOrder(none, undefined)(["a::1", "a::2", "b::1"])).toEqual(["a::1", "b::1", "a::2"]);
      expect(git(made.directory, "status", "--porcelain")).toBe("");
    } finally { await rm(made.directory, { recursive: true, force: true }); }
  });
});

describe("the whole comparison writes the list in that order", () => {
  const big = Array.from({ length: 130 }, (_, n) => `T big${String(n)} a 1`).join("\n");
  const command = { cwd: ".", executable: "node", args: ["--test"], timeoutSeconds: 60 };
  async function proved(plannedTests?: string[]) {
    const made = await repositoryWithCandidate({ "src/code.js": "a=1\nb=1\n", "tests/a.test.js": `${big}\n`, "tests/linked.test.js": "T linked a 1\n", "tests/z.test.js": "# src/code.js\nT small b 1\n" }, { "src/code.js": "a=1\nb=1\nc=2\n", "tests/new.test.js": "T fresh c 2\n" });
    try {
      const runners = sidesRunner(made.directory);
      const head = await runners.runProjectCommand(command, new AbortController().signal);
      const proof = await runTestProof({
        plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [{ ...passedEntry("readiness:0", "node --test"), output: head.stdout }], runners, plannedTests,
        repositories: [{ repositoryId: "fx", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "c".repeat(64), rootPath: made.directory,
        signal: new AbortController().signal, budgetMs: 600_000, headReports: [{ checkId: "readiness:0", side: "head", exitCode: 0, report: runners.lastReport()! }],
      });
      return proof.controlRuns![0]!;
    } finally { await rm(made.directory, { recursive: true, force: true }); }
  }
  it("a small file that names the changed file is kept though 130 tests of another file were reported first, and a planned test is first of all", async () => {
    const run = await proved();
    expect(run).toMatchObject({ keptPassedCount: 132 });
    expect(run.keptPassed[0]).toBe("tests/z.test.js::small");
    expect(run.keptPassed).toContain("tests/linked.test.js::linked");
    expect((await proved(["tests/linked.test.js::linked"])).keptPassed.slice(0, 2)).toEqual(["tests/linked.test.js::linked", "tests/z.test.js::small"]);
  });
});

// ---- the reviewer's cut, through the real asker; the list is what an older worker, or a proof stored before, gives: report order
const now = "2026-12-29T06:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "f".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The suite passes", command: { cwd: "app", executable: "pytest", args: [], timeoutSeconds: 60 } };
async function shown(keptPassed: string[], provesTests?: Record<string, string[]>, texts = SHAPE_TEXTS) {
  const plan = { schemaVersion: 1, title: "Expire", why: [{ text: "w", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims: [{ id: "1", text: "Existing cache behaviour is unchanged", kind: "keep" }],
    checks: { proposed: [SUITE], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "pass" } }, ...(provesTests === undefined ? {} : { provesTests }) } as unknown as PlanDocument;
  const taskId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6e";
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now })),
    flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const testProof = TestProofSchema.parse({
    schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 0, deleted: 0 }, durationMs: 1, proofRules: PROOF_RULES_VERSION,
    items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" }],
    controlRuns: [{ checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed, keptPassedCount: 338, controlPassedCount: 338, headPassedCount: 338, controlFailed: [], controlFailedCount: 0, regressedCount: 0 }],
  });
  const files = [{ repository: "app", path: SOURCE, status: "modified", patch: PATCH }];
  const prompts: string[] = [];
  const reads: string[] = [];
  const answer = { pass: true, reason: "ok" };
  const deps = {
    store: new MemoryDocumentStore(), companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined }, tierReviewMeter: async () => true,
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return JSON.stringify({ answers: promptRequirements(prompt).map(({ id }) => ({ id, checks: answer, failsForRightReason: answer, real: answer, members: [], conditions: [] })) }); },
  } as never;
  await runTestReviews(deps, { taskId, workspaceId: "ws-1" } as never, { workflow, proof: { plan, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "passed" } } as never, read: { files: [{ repository: "app", path: SOURCE, added: 3, removed: 1 }], complete: true }, files, readHeadFile: async (_repository, path) => { reads.push(path); return texts[path]; } });
  expect(prompts).toHaveLength(1);
  const lines = prompts[0]!.split("\n");
  const data = JSON.parse(lines[lines.findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA")) + 1]!) as { results: { keptTests: string[] }; keptTestFiles: Array<{ path: string }> };
  return { tests: data.results.keptTests, files: data.keptTestFiles.map((file) => file.path), reads };
}
/** 100 tests in report order that do hold the related file, as a smaller suite gives. */
const STORED = [...many("tests/test_cache.py", 80), ...many("tests/test_lru.py", 14), ...many("tests/test_ttl.py", 6)];

describe("what the reviewer is shown", () => {
  it("a stored list in report order: the changed class's tests and their file come first, still 20 at most, and each file is read once", async () => {
    const got = await shown(STORED);
    expect(got.tests).toHaveLength(20);
    expect(countIn(got.tests, "tests/test_ttl.py")).toBe(6);
    expect(got.files[0]).toBe("tests/test_ttl.py");
    expect(new Set(got.reads).size).toBe(got.reads.length);
  });
  it("a related file of 30 tests keeps the larger part beside ten unrelated ones", () => {
    const tests = [...Array.from({ length: 10 }, (_, index) => many(`t/other${String(index)}.py`, 4)).flat(), ...many("tests/test_ttl.py", 30)];
    const ordered = orderKeptTests({ tests, changed: changedCodeOf([{ path: SOURCE, patch: PATCH }]), placeOf: placesOf(SHAPE_TEXTS), limit: 20 }).slice(0, 20);
    expect(countIn(ordered, "tests/test_ttl.py")).toBeGreaterThanOrEqual(15);
    expect(new Set(ordered.map(fileOf)).size).toBeGreaterThan(3);
  });
  it("no test is shown from a file whose text is not sent, while the sent files have tests to show", async () => {
    const files = Array.from({ length: 30 }, (_, index) => `t/test_${String(index)}.py`);
    const got = await shown(files.flatMap((file) => many(file, 3)), undefined, Object.fromEntries(files.map((file) => [file, "import os\n"])));
    expect(got.tests).toHaveLength(20);
    expect(got.files).toHaveLength(12);
    expect(got.tests.every((test) => got.files.includes(fileOf(test)))).toBe(true);
    // Nothing sent (a host that cannot be read): the order stands.
    expect(withTextFirst(["a.test.ts::1", "b.test.ts::1"], new Set())).toEqual(["a.test.ts::1", "b.test.ts::1"]);
  });
  it("the requirement's own planned test is shown first", async () => {
    expect((await shown(STORED, { "1": ["tests/test_lru.py::test_case_13"] })).tests[0]).toBe("tests/test_lru.py::test_case_13");
  });
  it("an older worker's first 100 of one file can only be shown as they are: no test is made up", async () => {
    const got = await shown(SHAPE.slice(0, 100));
    expect(got.tests).toEqual(SHAPE.slice(0, 20));
  });
  it("a host that cannot be read, or gives no patch, leaves the spread", async () => {
    const got = await keptTestsInOrder({ tests: STORED, links: [], files: [{ path: SOURCE }], read: async () => { throw new Error("rate limit"); }, repositories: ["app"] });
    expect(new Set(got.slice(0, 3).map(fileOf)).size).toBe(3);
  });
});

describe("the plan's test names, written by the broker and read by the worker", () => {
  it("reads back exactly what was written, whatever the names hold, those of requirements to keep first", () => {
    const planned = { requirements: [{ id: "1", keep: false, tests: ["a.test.ts::it `quotes` it", "b::c, d", "`edge`"] }, { id: "2.1", keep: true, tests: ["t.py::test[a-1]"] }, { id: "3", keep: true, tests: [] }], onlyKeep: false };
    const markdown = `# Plan\n\n## Tests named for each requirement\nA note.\n${plannedTestLines(planned).join("\n")}\n`;
    expect(plannedTestsIn(markdown)).toEqual(planned);
    expect(plannedLinksOf(planned)).toEqual(["t.py::test[a-1]", "a.test.ts::it `quotes` it", "b::c, d", "`edge`"]);
    for (const none of [undefined, "", "# Plan\n- Requirement 1: `x`"]) expect(plannedTestsIn(none)).toEqual({ requirements: [], onlyKeep: false });
  });
});
