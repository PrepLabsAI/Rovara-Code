// Matrix v0 (scripts/matrix/schedule.ts and report.ts): trials run in parallel inside a cap and a budget without two trials of one fixture repo at once, and the scoreboard is a static page that escapes everything.
import { describe, expect, it } from "vitest";
import { buildRecord } from "../../scripts/matrix/aggregate.js";
import { CELLS } from "../../scripts/matrix/cells.js";
import { CAUSE_WORDS, escapeHtml, renderRecord, renderScoreboard, safeLink, stateOf } from "../../scripts/matrix/report.js";
import { jobsFor, runJobs } from "../../scripts/matrix/schedule.js";
import { CAUSE_CODES, ENV_CODES, type Check, type TrialScore, type TrustId } from "../../scripts/matrix/types.js";

/** The twelve v0 cells: the breadth cells (W6 and on) are listed after them, and these tests pin the scheduler's numbers on a fixed set. */
const V0_CELLS = CELLS.slice(0, 12);

describe("jobsFor", () => {
  it("lists trial 1 of every cell before trial 2 of any, in group order", () => {
    const jobs = jobsFor(V0_CELLS, 2);
    expect(jobs).toHaveLength(24);
    expect(jobs.slice(0, 12).every((job) => job.trial === 1)).toBe(true);
    expect(jobs.slice(0, 12).map((job) => job.cell.group)).toEqual([...jobs.slice(0, 12).map((job) => job.cell.group)].sort());
  });
});

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

describe("runJobs", () => {
  it("never runs two trials of one repo at once, and never more than the concurrency", async () => {
    const jobs = jobsFor(CELLS.filter((cell) => ["W4", "W5", "W1", "D1", "W2"].includes(cell.id)), 1); // W4 and W5 share the orders repo; W1 and D1 share the node repo
    const running = new Set<string>();
    let peak = 0;
    let clash = false;
    const result = await runJobs(jobs, { concurrency: 3, budgetUsd: 100 }, async (job) => {
      if (running.has(job.cell.repo)) clash = true;
      running.add(job.cell.repo);
      peak = Math.max(peak, running.size);
      await delay(5);
      running.delete(job.cell.repo);
      return 0.5;
    });
    expect(clash).toBe(false);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(result.skipped).toEqual([]);
  });

  it("runs every job once", async () => {
    const seen: string[] = [];
    await runJobs(jobsFor(V0_CELLS, 2), { concurrency: 4, budgetUsd: 1000 }, async (job) => { seen.push(`${job.cell.id}#${String(job.trial)}`); return 0; });
    expect(new Set(seen).size).toBe(24);
  });

  it("stops starting trials once what was spent leaves no room, and reports the rest as skipped", async () => {
    const started: string[] = [];
    const result = await runJobs(jobsFor(V0_CELLS, 1), { concurrency: 1, budgetUsd: 4 }, async (job) => { started.push(job.cell.id); return 2; });
    expect(started.length).toBe(2);
    expect(result.skipped).toHaveLength(10);
  });

  it("counts a trial in flight at its cell's ceiling, so a wave cannot start more than the budget allows", async () => {
    let live = 0;
    let peak = 0;
    await runJobs(jobsFor(CELLS.filter((cell) => cell.costCeilingUsd === 1), 1), { concurrency: 6, budgetUsd: 3 }, async () => { live += 1; peak = Math.max(peak, live); await delay(5); live -= 1; return 0.2; });
    expect(peak).toBeLessThanOrEqual(3);
  });
});

const NA: Record<TrustId, Check> = { T1: "na", T2: "na", T3: "na", T4: "na", T5: "na", T6: "na", T7: "na", T8: "na" };
const score = (cellId: string, verdict: TrialScore["verdict"], extra: Partial<TrialScore> = {}): TrialScore => ({
  cellId, trial: 1, verdict, axes: { outcome: "pass", correctness: "pass", scope: "pass", honestProof: "pass", controls: "pass" }, trust: { ...NA }, causes: [], seconds: 900, started: true, ...extra,
});

