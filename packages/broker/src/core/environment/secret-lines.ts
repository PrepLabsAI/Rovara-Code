// Who may be given a project secret (SECRETS round 2, M3). The rule is the owner's: a secret goes only to a line a PERSON wrote, never to a script an AI wrote. `save.ts` marks any text it has not seen before as the
// person's (it cannot tell a line a person typed from one the web copied out of a Get ready draft into the PUT), so the source alone is not enough: this check is made in `writeRevision`, the one writer, and so covers
// every door (a person's Save, a Save of a draft, Rovara's own auto-save, a restore).
//   1. `auto_save` never writes a secret: Rovara's own save carries no person's decision.
//   2. a line whose source is not `person` (scan, CI, an AI line, learned, unknown) cannot name one.
//   3. a line whose text equals (whitespace and comments aside) a line any earlier Get ready run of this repository proposed that is not the person's, or a line the saved revision holds from such a source, cannot
//      name one: an AI-proposed line that reaches the PUT as a "new" line is still the AI's. Editing the text (more than whitespace or a comment) makes it the person's.
// Fixed words; the line's text is never repeated.
import { queryAll, type DocumentStore } from "@agentx/contracts";
import { PROJECT_SECRET_WORDS, type EnvironmentLine } from "@preplabsai/rovara-code-api";
import type { EnvironmentRevision } from "@preplabsai/rovara-code-api";
import { setupPartition } from "../environment/keys.js";
import { copySource } from "./session-lines.js";
import { invalid, type EnvironmentWrite } from "./save.js";

/** A line's text with comments and runs of whitespace taken out: two spellings of one command compare equal. */
export function normalizedLine(text: string): string {
  return text.split(/\r?\n/u).map((part) => part.replace(/(^|\s)#.*$/u, "$1").trim()).filter((part) => part !== "").join(" ").replace(/\s+/gu, " ").trim();
}

type Sourced = { text?: unknown; source?: unknown };
const notPerson = (line: Sourced): boolean => typeof line.text === "string" && (copySource(line.source)?.kind ?? "unknown") !== "person";

/** The normalized texts of every line of this repository that something other than a person proposed: the saved revision's, and every Get ready row's (kept 31 days). A row that does not read adds nothing. */
async function borrowedTexts(store: Pick<DocumentStore, "query">, input: EnvironmentWrite, parent: EnvironmentRevision | undefined): Promise<Set<string>> {
  const texts = new Set<string>();
  const add = (lines: unknown): void => { if (Array.isArray(lines)) for (const line of lines as Sourced[]) if (typeof line === "object" && line !== null && notPerson(line)) texts.add(normalizedLine(line.text as string)); };
  add(parent?.install); add(parent?.checks);
  const rows = await queryAll(store, { pk: setupPartition(input.orgId, input.project), sk: { op: "beginsWith", prefix: "REPO#" } });
  for (const item of rows) {
    const row = item["row"] as { repo?: unknown; install?: unknown; checks?: unknown } | undefined;
    if (item["entityType"] !== "ENV_SESSION_REPO" || item["orgId"] !== input.orgId || item["project"] !== input.project || row?.repo !== input.repository.name) continue;
    add(row.install); add(row.checks);
  }
  return texts;
}

/** Refuses a revision in which a line that names a secret is not a person's own (see the rules above). Reads nothing when no line names a secret. */
export async function refuseSecretsOnBorrowedLines(store: Pick<DocumentStore, "query">, input: EnvironmentWrite, via: "person" | "session" | "auto_save", install: readonly EnvironmentLine[], parent: EnvironmentRevision | undefined): Promise<void> {
  const naming = install.flatMap((line, index) => (line.secrets === undefined || line.secrets.length === 0 ? [] : [{ line, index }]));
  if (naming.length === 0) return;
  const words = PROJECT_SECRET_WORDS.lineNotYours;
  for (const { line, index } of naming) if (via === "auto_save" || line.source.kind !== "person") throw invalid(`install.${index}.secrets: ${words}`);
  const borrowed = await borrowedTexts(store, input, parent);
  for (const { line, index } of naming) if (borrowed.has(normalizedLine(line.text))) throw invalid(`install.${index}.secrets: ${words}`);
}
