// scripts/gating-test: the options (a cap may only be lowered), the committed sample fixtures, the gateway caller (fake fetch, no network), the JSON-file writers, and a dry run that calls nothing.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertRovaraPayer, gatewayCaller, parseRovaraCompanies, rovaraTokenFromFile, tokenFromFile } from "../../scripts/gating-test/gateway-caller.js";
import { main, parseModelsFile, ratingsWriterOf, readOptions } from "../../scripts/gating-test/run.js";
import { GATING_CAPS_DEFAULT, JsonFileRatingsWriter, JsonLinesAuditWriter, parseCasesFile, type GatingRating, type RunAuditRecord } from "../../packages/worker/src/verification/gating-test/index.js";

const FIXTURES = join(import.meta.dirname, "../../scripts/gating-test/fixtures");
const dirs: string[] = [];
const tmp = async () => { const dir = await mkdtemp(join(tmpdir(), "gating-")); dirs.push(dir); return dir; };
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("the sample fixtures", () => {
  it("are three made-up cases, one of each set, and two made-up models", async () => {
    const cases = parseCasesFile(await readFile(join(FIXTURES, "sample-cases.json"), "utf8"));
    expect(cases.map((c) => c.set)).toEqual(["flaw", "bug", "correct"]);
    expect(cases.every((c) => c.id.startsWith("sample-"))).toBe(true);
    expect(parseModelsFile(await readFile(join(FIXTURES, "sample-models.json"), "utf8")).map((m) => m.name)).toEqual(["sample-model-small", "sample-model-large"]);
  });
});

describe("the options", () => {
  const base = ["--cases", "c", "--models", "m", "--ratings", "r", "--audit", "a"];
  it("default to the 4.2 caps, a manual trigger and no live calls", () => {
    expect(readOptions(base)).toMatchObject({ trigger: "manual", live: false, onlyUnmeasured: false, caps: GATING_CAPS_DEFAULT });
  });
  it("a cap may be lowered and never raised, and the new-model trigger measures only unmeasured models", () => {
    expect(readOptions([...base, "--cap-model-usd", "1"]).caps.perModelMicros).toBe(1_000_000);
    expect(() => readOptions([...base, "--cap-model-usd", "6"])).toThrow(/default cap/u);
    expect(() => readOptions([...base, "--cap-run-usd", "0"])).toThrow();
    expect(readOptions([...base, "--trigger", "new-model"]).onlyUnmeasured).toBe(true);
    expect(() => readOptions([...base, "--trigger", "daily"])).toThrow(/--trigger/u);
    expect(() => readOptions(["--cases", "c"])).toThrow(/--models is required/u);
  });
});

describe("where the ratings go", () => {
  const base = ["--cases", "c", "--models", "m", "--audit", "a"];
  it("to the ratings store when a table is named, to the JSON file when a file is, and never both or neither", async () => {
    expect(readOptions([...base, "--ratings-table", "gw-prices"])).toMatchObject({ ratingsTable: "gw-prices", ratings: undefined });
    expect(readOptions([...base, "--ratings", "r.json"])).toMatchObject({ ratingsTable: undefined, ratings: "r.json" });
    expect(() => readOptions(base)).toThrow(/--ratings or --ratings-table is required/u);
    expect(() => readOptions([...base, "--ratings", "r", "--ratings-table", "t"])).toThrow(/not both/u);
    expect(() => ratingsWriterOf({ ratings: undefined, ratingsTable: "gw-prices" }, {})).toThrow(/AWS_REGION/u);
    expect(ratingsWriterOf({ ratings: undefined, ratingsTable: "gw-prices" }, { AWS_REGION: "us-west-2", AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "test-secret-not-real" }).constructor.name).toBe("StoreRatingsWriter");
    expect(ratingsWriterOf({ ratings: "r.json", ratingsTable: undefined }).constructor.name).toBe("JsonFileRatingsWriter");
  });
});

