// What ties a kept test to the changed code, read for the order the kept tests are written in (contracts `kept-test-order.ts`): the change's own patch, and the text of the test files at head. Best effort and never a gate: a file
// or a patch that cannot be read is left out, and with nothing read the tests are spread across their files.
import { posix } from "node:path";
import { changedCodeOf, orderKeptTests, placeInId, TEST_PROOF_CONTROL_IDS_MAX, type ChangedCode, type KeptTestPlace } from "@agentx/contracts";
import { runIsolatedGit } from "../isolated-repository.js";
import { git } from "./original-code.js";

/** The most test files read, and how many at a time. */
const TEST_FILES_READ_MAX = 400;
const READS_AT_ONCE = 8;
/** The largest test file read (a fixture or a snapshot can be hundreds of megabytes, and every text is held at once): a larger one is left out. */
const TEST_FILE_MAX_BYTES = 1_000_000;
const READ_TIMEOUT_MS = 60_000;
/** The most changed files whose patch is read. */
const PATCHES_MAX = 200;

/** A repository of the change: its changed files that are not tests, and its test files at head, each with the path the test reports use (relative to the workspace). */
export interface KeptTestRepository { directory: string; startCommit: string; candidateTreeSha: string; sources: readonly string[]; testFiles: ReadonlyArray<{ path: string; shown: string }> }

/** What was read: the changed code and the text of each test file, by the path the reports use. */
export interface KeptTestFacts { changed: ChangedCode; texts: ReadonlyMap<string, string> }

async function patchOf(repository: KeptTestRepository): Promise<string | undefined> {
  if (repository.sources.length === 0) return undefined;
  return await git(repository.directory, ["diff-tree", "-r", "-p", "--no-renames", "--no-color", "--no-ext-diff", `${repository.startCommit}^{tree}`, repository.candidateTreeSha, "--", ...repository.sources.slice(0, PATCHES_MAX).map((path) => `:(literal)${path}`)], {}, false).catch(() => undefined);
}

/** The text of the test files at head: those whose path says a changed name first, when there are more than are read. */
async function textsOf(repositories: readonly KeptTestRepository[], changed: ChangedCode): Promise<Map<string, string>> {
  const names = [...changed.names.keys()].map((name) => name.toLowerCase());
  const all = repositories.flatMap((repository) => repository.testFiles.map((file) => ({ ...file, repository })));
  const says = (path: string): boolean => { const plain = path.toLowerCase().replace(/[^a-z0-9/]/gu, ""); return names.some((name) => name.length > 3 && plain.includes(name.replace(/[^a-z0-9]/gu, ""))); };
  const wanted = all.length <= TEST_FILES_READ_MAX ? all : [...all.filter((file) => says(file.path)), ...all.filter((file) => !says(file.path))].slice(0, TEST_FILES_READ_MAX);
  const texts = new Map<string, string>();
  for (let from = 0; from < wanted.length; from += READS_AT_ONCE) {
    const batch = wanted.slice(from, from + READS_AT_ONCE);
    const read = await Promise.all(batch.map(async (file) => await runIsolatedGit(file.repository.directory, ["show", `${file.repository.candidateTreeSha}:${file.path}`], { timeout: READ_TIMEOUT_MS, maxBuffer: TEST_FILE_MAX_BYTES, cwd: "worktree" }).catch(() => undefined)));
    batch.forEach((file, index) => { const text = read[index]; if (text !== undefined && !text.includes("\0")) texts.set(file.shown, text); });
  }
  return texts;
}

/** Reads what the order needs. Never throws. */
export async function keptTestFactsOf(repositories: readonly KeptTestRepository[]): Promise<KeptTestFacts> {
  const patches = await Promise.all(repositories.map(patchOf));
  // The patch of a repository holds all its files, one after the other: read once, with every changed path beside it.
  const changed = changedCodeOf(repositories.flatMap((repository, at) => repository.sources.map((path, index) => ({ path, ...(index === 0 && patches[at] !== undefined ? { patch: patches[at] } : {}) }))));
  return { changed, texts: await textsOf(repositories, changed) };
}

const withoutExtension = (path: string): string => path.replace(/\.[^./]+$/u, "");
const endsWithPath = (path: string, tail: string): boolean => path === tail || path.endsWith(`/${tail}`);

/** The test files the first part of an id can mean: a file, a class or dotted module by its path, or a package by its folder (Go). */
function filesNamed(part: string, paths: readonly string[]): string[] {
  const file = posix.normalize(part.replaceAll("\\", "/"));
  const same = paths.filter((path) => endsWithPath(path, file) || endsWithPath(file, path));
  if (same.length > 0) return same;
  const type = file.replace(/\$.*$/u, "").replaceAll(".", "/");
  const typed = paths.filter((path) => endsWithPath(withoutExtension(path), type));
  return typed.length > 0 ? typed : paths.filter((path) => { const folder = posix.dirname(path); return folder !== "." && endsWithPath(file, folder); });
}

/** Where each test is. An id that names no single file (a Go package, `node:test`) is placed by the one file whose text holds the test's own name; more than one, or none: by what the id says. */
export function keptTestPlaces(texts: ReadonlyMap<string, string>): (test: string) => KeptTestPlace {
  const paths = [...texts.keys()];
  const named = new Map<string, string[]>();
  return (test) => {
    const place = placeInId(test);
    const files = named.get(place.file) ?? (place.file === "" ? [] : filesNamed(place.file, paths));
    named.set(place.file, files);
    const own = (test.split("::").at(-1) ?? "").split("/")[0]!.replace(/\(\)$/u, "").trim();
    const holding = files.length === 1 || own === "" ? files : (files.length === 0 ? paths : files).filter((path) => texts.get(path)!.includes(own));
    return holding.length === 1 ? { file: holding[0]!, path: holding[0]!, text: texts.get(holding[0]!) } : place;
  };
}

/** The order the kept tests of a check are written in: `links` (the plan's, when the run was given them), then related, then spread. */
export const keptTestOrder = (facts: KeptTestFacts, links: readonly string[] | undefined): ((tests: readonly string[]) => string[]) => {
  const placeOf = keptTestPlaces(facts.texts);
  return (tests) => orderKeptTests({ tests, links, changed: facts.changed, placeOf, limit: TEST_PROOF_CONTROL_IDS_MAX });
};
