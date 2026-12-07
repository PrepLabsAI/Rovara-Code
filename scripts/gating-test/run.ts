// The gating test runner (MODEL-SYSTEM-FINAL-DESIGN 5 and slice 2). An operator, or the weekly job, measures each model offline on Rovara's own Bedrock account:
//
//   npx tsx scripts/gating-test/run.ts --cases <cases.json> --models <models.json> (--ratings <ratings.json> | --ratings-table <prices table>) --audit <audit.jsonl> [--trigger weekly|new-model|manual] [--only-unmeasured] [--live]
//
// Ratings go to the gateway's ratings store (the prices table, `CATALOG#RATING#` items, source "gating-test") when --ratings-table (or GATING_TEST_RATINGS_TABLE) names it, with the AWS credentials of the environment (AWS_REGION and the usual key variables);
// otherwise to the JSON file, as before.
//
// Without --live it only prints the plan (which models would run or be skipped, the calls and the caps) and calls nothing. With --live it needs GATING_TEST_GATEWAY_URL (the gateway's https address) and
// GATING_TEST_TOKEN_FILE (a file holding a task token for Rovara's own payer) and GATING_TEST_ROVARA_COMPANIES (Rovara's own company ids, the gateway's GATEWAY_ROVARA_AI_EXEMPT value): a token whose company is not
// one of them is refused before any call. The four file options may instead come from GATING_TEST_CASES, _MODELS, _RATINGS and _AUDIT (the scheduled task's way). The first live run spends about 25 dollars across Rovara's models and needs the owner's go.
//
// The cases file is private (the website repository holds the real 30); scripts/gating-test/fixtures/sample-cases.json holds three made-up ones that show the shape. Customer keys are never used:
// a model is reached through Rovara's own account (GPT-6 through Bedrock), so no provider key exists here. Nothing the run logs holds a case's text.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  GATING_CAPS_DEFAULT, JsonFileRatingsWriter, JsonLinesAuditWriter, casesDigest, fingerprintOf, parseCasesFile, requestDigest, runGatingTest,
  type GatingCaps, type GatingEvent, type GatingTrigger, type ModelUnderTest, type RatingsWriter,
} from "../../packages/worker/src/verification/gating-test/index.js";
import { credentialsFromEnvironment } from "../../packages/model-gateway/src/aws.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { RatingRaiser } from "../../packages/model-gateway/src/model-rating-store.js";
import { gatewayCaller, parseRovaraCompanies, rovaraTokenFromFile } from "./gateway-caller.js";
import { StoreRatingsWriter } from "./store-writer.js";

const USAGE = "usage: run.ts --cases <file> --models <file> (--ratings <file> | --ratings-table <table>) --audit <file> [--trigger weekly|new-model|manual] [--only-unmeasured] [--cap-model-usd n] [--cap-run-usd n] [--cap-day-usd n] [--live]";
const TRIGGERS: readonly GatingTrigger[] = ["weekly", "new-model", "manual"];

interface Options { cases: string; models: string; ratings: string | undefined; ratingsTable: string | undefined; audit: string; trigger: GatingTrigger; onlyUnmeasured: boolean; live: boolean; caps: GatingCaps }