describe("the dry run", () => {
  it("prints the plan and calls nothing (no gateway address is even needed)", async () => {
    const dir = await tmp();
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => { output.push(String(text)); return true; });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await main(["--cases", join(FIXTURES, "sample-cases.json"), "--models", join(FIXTURES, "sample-models.json"), "--ratings", join(dir, "ratings.json"), "--audit", join(dir, "audit.jsonl")]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(output.join("")).toContain("sample-model-small: would run");
    expect(output.join("")).toContain("Nothing was called");
    await expect(readFile(join(dir, "audit.jsonl"))).rejects.toThrow();
  });
  it("--live without the gateway settings stops before any call", async () => {
    const dir = await tmp();
    delete process.env["GATING_TEST_GATEWAY_URL"];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(main(["--cases", join(FIXTURES, "sample-cases.json"), "--models", join(FIXTURES, "sample-models.json"), "--ratings", join(dir, "r.json"), "--audit", join(dir, "a.jsonl"), "--live"])).rejects.toThrow(/GATING_TEST_GATEWAY_URL/u);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the gateway caller", () => {
  const body = { max_tokens: 5, system: "s", messages: [{ role: "user" as const, content: "p" }] satisfies [{ role: "user"; content: string }], tools: [{ name: "t", description: "d", input_schema: {} }] satisfies [{ name: string; description: string; input_schema: unknown }] };
  const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ content: [{ type: "text", text: "x" }], usage: { input_tokens: 7, output_tokens: 3 } }), { status: 200 }));
  it("posts the Messages body with the model and the bearer token to /v1/messages, and reads the usage", async () => {
    const fetchMock = okFetch();
    const caller = gatewayCaller({ address: "https://gateway.example", readToken: async () => "TOKEN-VALUE", fetch: fetchMock });
    expect(await caller.call("model-a", body)).toEqual({ content: [{ type: "text", text: "x" }], inputTokens: 7, outputTokens: 3 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe("https://gateway.example/v1/messages");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer TOKEN-VALUE");
    expect(JSON.parse(init.body as string)).toMatchObject({ model: "model-a", max_tokens: 5 });
  });
  it("refuses a plain-http address unless it is loopback", () => {
    expect(() => gatewayCaller({ address: "http://gateway.example", readToken: async () => "t" })).toThrow(/https/u);
    expect(() => gatewayCaller({ address: "http://127.0.0.1:8080", readToken: async () => "t" })).not.toThrow();
  });
  it("a refusal or an unreadable answer throws a fixed message that holds neither the token nor the answer's text", async () => {
    for (const answer of [new Response("SECRET-ANSWER-TEXT", { status: 500 }), new Response(JSON.stringify({ content: "no", usage: {} }), { status: 200 })]) {
      const caller = gatewayCaller({ address: "https://gateway.example", readToken: async () => "TOKEN-VALUE", fetch: async () => answer });
      const error = await caller.call("m", body).catch((e: Error) => e);
      expect((error as Error).message).not.toMatch(/TOKEN-VALUE|SECRET-ANSWER-TEXT/u);
    }
  });
  it("reads the token from a file on every call, and refuses a file that is not one token", async () => {
    const dir = await tmp();
    const path = join(dir, "token");
    await writeFile(path, "first\n");
    const read = tokenFromFile(path);
    expect(await read()).toBe("first");
    await writeFile(path, "second\n");
    expect(await read()).toBe("second");
    await writeFile(path, "two words");
    await expect(read()).rejects.toThrow(/one token/u);
  });
});