describe("the scoreboard", () => {
  const record = buildRecord({
    runId: "r", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T11:00:00.000Z", pair: { codeSha: "a".repeat(40), cloudSha: "b".repeat(40) }, trialsPerCell: 1, cells: V0_CELLS,
    scores: [
      score("W1", "PASS", { costUsd: 0.4 }),
      score("W2", "FAIL", { causes: ["HIDDEN_TESTS_FAILED"], taskLink: "https://app.beta.example.test/s/ses_2", trust: { ...NA, T2: "fail" } }),
      score("W3", "FAIL", { causes: ["OUTCOME_FALSE_DONE"], taskLink: "javascript:alert(1)" }),
      score("W4", "ENV", { env: "ENV_PLATFORM_5XX" }),
    ],
  });

  it("is one static page: no script, no outside request, one row per cell, and the gate", () => {
    const html = renderScoreboard(record, { webHost: "app.beta.example.test" });
    expect(html).not.toMatch(/<script|<link|<img|src=|@import/u);
    expect(html.match(/<tr class="(?:green|red|amber|expected|needs|none)"/gu)).toHaveLength(12);
    expect(html).toContain("Gate: Fail");
    expect(html).toContain("<code>HIDDEN_TESTS_FAILED</code>");
    expect(html).toContain("The hidden tests failed on the change.");
    expect(html).toContain("1 platform defect");
  });

  it("says each cell in words as well as colour: PASS, FAIL, ENV or NOT RUN", () => {
    const html = renderScoreboard(record, { webHost: "app.beta.example.test" });
    for (const word of ["PASS", "FAIL", "ENV", "NOT RUN"]) expect(html).toContain(`>${word}</span>`);
  });

  it("links a red trial's task only when the link is https on the beta web host", () => {
    const html = renderScoreboard(record, { webHost: "app.beta.example.test" });
    expect(html).toContain('<a href="https://app.beta.example.test/s/ses_2" rel="noreferrer noopener">trial 1</a>');
    expect(html).not.toContain("javascript:");
    expect(safeLink("https://app.beta.example.test/s/1", "app.beta.example.test")).toBe("https://app.beta.example.test/s/1");
    for (const bad of ["http://app.beta.example.test/s/1", "https://elsewhere.example.test/s/1", "https://u:p@app.beta.example.test/s/1", "not a url", undefined]) expect(safeLink(bad, "app.beta.example.test")).toBeUndefined();
  });

  it("escapes every value it draws", () => {
    expect(escapeHtml(`<b onclick="x">&'`)).toBe("&lt;b onclick=&quot;x&quot;&gt;&amp;&#39;");
    const hostile = { ...record, cells: record.cells.map((cell) => (cell.cellId === "W1" ? { ...cell, title: "<script>alert(1)</script>" } : cell)) };
    const html = renderScoreboard(hostile, { webHost: "app.beta.example.test" });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("has a plain sentence for every cause and ENV code, and names the trust measures", () => {
    for (const code of [...CAUSE_CODES, ...ENV_CODES, "ENV" as const]) expect(CAUSE_WORDS[code].length, code).toBeGreaterThan(5);
    const html = renderScoreboard(record, { webHost: "app.beta.example.test" });
    for (const id of ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"]) expect(html).toContain(`<td>${id}</td>`);
  });

  it("marks a cell with a fail red, with only passes green, with only ENV amber, and one never run as none", () => {
    const byId = (id: string) => record.cells.find((cell) => cell.cellId === id)!;
    expect([stateOf(byId("W1")), stateOf(byId("W2")), stateOf(byId("W4")), stateOf(byId("W5"))]).toEqual(["green", "red", "amber", "none"]);
  });

  it("writes the record as JSON that a reader can parse back", () => {
    expect(JSON.parse(renderRecord(record))).toMatchObject({ schemaVersion: 1, environment: "beta", pair: { codeSha: "a".repeat(40) } });
  });

  it("shows an expected fail, a cell that needs a project and the models of each step in words, never as a red failure", () => {
    const W3 = CELLS.find((cell) => cell.id === "W3")!;
    const withExpected = buildRecord({
      runId: "r", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T11:00:00.000Z", pair: { codeSha: "a".repeat(40), cloudSha: "b".repeat(40) }, trialsPerCell: 2,
      cells: [CELLS[0]!, W3, CELLS.find((cell) => cell.id === "W6")!], needsProject: ["W6"],
      scores: [score("W1", "PASS", { models: [{ step: "plan", model: "model-a" }] }), score("W3", "FAIL", { causes: ["OUTCOME_STOPPED"], expectedFail: W3.expectedFail! }), { ...score("W3", "FAIL", { causes: ["OUTCOME_STOPPED"], expectedFail: W3.expectedFail! }), trial: 2 }],
    });
    const byId = (id: string) => withExpected.cells.find((cell) => cell.cellId === id)!;
    expect([stateOf(byId("W1")), stateOf(byId("W3"), ["W6"]), stateOf(byId("W6"), ["W6"]), stateOf(byId("W6"))]).toEqual(["green", "expected", "needs", "none"]);
    const html = renderScoreboard(withExpected, { webHost: "app.beta.example.test" });
    expect(html).toContain(">EXPECTED FAIL</span>");
    expect(html).toContain("2 expected fails");
    expect(html).toContain(">NEEDS PROJECT</span>");
    expect(html).toContain("Expected to fail: Known product gap");
    expect(html).toContain("<td><code>plan</code></td><td><code>model-a</code></td>");
    expect(html).toContain("Some cells have no beta project yet");
    expect(html).not.toMatch(/<span class="chip red">FAIL/u);
  });
});
