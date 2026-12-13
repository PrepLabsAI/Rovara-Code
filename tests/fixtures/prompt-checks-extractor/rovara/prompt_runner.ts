// The AI behaviour checks runner (Rovara): reads the frozen inputs, makes the extractor answer each one, writes what it printed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
// @ts-ignore Node runs this file as it is (--experimental-strip-types), which needs the extension; the repository compiles neither.
import { extract } from "../src/extract.ts";

const cases = new Map<string, string>((JSON.parse(readFileSync(".rovara/prompt-cases.json", "utf8")) as { cases: Array<{ id: string; input: string }> }).cases.map((entry) => [entry.id, entry.input]));
const ids = (process.env.ROVARA_EVAL_IDS ?? "").split(",").filter(Boolean);
const runs = Number(process.env.ROVARA_EVAL_RUNS ?? "1");
const baseUrl = process.env.OPENAI_BASE_URL ?? "";
const apiKey = process.env.OPENAI_API_KEY ?? "";
if (baseUrl === "") throw new Error("no model address: Rovara's check round sets OPENAI_BASE_URL");

const out: Record<string, { runs: Array<{ printed: string; calls: number }> }> = {};
for (const id of ids) {
  const rows: Array<{ printed: string; calls: number }> = [];
  for (let run = 0; run < runs; run += 1) rows.push({ printed: await extract(cases.get(id) ?? "", baseUrl, apiKey), calls: 1 });
  out[id] = { runs: rows };
}
mkdirSync(".rovara", { recursive: true });
writeFileSync(".rovara/prompt-answers.json", JSON.stringify(out));
