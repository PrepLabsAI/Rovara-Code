// PRODUCT-AI S3: the ONE product family table and what reads it: the eval rows, the judge pin per row, the sandbox's variables per row, the dry run's box variables, the helper's row line and the worker's model pin.
import { describe, expect, it } from "vitest";
import {
  EVAL_DRAFT_PROVIDERS, EVAL_PRODUCT_ROWS, EvalDiscoverySuiteSchema, PRODUCT_BOX_VARIABLES, PRODUCT_FAMILIES, PRODUCT_PLAIN_ROWS, PRODUCT_ROWS, evalCommandFingerprintOf, evalJudgePinOf, evalProductRowLabel,
  productFamilyOf, productPlainOf, productPlainTarget, MODEL_REDIRECT_ENV_NAMES, EVAL_BEDROCK_COST_WORDS, evalOwnKeyCostWords,
} from "@agentx/contracts";
import { evalApprovalSentence } from "../../packages/broker/src/core/setup-agent/eval-cost.js";
import { PRODUCT_WIRES } from "../../packages/model-gateway/src/product-wires.js";
import { evalFramePin, evalModelBodyPin, evalModelPathPattern } from "../../packages/worker/src/verification/eval-wiring.js";
import { evalHelperRow, freshEvalEnvironment } from "../../packages/worker/src/verification/eval-bridged-exec.js";
import { findMissingEnvVars } from "../../packages/worker/src/verification/eval-dry-run.js";
import { MODEL_DUMMY_KEY, plainProductVariables } from "../../packages/worker/src/model-sandbox-env.js";

const TOKEN = "runtoken0123456789";
const enc = new TextEncoder();
const frame = (row: string, path: string, body: unknown, over: Record<string, unknown> = {}) => ({ row, method: "POST", path, query: "", headers: [], body: enc.encode(typeof body === "string" ? body : JSON.stringify(body)), ...over });

describe("the table", () => {
  it("is the closed list of six rows, frozen, each named by its own id and gateway segment", () => {
    expect([...PRODUCT_ROWS]).toEqual(["gemini", "vertex", "bedrock", "openai", "openrouter", "anthropic"]);
    expect([...PRODUCT_PLAIN_ROWS]).toEqual(["openai", "openrouter", "anthropic"]);
    expect(Object.isFrozen(PRODUCT_FAMILIES)).toBe(true);
    for (const row of PRODUCT_ROWS) { expect(PRODUCT_FAMILIES[row].row).toBe(row); expect(PRODUCT_FAMILIES[row].segment).toBe(row); }
    expect(PRODUCT_ROWS.filter((row) => PRODUCT_FAMILIES[row].plain !== undefined)).toEqual([...PRODUCT_PLAIN_ROWS]);
  });
  it("never reads a prototype name or a row it does not list", () => {
    for (const bad of ["__proto__", "constructor", "toString", "hasOwnProperty", "cohere", "gemini-openai", "", " openai", "OpenAI", 7, undefined, null]) {
      expect(productFamilyOf(bad), String(bad)).toBeUndefined();
      expect(productPlainOf(bad), String(bad)).toBeUndefined();
      expect(productPlainTarget(bad, "/v1/chat/completions", ""), String(bad)).toBeUndefined();
    }
    expect(productPlainOf("gemini")).toBeUndefined(); expect(productPlainOf("vertex")).toBeUndefined(); expect(productPlainOf("bedrock")).toBeUndefined();
  });
  it("the plain rows name the wire the SDK speaks, and every variable they set is an allow-listed redirect name", () => {
    expect(PRODUCT_FAMILIES.openai.wire).toBe("openai_compatible"); expect(PRODUCT_FAMILIES.openrouter.wire).toBe("openai_compatible"); expect(PRODUCT_FAMILIES.anthropic.wire).toBe("anthropic_messages");
    const allowed: readonly string[] = MODEL_REDIRECT_ENV_NAMES;
    for (const row of PRODUCT_PLAIN_ROWS) for (const name of PRODUCT_FAMILIES[row].boxVariables) expect(allowed, `${row} ${name}`).toContain(name);
  });
  it("its plain paths are exactly the gateway's wires (a path or query added on one side alone fails here)", () => {
    const gateway = PRODUCT_WIRES.flatMap((wire) => wire.queries.map((query) => `${wire.provider}:${wire.path}?${query}`)).sort();
    const table = PRODUCT_PLAIN_ROWS.flatMap((row) => { const spec = productPlainOf(row)!; return spec.plain.paths.flatMap((path) => spec.plain.queries.map((query) => `${row}:/v1/product/${spec.segment}${productPlainTarget(row, path, query)!.path}?${query}`)); }).sort();
    expect(table).toEqual(gateway);
  });
});

