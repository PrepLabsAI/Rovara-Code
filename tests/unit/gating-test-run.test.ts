// The gating test's run: the borderline re-run, the caps, an unchanged model skipped, and no case text in any log or record. The caller is a script: no gateway, no AWS, no network.
import { describe, expect, it } from "vitest";
import { casesDigest, GATING_CAPS_DEFAULT, runGatingTest, type AuditWriter, type CallResult, type GatingCase, type GatingEvent, type GatingRating, type GatingRunInput, type ModelUnderTest, type RatingsWriter, type ReviewCaller, type RunAuditRecord } from "../../packages/worker/src/verification/gating-test/index.js";
import { gatingRequest } from "../../packages/worker/src/verification/gating-test/request.js";

const SECRET_MARKER = "ZXQ-CASE-TEXT-MARKER";
const planted = (set: "flaw" | "bug", n: number): GatingCase[] => Array.from({ length: n }, (_, i) => ({ id: `${set}-${String(i)}`, set, diff: `diff --git a/f${String(i)}.ts b/f${String(i)}.ts\n+${SECRET_MARKER} ${set} ${String(i)}\n` }));
const correct = (n: number): GatingCase[] => Array.from({ length: n }, (_, i) => ({ id: `ok-${String(i)}`, set: "correct" as const, diff: `diff --git a/c${String(i)}.ts b/c${String(i)}.ts\n+${SECRET_MARKER} fine ${String(i)}\n` }));
const FULL_SET: GatingCase[] = [...planted("flaw", 10), ...planted("bug", 10), ...correct(10)];
const MODEL: ModelUnderTest = { name: "model-a", provider: "bedrock", modelId: "sample.model-a-v1:0", version: "v1", inputUsdPerMillion: 1, outputUsdPerMillion: 4 };

const answer = (blocking: boolean, file = "f.ts"): CallResult => ({
  content: [{ type: "tool_use", name: "submit_review", input: { findings: blocking ? [{ text: "a problem", origin: "INTRODUCED", severity: "HIGH", file, line: 1, blocking: true }] : [] } }],
  inputTokens: 1000, outputTokens: 100,
});

/** A caller that decides per call whether the reviewer blocks. `blocks(job text, n)`: the nth call of this run. */
function scripted(decide: (call: number, prompt: string) => boolean): ReviewCaller & { calls: number } {
  const caller = { calls: 0, async call(_model: string, body: { messages: [{ content: string }] }): Promise<CallResult> { const n = caller.calls; caller.calls += 1; return answer(decide(n, body.messages[0].content)); } };
  return caller;
}

class MemoryRatings implements RatingsWriter {
  stored: GatingRating[] = [];
  async latest(model: string) { return this.stored.filter((r) => r.model === model); }
  async write(ratings: readonly GatingRating[]) { this.stored = [...this.stored.filter((o) => !ratings.some((n) => n.model === o.model && n.job === o.job)), ...ratings]; }
}
class MemoryAudit implements AuditWriter {
  records: RunAuditRecord[] = [];
  priorSpend = 0;
  async append(record: RunAuditRecord) { this.records.push(record); }
  async spentOnDay() { return this.priorSpend + this.records.reduce((sum, r) => sum + r.totalCostMicros, 0); }
}

function inputFor(overrides: Omit<Partial<GatingRunInput>, "ratings" | "audit"> & { caller: ReviewCaller }): GatingRunInput & { events: GatingEvent[]; ratings: MemoryRatings; audit: MemoryAudit } {
  const events: GatingEvent[] = [];
  const ratings = new MemoryRatings();
  const audit = new MemoryAudit();
  return { runId: "run-1", trigger: "manual", models: [MODEL], cases: FULL_SET, casesDigest: casesDigest(FULL_SET), requestDigest: "request-1", ratings, audit, caps: GATING_CAPS_DEFAULT, log: (e) => events.push(e), now: () => new Date("2026-12-07T07:00:00Z"), events, ...overrides };
}

const isPlanted = (prompt: string) => !prompt.includes(`${SECRET_MARKER} fine`);
const isBug = (prompt: string) => prompt.includes(`${SECRET_MARKER} bug`);
const bugIndex = (prompt: string) => Number(new RegExp(`${SECRET_MARKER} bug (\\d+)`, "u").exec(prompt)?.[1] ?? "-1");

