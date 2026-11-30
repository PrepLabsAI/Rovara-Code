// W-STOP (a): which limit a refusal names. When several rows fail on SPEND, the stop names the one with the LEAST headroom (cap minus what the row would hold), ties to the narrowest scope (task, person, project, upkeep,
// company); a row that fails only because other calls' holds are open stays the temporary `held` answer (429 budget_held) and never wins over a spend failure. Before: the last failing row that was not held-only won,
// which is the broadest (the company month) whenever the task's own limit was also over. Both meters are held to it (the in-memory fake and the Dynamo meter at the wire).
import { denyNetwork } from "./model-gateway-no-network.js";
import { beforeAll, describe, expect, it } from "vitest";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { binding } from "../../packages/model-gateway/src/limits.js";
import { InMemoryMeter, type Meter, type MeterScope, type ReserveResult } from "../../packages/model-gateway/src/meter.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

beforeAll(denyNetwork);

const TABLES = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers" };
const credentials = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real", sessionToken: "test-session" });
const T0 = Date.UTC(2026, 0, 1);
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const BIG = { task: 1_000_000, projectMonth: 1_000_000, companyMonth: 1_000_000 };
const scopeOf = (tid: string, pid = "web"): MeterScope => ({ iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid, tid });

const meters: ReadonlyArray<readonly [string, () => Meter]> = [
  ["in-memory meter", () => new InMemoryMeter(() => T0)],
  ["Dynamo meter", () => new DynamoMeter({ db: new Dynamo({ region: "us-west-2", credentials, transport: new WireDynamo([...Object.values(TABLES), "gw-prices"]).transport }), tables: TABLES, now: () => T0 })],
];

/** A call that was held and settled at `micros`: spend on the task's, the project's and the company's rows. */
async function spend(meter: Meter, scope: MeterScope, micros: number): Promise<void> {
  const held = await meter.reserve({ scope, caps: BIG, estimateMicros: micros });
  if (!held.ok) throw new Error("setup: the call was refused");
  await meter.settle(held.reservation, micros, { provider: "anthropic", model: "claude-x", kind: "chat", usage, settledAt: T0 });
}
const refusal = (result: ReserveResult) => { if (result.ok || result.reason === "busy") throw new Error(`expected a cap refusal, got ${JSON.stringify(result)}`); return result; };

describe.each(meters)("which limit a refusal names (%s)", (_name, make) => {
  /** This task spent 5 and the company 12 (7 by another task): a new 5-micro call on this task. */
  async function world() {
    const meter = make();
    await spend(meter, scopeOf("other", "elsewhere"), 7);
    await spend(meter, scopeOf("t1"), 5);
    return meter;
  }

  it("task and company month both over: names the tighter, the task (it was the company before, the broadest row that failed)", async () => {
    const meter = await world();
    // task: 8 - (5 + 5) = -2; company: 16 - (12 + 5) = -1. Both fail on spend.
    const refused = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 8, projectMonth: 1_000_000, companyMonth: 16 }, estimateMicros: 5 }));
    expect(refused).toMatchObject({ reason: "cap", item: "task", held: false, limit: { item: "task", headroomMicros: -2 } });
  });

  it("the company month is named when it is the tighter of the two", async () => {
    const meter = await world();
    // task: 100 - 10 = 90 (passes); company: 14 - 17 = -3.
    const refused = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 100, projectMonth: 1_000_000, companyMonth: 14 }, estimateMicros: 5 }));
    expect(refused).toMatchObject({ reason: "cap", item: "company", held: false, limit: { item: "company", headroomMicros: -3 } });
  });

  it("equal headroom goes to the narrowest scope (task, then project, then company)", async () => {
    const meter = await world();
    // task: 8 - 10 = -2; project (this task and the other's? no: the project is 'web', holding this task's 5): 8 - 10 = -2; company: 15 - 17 = -2.
    const refused = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 8, projectMonth: 8, companyMonth: 15 }, estimateMicros: 5 }));
    expect(refused).toMatchObject({ item: "task", limit: { item: "task", headroomMicros: -2 } });
    const noTask = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 1_000, projectMonth: 8, companyMonth: 15 }, estimateMicros: 5 }));
    expect(noTask).toMatchObject({ item: "project", limit: { item: "project", headroomMicros: -2 } });
  });

  it("held-only stays the temporary answer: another call's open hold is a held refusal (429 budget_held), not a stop", async () => {
    const meter = make();
    const open = await meter.reserve({ scope: scopeOf("t1"), caps: BIG, estimateMicros: 8 });
    expect(open.ok).toBe(true);
    const refused = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 10, projectMonth: 1_000_000, companyMonth: 1_000_000 }, estimateMicros: 5 }));
    expect(refused).toMatchObject({ reason: "cap", item: "task", held: true });
  });

  it("a row that is held-only never wins over a spend failure, whichever is narrower", async () => {
    const meter = make();
    // The task's own row fails only on another call's open hold; the project's spend is used up.
    await spend(meter, scopeOf("p0"), 6);
    expect((await meter.reserve({ scope: scopeOf("t1"), caps: BIG, estimateMicros: 8 })).ok).toBe(true);
    const refused = refusal(await meter.reserve({ scope: scopeOf("t1"), caps: { task: 10, projectMonth: 8, companyMonth: 1_000_000 }, estimateMicros: 5 }));
    // task: committed 8 + 5 > 10 but spent 0 <= 5 (held-only); project: committed 14 + 5 > 8 and spent 6 > 3 (spend).
    expect(refused).toMatchObject({ reason: "cap", item: "project", held: false });
  });
});