describe("the exact paths and queries a plain-token call may have", () => {
  it("OpenAI takes Chat Completions and Responses, OpenRouter only Chat (under /api), Anthropic Messages with no query or beta=true", () => {
    expect(productPlainTarget("openai", "/v1/chat/completions", "")).toEqual({ path: "/v1/chat/completions", query: "" });
    expect(productPlainTarget("openai", "/v1/responses", "")).toEqual({ path: "/v1/responses", query: "" });
    expect(productPlainTarget("openrouter", "/v1/chat/completions", "")).toEqual({ path: "/api/v1/chat/completions", query: "" });
    expect(productPlainTarget("openrouter", "/v1/responses", "")).toBeUndefined();
    expect(productPlainTarget("anthropic", "/v1/messages", "")).toEqual({ path: "/v1/messages", query: "" });
    expect(productPlainTarget("anthropic", "/v1/messages", "beta=true")).toEqual({ path: "/v1/messages", query: "beta=true" });
  });
  it("refuses everything near them: another operation, a dot segment, an encoded slash, a trailing slash, a prefix, an extra query, another row's path", () => {
    const paths = ["/v1/embeddings", "/v1/models", "/v1/chat/completions/", "/v1/../v1/chat/completions", "/v1/chat%2Fcompletions", "//v1/chat/completions", "/x/v1/chat/completions", "/v1/chat/completions?a=1", "v1/chat/completions", "/v1/messages/count_tokens", "/v1/batches", "/v1/files", "/v1/assistants", "/api/v1/chat/completions"];
    for (const row of PRODUCT_PLAIN_ROWS) for (const path of paths) expect(productPlainTarget(row, path, ""), `${row} ${path}`).toBeUndefined();
    for (const row of PRODUCT_PLAIN_ROWS) for (const query of ["a=1", "beta=true&a=1", "beta=false", "key=abc", "beta", "?beta=true", "BETA=true"]) expect(productPlainTarget(row, row === "anthropic" ? "/v1/messages" : "/v1/chat/completions", query), `${row} ?${query}`).toBeUndefined();
    expect(productPlainTarget("openai", "/v1/messages", "")).toBeUndefined(); expect(productPlainTarget("anthropic", "/v1/chat/completions", "")).toBeUndefined();
    expect(productPlainTarget("openai", "/v1/chat/completions", "beta=true")).toBeUndefined();
  });
});