function valueOf(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

/** A cap given on the command line may only LOWER the default (the 4.2 caps are ceilings; raising one is a code change). */
function capOf(args: readonly string[], name: string, fallback: number): number {
  const raw = valueOf(args, name);
  if (raw === undefined) return fallback;
  const micros = Math.round(Number(raw) * 1_000_000);
  if (!Number.isFinite(micros) || micros < 1 || micros > fallback) throw new Error(`${name} must be a dollar amount above 0 and no more than the default cap\n${USAGE}`);
  return micros;
}

export function readOptions(args: readonly string[]): Options {
  // The scheduled task gives the four file paths through its environment (infra/lib/gating-test-schedule.ts); an operator gives them as arguments.
  const need = (name: string): string => { const value = valueOf(args, name) ?? process.env[`GATING_TEST_${name.slice(2).toUpperCase()}`]; if (value === undefined) throw new Error(`${name} is required\n${USAGE}`); return value; };
  const trigger = (valueOf(args, "--trigger") ?? "manual") as GatingTrigger;
  if (!TRIGGERS.includes(trigger)) throw new Error(`--trigger must be one of ${TRIGGERS.join(", ")}\n${USAGE}`);
  const [cases, models] = [need("--cases"), need("--models")];
  const ratingsTable = valueOf(args, "--ratings-table") ?? process.env["GATING_TEST_RATINGS_TABLE"];
  const ratings = valueOf(args, "--ratings") ?? process.env["GATING_TEST_RATINGS"];
  if (ratings === undefined && ratingsTable === undefined) throw new Error(`--ratings or --ratings-table is required\n${USAGE}`);
  if (ratings !== undefined && ratingsTable !== undefined) throw new Error(`give --ratings or --ratings-table, not both\n${USAGE}`);
  return {
    cases, models, ratings, ratingsTable, audit: need("--audit"), trigger,
    onlyUnmeasured: args.includes("--only-unmeasured") || trigger === "new-model", live: args.includes("--live"),
    caps: { perModelMicros: capOf(args, "--cap-model-usd", GATING_CAPS_DEFAULT.perModelMicros), perRunMicros: capOf(args, "--cap-run-usd", GATING_CAPS_DEFAULT.perRunMicros), perDayMicros: capOf(args, "--cap-day-usd", GATING_CAPS_DEFAULT.perDayMicros) },
  };
}

/** The models file: a JSON list of { name, provider, modelId, version, inputUsdPerMillion, outputUsdPerMillion }. */
export function parseModelsFile(text: string): ModelUnderTest[] {
  const value = JSON.parse(text) as unknown;
  if (!Array.isArray(value) || value.length === 0) throw new Error("the models file must be a non-empty list");
  return value.map((entry: Record<string, unknown>, index) => {
    const ok = typeof entry.name === "string" && typeof entry.provider === "string" && typeof entry.modelId === "string" && typeof entry.version === "string"
      && typeof entry.inputUsdPerMillion === "number" && entry.inputUsdPerMillion > 0 && typeof entry.outputUsdPerMillion === "number" && entry.outputUsdPerMillion > 0;
    if (!ok) throw new Error(`the models file's entry ${String(index)} is not { name, provider, modelId, version, inputUsdPerMillion, outputUsdPerMillion }`);
    return entry as unknown as ModelUnderTest;
  });
}

/** The ratings writer: the gateway's ratings store (through the one writer that may raise a rating) or the JSON file. */
export function ratingsWriterOf(options: Pick<Options, "ratings" | "ratingsTable">, env: NodeJS.ProcessEnv = process.env): RatingsWriter {
  if (options.ratingsTable !== undefined) {
    const region = env["AWS_REGION"] ?? env["AWS_DEFAULT_REGION"];
    if (region === undefined) throw new Error("--ratings-table needs AWS_REGION and the AWS credentials of the environment");
    return new StoreRatingsWriter(new RatingRaiser(new Dynamo({ region, credentials: credentialsFromEnvironment(env) }), options.ratingsTable));
  }
  return new JsonFileRatingsWriter(options.ratings!);
}

const logLine = (event: GatingEvent): void => { process.stdout.write(`${JSON.stringify(event)}\n`); };

export async function main(args: readonly string[]): Promise<void> {
  const options = readOptions(args);
  const cases = parseCasesFile(await readFile(options.cases, "utf8"));
  const models = parseModelsFile(await readFile(options.models, "utf8"));
  const ratings = ratingsWriterOf(options);
  const [caseDigest, requestDigestNow] = [casesDigest(cases), requestDigest()];
  if (!options.live) {
    for (const model of models) {
      const last = await ratings.latest(model.name);
      const unchanged = ["security_review", "code_review"].every((job) => last.some((rating) => rating.job === job && rating.fingerprint === fingerprintOf(model, requestDigestNow, caseDigest)));
      process.stdout.write(`${model.name}: ${unchanged ? "unchanged, would be skipped" : "would run (up to 80 calls with a second run)"}\n`);
    }
    process.stdout.write(`caps: model ${String(options.caps.perModelMicros / 1e6)} dollars, run ${String(options.caps.perRunMicros / 1e6)}, day ${String(options.caps.perDayMicros / 1e6)}. Nothing was called (add --live to run).\n`);
    return;
  }
  const address = process.env["GATING_TEST_GATEWAY_URL"];
  const tokenFile = process.env["GATING_TEST_TOKEN_FILE"];
  if (address === undefined || tokenFile === undefined) throw new Error("--live needs GATING_TEST_GATEWAY_URL and GATING_TEST_TOKEN_FILE");
  // Owner decision: measurement runs only on Rovara's own Bedrock, never on a customer's key. The token's payer is checked before the first call (and on every later read); unverifiable is refused.
  const readToken = rovaraTokenFromFile(tokenFile, parseRovaraCompanies(process.env["GATING_TEST_ROVARA_COMPANIES"]));
  await readToken();
  await runGatingTest({
    runId: randomUUID(), trigger: options.trigger, models, cases, casesDigest: caseDigest, requestDigest: requestDigestNow,
    caller: gatewayCaller({ address, readToken }), ratings, audit: new JsonLinesAuditWriter(options.audit),
    caps: options.caps, log: logLine, now: () => new Date(), onlyUnmeasured: options.onlyUnmeasured,
  });
}

if (process.argv[1]?.endsWith("gating-test/run.ts")) {
  main(process.argv.slice(2)).catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : "the gating test failed"}\n`); process.exitCode = 1; });
}
