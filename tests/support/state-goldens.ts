// State goldens shared by Code and Cloud (H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 5). For each state a task can stop in, Code generates the task read (`GET /v1/dev/tasks/{id}`) its own routes
// answer, and commits it as tests/fixtures/state-goldens/<state>.json. Cloud's tests render THOSE files: Cloud may not hand-write a task body for a state Code can generate (the Now bar read "This task
// failed" for a limit stop because Cloud's test body was Cloud's picture of Code's answer, not Code's answer).
//
// A Code test that produces a state's read calls `expectStateGolden(name, body)`: the body must equal the file. A reviewed change that alters what a state says re-writes the files with
// `UPDATE_STATE_GOLDENS=1` on that one test run, and the diff of the JSON is what the reviewer reads (and what Cloud's next vendoring brings in). Never write a golden by hand.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { REPOSITORY_ROOT } from "./captured.js";

export const STATE_GOLDENS_DIRECTORY = join(REPOSITORY_ROOT, "tests", "fixtures", "state-goldens");
const NAME = /^[a-z][a-z0-9-]{2,60}$/u;

export const stateGoldenNames = (): string[] => readdirSync(STATE_GOLDENS_DIRECTORY).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -".json".length)).sort();

export function stateGolden(name: string): unknown {
  return JSON.parse(readFileSync(join(STATE_GOLDENS_DIRECTORY, `${name}.json`), "utf8"));
}

/** The golden's text for a body: two-space JSON with a trailing newline, so a diff shows exactly what changed. */
export const stateGoldenText = (body: unknown): string => `${JSON.stringify(body, null, 2)}\n`;

/** Holds `body` (the whole answer of the task read for this state) to the committed golden; with UPDATE_STATE_GOLDENS=1 it writes the golden instead. */
export function expectStateGolden(name: string, body: unknown): void {
  if (!NAME.test(name)) throw new Error(`a state golden's name is lowercase words joined by hyphens, not "${name}"`);
  const path = join(STATE_GOLDENS_DIRECTORY, `${name}.json`);
  if (process.env["UPDATE_STATE_GOLDENS"] === "1") {
    writeFileSync(path, stateGoldenText(body));
    return;
  }
  if (!existsSync(path)) throw new Error(`no state golden "${name}": generate it from Code's own task read with UPDATE_STATE_GOLDENS=1 (never by hand)`);
  expect(stateGoldenText(JSON.parse(JSON.stringify(body))), `the task read for the state "${name}" changed; if on purpose, re-generate the golden (UPDATE_STATE_GOLDENS=1) and review the diff`).toBe(readFileSync(path, "utf8"));
}