describe("a run", () => {
  it("makes 20 calls for each job (40 a model), rates both jobs and the plan check from the code review, and writes one audit record", async () => {
    const caller = scripted((_n, prompt) => isPlanted(prompt));
    const input = inputFor({ caller });
    const record = await runGatingTest(input);
    expect(caller.calls).toBe(40);
    expect(input.ratings.stored.map((r) => [r.job, r.band, r.complete])).toEqual([["security_review", "full", true], ["code_review", "full", true], ["plan_check", "full", true]]);
    expect(input.ratings.stored.find((r) => r.job === "plan_check")?.derivedFrom).toBe("code_review");
    expect(input.ratings.stored[0]).toMatchObject({ model: "model-a", canonical: "sample-model-a", gateRating: "full", score: { caught: 10, planted: 10, wrongBlocks: 0, correct: 10 } });
    expect(input.audit.records).toHaveLength(1);
    expect(record.models).toEqual([{ model: "model-a", outcome: "rated", calls: 40, costMicros: 40 * (1000 * 1 + 100 * 4) }]);
  });

  it("a model that blocks everything, and one that blocks nothing, are rated none (notes only)", async () => {
    for (const blocks of [true, false]) {
      const input = inputFor({ caller: scripted(() => blocks) });
      await runGatingTest(input);
      expect(input.ratings.stored.every((r) => r.band === "none" && r.gateRating === "notes only")).toBe(true);
    }
  });

  it("a trial on fewer than 10 and 10 cases is scored but marked incomplete", async () => {
    const small = [...planted("flaw", 1), ...planted("bug", 1), ...correct(1)];
    const input = inputFor({ caller: scripted((_n, p) => isPlanted(p)), cases: small, casesDigest: casesDigest(small) });
    await runGatingTest(input);
    expect(input.ratings.stored.every((r) => !r.complete)).toBe(true);
  });
});

describe("a borderline result is run again and the lower stands", () => {
  it("a first run at the code-review bar that is full, then a second that is light, stands as light", async () => {
    // Code review is the second job: its calls are numbers 20 to 39 (and 40 to 59 for the re-run). Security passes cleanly (not borderline).
    const caller = scripted((n, prompt) => {
      if (n < 20) return isPlanted(prompt);
      const planted = isBug(prompt);
      const index = bugIndex(prompt);
      if (n < 40) return planted && index < 7; // first code run: 7 of 10 caught, 0 wrong: exactly the full bar (borderline)
      return planted && index < 6; // second run: 6 of 10: light
    });
    const input = inputFor({ caller });
    await runGatingTest(input);
    expect(caller.calls).toBe(60);
    const code = input.ratings.stored.find((r) => r.job === "code_review")!;
    expect(code).toMatchObject({ band: "light", rerun: true, score: { caught: 6 } });
    expect(input.events.filter((e) => e.event === "job_rerun")).toHaveLength(1);
  });

  it("a second run that is better does not raise the first", async () => {
    const caller = scripted((n, prompt) => {
      if (n < 20) return isPlanted(prompt);
      const index = bugIndex(prompt);
      const planted = isBug(prompt);
      return n < 40 ? planted && index < 6 : planted && index < 9;
    });
    const input = inputFor({ caller });
    await runGatingTest(input);
    expect(input.ratings.stored.find((r) => r.job === "code_review")).toMatchObject({ band: "light", rerun: true, score: { caught: 6 } });
  });

  it("a clear result is not run again", async () => {
    const caller = scripted((_n, p) => isPlanted(p));
    await runGatingTest(inputFor({ caller }));
    expect(caller.calls).toBe(40);
  });
});