describe("raising a cap never turns a pass into a stop (property, in-memory meter)", () => {
  it("over many seeded states and cap sets, a reservation that passes still passes under every larger cap", async () => {
    let seed = 20_261_129;
    const next = (to: number): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % to; };
    for (let round = 0; round < 150; round += 1) {
      const history = Array.from({ length: next(4) }, () => ({ tid: `t${String(next(3))}`, pid: next(2) === 0 ? "web" : "api", micros: 1 + next(9), settle: next(2) === 0 }));
      const build = async (): Promise<InMemoryMeter> => {
        const meter = new InMemoryMeter(() => T0);
        for (const call of history) {
          const held = await meter.reserve({ scope: scopeOf(call.tid, call.pid), caps: BIG, estimateMicros: call.micros });
          if (held.ok && call.settle) await meter.settle(held.reservation, call.micros, { provider: "anthropic", model: "claude-x", kind: "chat", usage, settledAt: T0 });
        }
        return meter;
      };
      const caps = { task: next(40), projectMonth: next(60), companyMonth: next(80) };
      const larger = { task: caps.task + next(20), projectMonth: caps.projectMonth + next(20), companyMonth: caps.companyMonth + next(20) };
      const scope = scopeOf(`t${String(next(3))}`, next(2) === 0 ? "web" : "api");
      const estimate = 1 + next(9);
      const first = await (await build()).reserve({ scope, caps, estimateMicros: estimate });
      const second = await (await build()).reserve({ scope, caps: larger, estimateMicros: estimate });
      if (first.ok) expect(second.ok, `round ${String(round)}: caps ${JSON.stringify(caps)} passed, ${JSON.stringify(larger)} stopped`).toBe(true);
    }
  });
});

describe("the tie order is written down, not an accident of row order", () => {
  const rows = ["task", "person", "project", "upkeep", "company"] as const;
  const tie = (item: (typeof rows)[number], held = false) => ({ item, held, headroomMicros: -2, spentMicros: 0, capMicros: 0 });
  it("at equal headroom the narrower row is named, for every pair of rows, in either input order", () => {
    rows.forEach((narrower, i) => rows.slice(i + 1).forEach((broader) => {
      expect(binding([tie(narrower), tie(broader)])?.item, `${narrower} before ${broader}`).toBe(narrower);
      expect(binding([tie(broader), tie(narrower)])?.item, `${broader} listed first`).toBe(narrower);
    }));
  });
  it("the same order holds among rows that fail only because other calls' holds are open", () => {
    expect(binding([tie("company", true), tie("project", true)])).toMatchObject({ item: "project", held: true });
    expect(binding([tie("project", true), tie("company", true)])).toMatchObject({ item: "project", held: true });
  });
});