describe("the eval rows come from the table", () => {
  it("every product row is an eval row with its vendor family, a label for a person and a draft provider", () => {
    expect(EVAL_PRODUCT_ROWS).toEqual({ gemini: "google", vertex: "google", bedrock: "bedrock", openai: "openai", openrouter: "openrouter", anthropic: "anthropic" });
    expect([...EVAL_DRAFT_PROVIDERS]).toEqual([...PRODUCT_ROWS]);
    expect(evalProductRowLabel("openai")).toBe("OpenAI"); expect(evalProductRowLabel("openrouter")).toBe("OpenRouter"); expect(evalProductRowLabel("anthropic")).toBe("Anthropic");
    expect(evalProductRowLabel("gemini")).toBe("Google Gemini"); expect(evalProductRowLabel("vertex")).toBe("Vertex AI"); expect(evalProductRowLabel("bedrock")).toBe("Amazon Bedrock");
    expect(evalProductRowLabel("cohere")).toBeUndefined(); expect(evalProductRowLabel("__proto__")).toBeUndefined();
  });
  it("a judge pin exists for each row and differs between all six (a rule judge: the row alone changes it)", () => {
    const hash = "a".repeat(64);
    const pins = PRODUCT_ROWS.map((row) => evalJudgePinOf({ catalogRowId: row, judge: { kind: "rule", scoringPath: "evals/scoring.py" }, scoringHash: hash }));
    expect(new Set(pins).size).toBe(6);
    for (const pin of pins) expect(pin).toMatch(/^[a-f0-9]{64}$/u);
    for (const row of ["cohere", "gemini-openai", "mistral", "__proto__", "OpenAI"]) expect(() => evalJudgePinOf({ catalogRowId: row, judge: { kind: "rule", scoringPath: "evals/scoring.py" }, scoringHash: hash }), row).toThrow();
  });
  it("a model judge must belong to the row: OpenAI takes OpenAI models, Anthropic Claude, OpenRouter any vendor's (and nothing no vendor owns), the Google rows Google's", () => {
    const hash = "a".repeat(64);
    const pin = (row: string, model: string) => evalJudgePinOf({ catalogRowId: row, judge: { kind: "model", model, version: "v1", scoringPath: "evals/scoring.py" }, scoringHash: hash });
    for (const [row, model] of [["openai", "gpt-4.1"], ["openai", "o3-mini"], ["anthropic", "claude-sonnet-4-5"], ["openrouter", "anthropic/claude-sonnet-4.5"], ["openrouter", "openai/gpt-4.1"], ["openrouter", "meta-llama/llama-3.3-70b-instruct"], ["openrouter", "google/gemini-2.5-flash"]] as const) {
      expect(() => pin(row, model), `${row} ${model}`).not.toThrow();
    }
    for (const [row, model] of [["openai", "claude-sonnet-4-5"], ["openai", "gemini-2.5-flash"], ["anthropic", "gpt-4.1"], ["anthropic", "gemini-2.5-flash"], ["openrouter", "not-a-known-vendor-model"], ["gemini", "gpt-4.1"], ["vertex", "claude-sonnet-4-5"]] as const) {
      expect(() => pin(row, model), `${row} ${model}`).toThrow();
    }
    // The same judge on two rows is two pins: an approval for one row never covers the other.
    expect(pin("openai", "gpt-4.1")).not.toBe(pin("openrouter", "openai/gpt-4.1"));
  });
  it("a suite may name each new row with a model of its family, and refuses a model of another", () => {
    const command = { executable: "node", args: ["evals/run.js"], cwd: "." };
    const report = { cwd: ".", argument: "rovara-measures.json" };
    const judge = { kind: "rule" as const, scoringPath: "evals/scoring.py" };
    const suite = (row: string, model: string) => ({
      selection: "evals/demo", questions: [{ id: "q1", category: "ordinary", path: "evals/demo/q1.txt" }], command, report, commandFingerprint: evalCommandFingerprintOf(command, report), judge,
      subsetSupported: true, catalogRowId: row, model, modelVersion: "v1", image: `registry.example/worker@sha256:${"e".repeat(64)}`, route: "gateway", maxCallsPerQuestion: 2, maxCostMicrosPerQuestion: 10,
    });
    for (const [row, model] of [["openai", "gpt-4.1"], ["anthropic", "claude-sonnet-4-5"], ["openrouter", "anthropic/claude-sonnet-4.5"]] as const) expect(EvalDiscoverySuiteSchema.safeParse(suite(row, model)).success, `${row} ${model}`).toBe(true);
    for (const [row, model] of [["openai", "claude-sonnet-4-5"], ["anthropic", "gpt-4.1"], ["openrouter", "nonsense"], ["cohere", "command-r"]] as const) expect(EvalDiscoverySuiteSchema.safeParse(suite(row, model)).success, `${row} ${model}`).toBe(false);
  });
});

