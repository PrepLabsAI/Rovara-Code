// The operator's CLI for the live model catalog (runbook: packages/model-gateway/src/model-catalog-operator.ts).
//   npx tsx scripts/model-gateway-catalog.ts list
//   npx tsx scripts/model-gateway-catalog.ts hide|unhide <rovara|openai|anthropic|openrouter> <model> --reason "<why>"
//   npx tsx scripts/model-gateway-catalog.ts discover <rovara|openai|anthropic|openrouter> --reason "<why>"
//   npx tsx scripts/model-gateway-catalog.ts probe <rovara|openai|anthropic|openrouter> <model> --reason "<why>"
//   npx tsx scripts/model-gateway-catalog.ts retire <source> <model> --on YYYY-MM-DD [--replacement <model>] --page <https address> --reason "<why>"
//   npx tsx scripts/model-gateway-catalog.ts retire-clear <source> <model> --reason "<why>"
//   npx tsx scripts/model-gateway-catalog.ts rating list
//   npx tsx scripts/model-gateway-catalog.ts rating remove <rating name> <plan_check|code_review|security_review|build|quick> --reason "<why>"   (an operator can only remove a rating)
// Environment: GATEWAY_PRICES_TABLE (the gateway stack's prices table) and the operator's own AWS credentials (AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN).
// It needs a terminal, shows what it will do and asks for the exact phrase before it writes. It never reads a secret and never calls a model provider.
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { credentialsFromEnvironment } from "../packages/model-gateway/src/aws.js";
import { Dynamo } from "../packages/model-gateway/src/dynamo.js";
import { CATALOG_SOURCES, isCatalogSource, isHideSource, type CatalogSnapshot, type CatalogSource } from "../packages/model-gateway/src/gateway-model-catalog.js";
import { describeCatalog, runOperatorHide, runOperatorRatingRemove, runOperatorRequest, runOperatorRetire, type OperatorPorts } from "../packages/model-gateway/src/model-catalog-operator.js";
import { DynamoCatalogOperatorStore, DynamoCatalogStore } from "../packages/model-gateway/src/model-catalog-store.js";
import { OperatorRatingRemover, isRatingJob } from "../packages/model-gateway/src/model-rating-store.js";

const run = promisify(execFile);
const USAGE = "usage: model-gateway-catalog.ts list | rating list | rating remove <rating name> <job> --reason <why> | hide|unhide <source> <model> --reason <why> | discover <source> --reason <why> | probe <source> <model> --reason <why> | retire <source> <model> --on <YYYY-MM-DD> [--replacement <model>] --page <https address> --reason <why> | retire-clear <source> <model> --reason <why>";

function flagOf(args: readonly string[], flag: string): string | undefined { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1]; }

function reasonOf(args: readonly string[]): string {
  const at = args.indexOf("--reason");
  const reason = at < 0 ? undefined : args[at + 1];
  if (reason === undefined) throw new Error(`a reason is required (--reason "<why>")\n${USAGE}`);
  return reason;
}

type Operator = OperatorPorts & { store: DynamoCatalogOperatorStore; ratings: OperatorRatingRemover };

async function listCatalogs(db: Dynamo, table: string, store: DynamoCatalogOperatorStore): Promise<void> {
  const snapshots: CatalogSnapshot[] = [];
  for (const s of CATALOG_SOURCES) { const loaded = await new DynamoCatalogStore(db, table, s).load(); if (loaded !== undefined) snapshots.push(loaded); }
  console.table(describeCatalog(snapshots, await store.overlay(), Date.now()));
}

/** rating remove <rating name> <job> --reason <why>: the only thing an operator can do to a rating. */
async function removeRating(argv: readonly string[], ports: Operator): Promise<void> {
  const [, word, model, job] = argv;
  if (word !== "remove" || model === undefined || !isRatingJob(job)) throw new Error(USAGE);
  console.log(await runOperatorRatingRemove({ model, job, reason: reasonOf(argv) }, ports) ? "done" : "not changed");
}

const flagValues = (argv: readonly string[]) => ({ on: flagOf(argv, "--on"), replacement: flagOf(argv, "--replacement"), page: flagOf(argv, "--page") });
const given = <K extends string>(key: K, value: string | undefined): { [P in K]?: string } => (value === undefined ? {} : { [key]: value } as { [P in K]?: string });

/** retire or retire-clear: one dated retirement from the vendor's page, through the same library the tests exercise. */
async function retireCatalog(argv: readonly string[], source: CatalogSource, model: string, ports: Operator): Promise<void> {
  const { on, replacement, page } = flagValues(argv);
  const applied = await runOperatorRetire({ source, name: model, ...given("on", on), ...given("replacement", replacement), ...given("page", page), ...(argv[0] === "retire-clear" ? { clear: true } : {}), reason: reasonOf(argv) }, ports);
  console.log(applied ? "done" : "not changed");
}

/** hide, unhide, discover, probe, retire, retire-clear or rating remove, through the same library the tests exercise. */
async function changeCatalog(argv: readonly string[], ports: Operator): Promise<void> {
  const [command, source, model] = argv;
  if ((command === "hide" || command === "unhide") && isHideSource(source) && model !== undefined) {
    console.log(await runOperatorHide({ source, name: model, hide: command === "hide", reason: reasonOf(argv) }, ports) ? "done" : "not changed");
    return;
  }
  if ((command === "discover" || command === "probe") && isCatalogSource(source) && (command === "probe") === (model !== undefined)) {
    const id = await runOperatorRequest({ kind: command, source, ...(model === undefined ? {} : { name: model }), reason: reasonOf(argv) }, ports);
    console.log(id === undefined ? "not requested" : `requested (${id}); the next catalog run answers it, or start the price task by hand (the stack's CatalogRunNow outputs)`);
    return;
  }
  if ((command === "retire" || command === "retire-clear") && isCatalogSource(source) && model !== undefined) return retireCatalog(argv, source, model, ports);
  throw new Error(USAGE);
}

async function main(argv: readonly string[]): Promise<void> {
  const table = process.env.GATEWAY_PRICES_TABLE;
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (table === undefined || region === undefined) throw new Error("set GATEWAY_PRICES_TABLE and AWS_REGION");
  const db = new Dynamo({ region, credentials: credentialsFromEnvironment(process.env) });
  const store = new DynamoCatalogOperatorStore(db, table);
  const ratings = new OperatorRatingRemover(db, table);
  if (argv[0] === "list") return listCatalogs(db, table, store);
  if (argv[0] === "rating" && argv[1] === "list") { console.table((await ratings.readAll()).flatMap((item) => Object.entries(item.jobs).map(([job, r]) => ({ model: item.model, job, band: r.band, source: r.source, at: r.at })))); return; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await (argv[0] === "rating" ? removeRating : changeCatalog)(argv, {
      store, ratings, interactive: process.stdin.isTTY === true,
      // The caller's own identity as STS sees it, from the same credentials the table client uses.
      identity: async () => (await run("aws", ["sts", "get-caller-identity", "--query", "Arn", "--output", "text"], { env: process.env })).stdout.trim(),
      preview: (value) => { console.log(JSON.stringify(value, null, 2)); },
      confirm: async (phrase) => (await rl.question(`Type exactly "${phrase}" to continue: `)) === phrase,
    });
  } finally { rl.close(); }
}

main(process.argv.slice(2)).catch((error: unknown) => { console.error(error instanceof Error ? error.message : "failed"); process.exitCode = 1; });