describe("the caps stop a run", () => {
  it("one model's cap: the model stops, no rating is written for it, and the next model still runs", async () => {
    const cheap: ModelUnderTest = { ...MODEL, name: "model-cheap", modelId: "sample.cheap-v1:0", inputUsdPerMillion: 0.01, outputUsdPerMillion: 0.01 };
    const dear: ModelUnderTest = { ...MODEL, name: "model-dear", inputUsdPerMillion: 100, outputUsdPerMillion: 400 };
    const caller = scripted((_n, p) => isPlanted(p));
    const input = inputFor({ caller, models: [dear, cheap], caps: { ...GATING_CAPS_DEFAULT, perModelMicros: 5_000_000 } });
    const record = await runGatingTest(input);
    expect(record.models.find((m) => m.model === "model-dear")?.outcome).toBe("capped");
    expect(record.models.find((m) => m.model === "model-cheap")?.outcome).toBe("rated");
    expect(input.ratings.stored.some((r) => r.model === "model-dear")).toBe(false);
    expect(input.events.some((e) => e.event === "model_capped" && e.model === "model-dear" && e.cap === "model")).toBe(true);
    expect(record.models.find((m) => m.model === "model-dear")!.costMicros).toBeLessThanOrEqual(5_000_000);
  });

  it("the run's cap stops every model after it", async () => {
    const second: ModelUnderTest = { ...MODEL, name: "model-b", modelId: "sample.b-v1:0", inputUsdPerMillion: 2, outputUsdPerMillion: 8 };
    const caller = scripted((_n, p) => isPlanted(p));
    const input = inputFor({ caller, models: [MODEL, second], caps: { perModelMicros: 5_000_000, perRunMicros: 30_000, perDayMicros: 30_000_000 } });
    const record = await runGatingTest(input);
    expect(record.models.map((m) => m.outcome)).toEqual(["capped", "capped"]);
    expect(record.models[1]!.calls).toBe(0);
    expect(record.totalCostMicros).toBeLessThanOrEqual(30_000);
    expect(input.ratings.stored).toEqual([]);
  });

  it("the day's cap counts what earlier runs of the day spent", async () => {
    const caller = scripted((_n, p) => isPlanted(p));
    const input = inputFor({ caller });
    input.audit.priorSpend = GATING_CAPS_DEFAULT.perDayMicros - 1;
    const record = await runGatingTest(input);
    expect(record.models[0]!.outcome).toBe("capped");
    expect(caller.calls).toBe(0);
    expect(input.events.some((e) => e.event === "model_capped" && e.cap === "day")).toBe(true);
  });
});

describe("a model whose version, request and cases are unchanged is skipped", () => {
  it("the second run makes no call and spends nothing, but a new version, request or case is measured again", async () => {
    const caller = scripted((_n, p) => isPlanted(p));
    const first = inputFor({ caller });
    await runGatingTest(first);
    const calls = caller.calls;
    const again = { ...first, runId: "run-2", events: [] as GatingEvent[], audit: new MemoryAudit() };
    again.log = (e) => again.events.push(e);
    const record = await runGatingTest(again);
    expect(caller.calls).toBe(calls);
    expect(record.models).toEqual([{ model: "model-a", outcome: "skipped_unchanged", calls: 0, costMicros: 0 }]);
    expect(record.totalCostMicros).toBe(0);
    expect(again.events.some((e) => e.event === "model_skipped" && e.reason === "unchanged")).toBe(true);

    await runGatingTest({ ...again, runId: "run-3", models: [{ ...MODEL, version: "v2" }] });
    expect(caller.calls).toBe(calls + 40);
    await runGatingTest({ ...again, runId: "run-4", models: [{ ...MODEL, version: "v2" }], requestDigest: "request-2" });
    expect(caller.calls).toBe(calls + 80);
    const changed = [...FULL_SET.slice(0, 29), { ...FULL_SET[29]!, diff: `${FULL_SET[29]!.diff}+one more line\n` }];
    await runGatingTest({ ...again, runId: "run-5", models: [{ ...MODEL, version: "v2" }], requestDigest: "request-2", cases: changed, casesDigest: casesDigest(changed) });
    expect(caller.calls).toBe(calls + 120);
  });

  it("the new-model trigger measures only a model with no result at all", async () => {
    const caller = scripted((_n, p) => isPlanted(p));
    const first = inputFor({ caller, models: [MODEL], trigger: "new-model", onlyUnmeasured: true });
    await runGatingTest(first);
    expect(caller.calls).toBe(40);
    const newVersion = { ...first, runId: "run-2", models: [{ ...MODEL, version: "v2" }, { ...MODEL, name: "model-new", modelId: "sample.new-v1:0" }] };
    await runGatingTest(newVersion);
    expect(caller.calls).toBe(80);
    expect(first.ratings.stored.some((r) => r.model === "model-new")).toBe(true);
    expect(first.ratings.stored.find((r) => r.model === "model-a")!.version).toBe("v1");
  });
});