describe("the approval sentence says whose key pays", () => {
  const dollars = { perCheckLowMicros: 1_000_000, perCheckHighMicros: 2_000_000, monthlyCapMicros: 50_000_000 };
  it("OpenAI, OpenRouter and Anthropic name the project's own key and the app-test AI limit; Bedrock keeps its words; Google rows and unknown rows say nothing more", () => {
    const base = evalApprovalSentence(dollars);
    expect(evalApprovalSentence(dollars, "gemini")).toBe(base); expect(evalApprovalSentence(dollars, "vertex")).toBe(base); expect(evalApprovalSentence(dollars, "nope")).toBe(base);
    expect(evalApprovalSentence(dollars, "bedrock")).toContain(EVAL_BEDROCK_COST_WORDS);
    for (const [row, label] of [["openai", "OpenAI"], ["openrouter", "OpenRouter"], ["anthropic", "Anthropic"]] as const) {
      const sentence = evalApprovalSentence(dollars, row);
      expect(sentence, row).toContain(`${label} calls are billed to this project's own ${label} key and counted by the app-test AI limit.`);
      expect(sentence.endsWith(" Approve?")).toBe(true);
      expect(evalOwnKeyCostWords(row)).toBe(`${label} calls are billed to this project's own ${label} key and counted by the app-test AI limit.`);
    }
    expect(evalOwnKeyCostWords("gemini")).toBeUndefined(); expect(evalOwnKeyCostWords("__proto__")).toBeUndefined();
  });
});

describe("the sandbox's variables per row (freshEvalEnvironment)", () => {
  const lines = (text: string) => Object.fromEntries(text.trim().split("\n").map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
  const input = (rowId: string) => ({ rowId, token: TOKEN, side: "new" as const, runs: 1 as const, ids: ["q"], helperIp: "172.30.7.9" });
  const COMMON = ["HOME", "ROVARA_EVAL_SIDE", "ROVARA_EVAL_RUNS", "ROVARA_EVAL_IDS"];
  it("OpenAI and OpenRouter set the OpenAI SDK's base URL (with /v1, the row and the exec's token) and a dummy key; Anthropic its own pair with no /v1", () => {
    const base = `http://rovara-models:8080/p`;
    expect(lines(freshEvalEnvironment(input("openai")))).toMatchObject({ OPENAI_BASE_URL: `${base}/openai/x/${TOKEN}/v1`, OPENAI_API_KEY: MODEL_DUMMY_KEY });
    expect(lines(freshEvalEnvironment(input("openrouter")))).toMatchObject({ OPENAI_BASE_URL: `${base}/openrouter/x/${TOKEN}/v1`, OPENAI_API_KEY: MODEL_DUMMY_KEY });
    expect(lines(freshEvalEnvironment(input("anthropic")))).toMatchObject({ ANTHROPIC_BASE_URL: `${base}/anthropic/x/${TOKEN}`, ANTHROPIC_API_KEY: MODEL_DUMMY_KEY });
  });
  it("each row sets exactly the table's variables plus the box's common ones: nothing of another row, no real key, no Google or AWS name on a plain row", () => {
    for (const row of PRODUCT_ROWS) {
      const names = Object.keys(lines(freshEvalEnvironment(input(row)))).sort();
      expect(names, row).toEqual([...PRODUCT_FAMILIES[row].boxVariables, ...COMMON].sort());
    }
  });
  it("the real gateway token is never in the file (only the exec's own bridge token and the dummy key)", () => {
    for (const row of PRODUCT_PLAIN_ROWS) expect(freshEvalEnvironment({ ...input(row), token: MODEL_DUMMY_KEY })).not.toContain("task-token");
  });
  it("refuses a token or a row that is not plain, and a row that is not a plain-token row for the builder", () => {
    for (const token of ["", "a/b", "../x", "a b", "a\nb=1"]) expect(() => plainProductVariables("openai", token), JSON.stringify(token)).toThrow();
    for (const row of ["gemini", "bedrock", "cohere", "OPENAI", "a b", "__proto__"]) expect(() => plainProductVariables(row, TOKEN), row).toThrow();
  });
});

describe("the dry run: variables the box sets are never reported missing", () => {
  it("an app reading OPENAI_* or ANTHROPIC_* (or any row's variable) is not told they are missing, and a variable the box does not set still is", () => {
    const said = (name: string) => `Error: ${name} is not set`;
    for (const name of PRODUCT_BOX_VARIABLES) expect(findMissingEnvVars(said(name)), name).toEqual([]);
    for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "GEMINI_API_KEY", "GOOGLE_VERTEX_BASE_URL", "AWS_REGION"]) expect(PRODUCT_BOX_VARIABLES).toContain(name);
    expect(findMissingEnvVars("Error: Missing required environment variable: OPENROUTER_API_KEY")).toEqual(["OPENROUTER_API_KEY"]);
    expect(findMissingEnvVars("Error: DATABASE_URL is not set")).toEqual(["DATABASE_URL"]);
  });
  it("the box variables are exactly the union of the rows' own (a variable added to a row in one place is in the other)", () => {
    expect([...PRODUCT_BOX_VARIABLES].sort()).toEqual([...new Set(PRODUCT_ROWS.flatMap((row) => PRODUCT_FAMILIES[row].boxVariables))].sort());
  });
});

