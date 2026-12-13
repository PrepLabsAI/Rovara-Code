// Re-records the Foundation template pins that move with an engine release, and nothing else.
//
//   node scripts/aws-emulator/repin-foundation.ts <old release> <new release>      (e.g. 1.0.1217 1.0.1222)
//
// The emulator's private repository carries one tag, `Starter = rovara-local-aws-<release>` (testServiceMirrorRepositoryNames), so every engine release moves the Foundation stack's template by exactly that one
// tag value, and with it the sha256 pins in tests/contract/legacy-templates.test.ts and the two stored snapshots. This script makes that move and refuses anything wider:
//
//   1. each stored snapshot (legacy-templates, named-templates) must hold the old Starter value exactly once and nothing is changed but that value;
//   2. it then runs the legacy-templates test and, for each failing hash assertion, replaces the old pin with the new one ONLY when the assertion is about the Foundation stack (its label says so) and the old
//      pin appears exactly once in the test file. Any other failure, an unknown label, a hash that is not a pin, or a pin that does not settle after six rounds stops it with exit 1 and a message.
//
// It never runs `vitest -u` and never edits an assertion other than a Foundation pin. The test run afterwards (CI) is the proof that the new values are right.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;
const LEGACY = join(ROOT, "tests/contract/legacy-templates.test.ts");
const SNAPSHOTS = ["tests/contract/__snapshots__/legacy-templates.test.ts.snap", "tests/contract/__snapshots__/named-templates.test.ts.snap"].map((path) => join(ROOT, path));
const RELEASE = /^1\.0\.[0-9]{1,5}$/u;

const fail = (message: string): never => {
  process.stderr.write(`repin-foundation: ${message}\n`);
  process.exit(1);
};

const [oldRelease, newRelease] = process.argv.slice(2);
if (oldRelease === undefined || newRelease === undefined || !RELEASE.test(oldRelease) || !RELEASE.test(newRelease) || oldRelease === newRelease) {
  fail("usage: node scripts/aws-emulator/repin-foundation.ts <old release> <new release>   (two different releases such as 1.0.1217 1.0.1222)");
}

// 1. the stored snapshots: exactly one Starter value each, moved as text (never -u).
function moveSnapshots(from: string, to: string): void {
  const oldValue = `"Value": "rovara-local-aws-${from}"`;
  const newValue = `"Value": "rovara-local-aws-${to}"`;
  for (const path of SNAPSHOTS) {
    const text = readFileSync(path, "utf8");
    const count = text.split(oldValue).length - 1;
    const already = text.split(newValue).length - 1;
    if (count === 0 && already === 1) continue; // moved by an earlier run of this script
    if (count !== 1) fail(`${path} holds the old Starter value ${String(count)} times, expected exactly once`);
    writeFileSync(path, text.replace(oldValue, newValue));
  }
}

// 2. the Foundation hash pins, one failing assertion per round (an assertion throws at its first mismatch). The default reporter prints the full Expected and Received values (the JSON reporter cuts them short).
const run = (): { failures: string[] } => {
  const result = spawnSync("npx", ["vitest", "run", "--maxWorkers=1", "--reporter=default", "tests/contract/legacy-templates.test.ts"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0) return { failures: [] };
  const blocks = text.split(/^ FAIL /mu).slice(1);
  if (blocks.length === 0) return fail(`the legacy-templates run failed without a failing test (exit ${String(result.status)}): ${text.slice(-600)}`);
  return { failures: blocks };
};

/** Moves the one failing Foundation pin named by a failure message to the value the test received. */
function repinOne(failures: readonly string[]): void {
  if (failures.length !== 1) fail(`${String(failures.length)} assertions fail, expected one Foundation pin at a time:\n${failures.map((message) => message.slice(0, 300)).join("\n---\n")}`);
  const message = failures[0]!;
  const label = /AssertionError: (.*?): expected '/u.exec(message)?.[1];
  const expected = /Expected: "([0-9a-f]{64})"/u.exec(message)?.[1];
  const received = /Received: "([0-9a-f]{64})"/u.exec(message)?.[1];
  if (label === undefined || expected === undefined || received === undefined) return fail(`a failure that is not a hash pin:\n${message.slice(0, 600)}`);
  if (!/Foundation/u.test(label)) return fail(`a failing pin that is not the Foundation's (${label}): this is not only the engine's tag value`);
  const text = readFileSync(LEGACY, "utf8");
  const count = text.split(`"${expected}"`).length - 1;
  if (count !== 1) fail(`the old pin ${expected} appears ${String(count)} times in the test file, expected exactly once`);
  writeFileSync(LEGACY, text.replace(`"${expected}"`, `"${received}"`));
  process.stdout.write(`repin-foundation: ${label}: ${expected.slice(0, 8)}... -> ${received.slice(0, 8)}...\n`);
}

moveSnapshots(oldRelease!, newRelease!);
for (let round = 1; round <= 6; round += 1) {
  const { failures } = run();
  if (failures.length === 0) {
    process.stdout.write(`repin-foundation: ${oldRelease!} -> ${newRelease!}: pins settled after ${String(round - 1)} hash change(s)\n`);
    process.exit(0);
  }
  repinOne(failures);
}
fail("the pins did not settle after six rounds");