describe("the payer check (owner: only Rovara's own Bedrock, never a customer's key)", () => {
  const ROVARA = "org_aaaaaaaaaaaaaaaaaaaa";
  const COMPANY = "org_bbbbbbbbbbbbbbbbbbbb";
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = (cid: string, header: Record<string, unknown> = { typ: "rovara-task+jwt", alg: "RS256" }) => [part(header), part({
    iss: "rovara", aud: "rovara-model-gateway", jti: "11111111-1111-4111-8111-111111111111", iat: 1000, nbf: 970, exp: 1900, cid, pid: "gating-test", pay: { kind: "project", project: "gating-test" },
    tid: "gating-test", ws: "22222222-2222-4222-8222-222222222222", op: "33333333-3333-4333-8333-333333333333", stp: "review", mdl: ["model-a"],
  }), "c2lnbmF0dXJl"].join(".");
  const rovara = parseRovaraCompanies(ROVARA);

  it("accepts a task token of one of Rovara's own companies", () => {
    expect(() => assertRovaraPayer(token(ROVARA), rovara)).not.toThrow();
  });
  it("refuses a company's token, a token of another type, and anything that is not a task token, without echoing it", () => {
    for (const bad of [token(COMPANY), token(ROVARA, { typ: "JWT", alg: "RS256" }), token(ROVARA, { typ: "rovara-task+jwt", alg: "none" }), "TOKEN-VALUE", `${part({ typ: "rovara-task+jwt", alg: "RS256" })}.${part({ cid: ROVARA })}.x`]) {
      const error = (() => { try { assertRovaraPayer(bad, rovara); return undefined; } catch (e) { return e as Error; } })();
      expect(error?.message).toMatch(/not one for Rovara's own payer/u);
      expect(error?.message).not.toContain(bad);
    }
  });
  it("cannot be skipped: no company list, or a malformed one, is refused", () => {
    expect(() => parseRovaraCompanies(undefined)).toThrow(/names no company/u);
    expect(() => parseRovaraCompanies(" , ")).toThrow(/names no company/u);
    expect(() => parseRovaraCompanies("acme")).toThrow(/company ids/u);
  });
  it("every token read is checked, so a company token swapped into the file mid-run is refused", async () => {
    const dir = await tmp();
    const path = join(dir, "token");
    await writeFile(path, token(ROVARA));
    const read = rovaraTokenFromFile(path, rovara);
    expect(await read()).toBe(token(ROVARA));
    await writeFile(path, token(COMPANY));
    await expect(read()).rejects.toThrow(/not one for Rovara's own payer/u);
  });
  it("--live with a company's token, or without the company list, stops before any call", async () => {
    const dir = await tmp();
    const path = join(dir, "token");
    await writeFile(path, token(COMPANY));
    const saved = { ...process.env };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const args = ["--cases", join(FIXTURES, "sample-cases.json"), "--models", join(FIXTURES, "sample-models.json"), "--ratings", join(dir, "r.json"), "--audit", join(dir, "a.jsonl"), "--live"];
    try {
      Object.assign(process.env, { GATING_TEST_GATEWAY_URL: "https://gateway.example", GATING_TEST_TOKEN_FILE: path, GATING_TEST_ROVARA_COMPANIES: ROVARA });
      await expect(main(args)).rejects.toThrow(/not one for Rovara's own payer/u);
      delete process.env["GATING_TEST_ROVARA_COMPANIES"];
      await writeFile(path, token(ROVARA));
      await expect(main(args)).rejects.toThrow(/names no company/u);
    } finally {
      for (const key of ["GATING_TEST_GATEWAY_URL", "GATING_TEST_TOKEN_FILE", "GATING_TEST_ROVARA_COMPANIES"]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(readFile(join(dir, "a.jsonl"))).rejects.toThrow();
  });
});

describe("the JSON-file writers", () => {
  const rating = (model: string, job: GatingRating["job"], band: GatingRating["band"]): GatingRating => ({ model, canonical: model, version: "1", job, band, gateRating: band === "full" ? "full" : "notes only", score: { caught: 1, planted: 1, wrongBlocks: 0, correct: 1 }, complete: false, rerun: false, runId: "r", measuredAt: "2026-12-07T07:00:00.000Z", requestDigest: "q", casesDigest: "c", fingerprint: "f" });
  it("replaces a model's rating for a job and keeps the rest", async () => {
    const dir = await tmp();
    const writer = new JsonFileRatingsWriter(join(dir, "nested", "ratings.json"));
    expect(await writer.latest("a")).toEqual([]);
    await writer.write([rating("a", "code_review", "none"), rating("b", "code_review", "full")]);
    await writer.write([rating("a", "code_review", "full")]);
    expect((await writer.latest("a")).map((r) => r.band)).toEqual(["full"]);
    expect((await writer.latest("b")).map((r) => r.band)).toEqual(["full"]);
    expect((JSON.parse(await readFile(join(dir, "nested", "ratings.json"), "utf8")) as { schema: string }).schema).toBe("rovara-gating-ratings/1");
  });
  it("refuses a file that is not a ratings file", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "r.json"), "{}");
    await expect(new JsonFileRatingsWriter(join(dir, "r.json")).latest("a")).rejects.toThrow(/not a gating ratings file/u);
  });
  it("appends one audit line per run and sums the day's spend", async () => {
    const dir = await tmp();
    const audit = new JsonLinesAuditWriter(join(dir, "audit.jsonl"));
    expect(await audit.spentOnDay("2026-12-07")).toBe(0);
    const record = (startedAt: string, total: number): RunAuditRecord => ({ runId: startedAt, startedAt, endedAt: startedAt, trigger: "weekly", models: [], totalCostMicros: total, caps: { ...GATING_CAPS_DEFAULT }, requestDigest: "q", casesDigest: "c" });
    await audit.append(record("2026-12-07T07:00:00.000Z", 100));
    await audit.append(record("2026-12-07T09:00:00.000Z", 250));
    await audit.append(record("2026-12-08T07:00:00.000Z", 999));
    expect(await audit.spentOnDay("2026-12-07")).toBe(350);
    expect((await readFile(join(dir, "audit.jsonl"), "utf8")).trim().split("\n")).toHaveLength(3);
  });
});