describe("the helper's row line", () => {
  it("is the table's: family, the row's API prefix, the local AWS front for Bedrock; an unknown row reads as Gemini (the parser refused it already)", () => {
    expect(evalHelperRow("gemini")).toEqual({ id: "gemini", family: "gemini" });
    expect(evalHelperRow("vertex")).toEqual({ id: "vertex", family: "vertex" });
    expect(evalHelperRow("bedrock")).toEqual({ id: "bedrock", family: "bedrock", routesTo: "local_aws_front" });
    expect(evalHelperRow("openai")).toEqual({ id: "openai", family: "openai_compatible", pathPrefix: "/v1" });
    expect(evalHelperRow("openrouter")).toEqual({ id: "openrouter", family: "openai_compatible", pathPrefix: "/v1" });
    expect(evalHelperRow("anthropic")).toEqual({ id: "anthropic", family: "anthropic_messages", pathPrefix: "/v1" });
    expect(evalHelperRow("nope")).toEqual({ id: "nope", family: "gemini" });
  });
});

describe("the worker's model pin for a row that names its model in the body", () => {
  const CHAT = "/v1/chat/completions";
  it("takes only the row's paths for the plan's model, and the body must name exactly that model", () => {
    for (const [row, path] of [["openai", CHAT], ["openai", "/v1/responses"], ["openrouter", CHAT], ["anthropic", "/v1/messages"]] as const) {
      const pin = evalFramePin(row, "the-model");
      expect(pin(frame(row, path, { model: "the-model", messages: [] })), `${row} ${path}`).toBe(true);
      for (const body of [{ model: "dearer-model" }, { model: "the-model2" }, { model: ["the-model"] }, { model: 7 }, {}, [], "not json", "", "null", `{"model":"the-model"`, { messages: [{ model: "the-model" }] }]) {
        expect(pin(frame(row, path, body)), `${row} ${JSON.stringify(body)}`).toBe(false);
      }
      expect(pin(frame(row, path, { model: "the-model" }, { row: "gemini" }))).toBe(false);
      expect(pin(frame(row, `${path}/`, { model: "the-model" }))).toBe(false);
      expect(pin(frame(row, "/v1/embeddings", { model: "the-model" }))).toBe(false);
    }
    expect(evalFramePin("openrouter", "m")(frame("openrouter", "/v1/responses", { model: "m" }))).toBe(false);
    expect(evalFramePin("anthropic", "m")(frame("anthropic", CHAT, { model: "m" }))).toBe(false);
    expect(evalFramePin("openai", "m")(frame("anthropic", "/v1/messages", { model: "m" }))).toBe(false);
  });
  it("a body that is not UTF-8 is refused; a body with a duplicate model key reads as the last (what the gateway reads too)", () => {
    const pin = evalModelBodyPin("openai", "m")!;
    expect(pin(new Uint8Array([0x7b, 0xff, 0x7d]))).toBe(false);
    expect(pin(enc.encode("{\"model\":\"other\",\"model\":\"m\"}"))).toBe(true);
    expect(pin(enc.encode("{\"model\":\"m\",\"model\":\"other\"}"))).toBe(false);
  });
  it("a row that names the model in its path has no body pin, and its path pattern is unchanged", () => {
    for (const row of ["gemini", "vertex", "bedrock", "nope"]) expect(evalModelBodyPin(row, "m"), row).toBeUndefined();
    expect(evalModelPathPattern("gemini", "gemini-2.5-flash").source).toBe("^\\/v1(?:beta)?\\/models\\/gemini-2\\.5-flash:(?:generateContent|streamGenerateContent)$");
    expect(evalFramePin("gemini", "gemini-2.5-flash")(frame("gemini", "/v1beta/models/gemini-2.5-flash:generateContent", "{}"))).toBe(true);
  });
});