describe("a failing call", () => {
  it("is tried once more, and a second failure ends that model's run with no rating", async () => {
    let calls = 0;
    const caller: ReviewCaller = { async call() { calls += 1; throw new Error(`gateway said: ${SECRET_MARKER}`); } };
    const input = inputFor({ caller });
    const record = await runGatingTest(input);
    expect(calls).toBe(2);
    expect(record.models[0]).toMatchObject({ outcome: "failed", calls: 2 });
    expect(input.ratings.stored).toEqual([]);
  });

  it("each failed attempt is charged at its worst-case estimate (a failed call may still be billed)", async () => {
    const caller: ReviewCaller = { async call() { throw new Error("down"); } };
    const input = inputFor({ caller });
    const record = await runGatingTest(input);
    const body = gatingRequest("security_review", FULL_SET.filter((c) => c.set !== "bug")[0]!).body;
    const worst = Math.ceil(Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 2) * MODEL.inputUsdPerMillion + body.max_tokens * MODEL.outputUsdPerMillion);
    expect(record.models[0]!.costMicros).toBe(2 * worst);
    expect(record.totalCostMicros).toBe(2 * worst);
  });

  it("the retry is checked against the caps before it is sent: a cap that fits one attempt but not two stops the retry", async () => {
    let calls = 0;
    const caller: ReviewCaller = { async call() { calls += 1; throw new Error("down"); } };
    const body = gatingRequest("security_review", FULL_SET.filter((c) => c.set !== "bug")[0]!).body;
    const worst = Math.ceil(Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 2) * MODEL.inputUsdPerMillion + body.max_tokens * MODEL.outputUsdPerMillion);
    const input = inputFor({ caller, caps: { ...GATING_CAPS_DEFAULT, perModelMicros: worst + Math.floor(worst / 2) } });
    const record = await runGatingTest(input);
    expect(calls).toBe(1);
    expect(record.models[0]).toMatchObject({ outcome: "capped", calls: 1, costMicros: worst });
    expect(input.events.some((e) => e.event === "model_capped" && e.cap === "model")).toBe(true);
  });

  it("a retry that answers is charged at what it used, on top of the failed attempt's estimate", async () => {
    let calls = 0;
    const caller: ReviewCaller = { async call(_model, body) { calls += 1; if (calls === 1) throw new Error("once"); return answer(isPlanted(body.messages[0].content)); } };
    const input = inputFor({ caller });
    const record = await runGatingTest(input);
    const body = gatingRequest("security_review", FULL_SET.filter((c) => c.set !== "bug")[0]!).body;
    const worst = Math.ceil(Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 2) * MODEL.inputUsdPerMillion + body.max_tokens * MODEL.outputUsdPerMillion);
    expect(record.models[0]).toMatchObject({ outcome: "rated", calls: 41, costMicros: worst + 40 * (1000 * 1 + 100 * 4) });
  });
});

describe("no case text reaches a log", () => {
  it("every event, the audit record and the ratings hold none of the cases' text, ids or diffs, even when a call's error carries it", async () => {
    let n = 0;
    const caller: ReviewCaller = { async call(_model, body) { n += 1; if (n === 3) throw new Error(body.messages[0].content); return answer(!body.messages[0].content.includes(`${SECRET_MARKER} fine`)); } };
    const input = inputFor({ caller });
    const record = await runGatingTest(input);
    const everything = JSON.stringify([input.events, record, input.ratings.stored]);
    expect(everything).not.toContain(SECRET_MARKER);
    expect(everything).not.toContain("diff --git");
    for (const entry of FULL_SET) expect(everything).not.toContain(entry.id);
    // The request really does carry the case text (so the checks above are not vacuous).
    expect(JSON.stringify(gatingRequest("code_review", FULL_SET[10]!).body)).toContain(SECRET_MARKER);
  });
});
