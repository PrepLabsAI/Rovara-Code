// The weekly AWS Emulator engine updater's logic (the workflow .github/workflows/aws-emulator-update.yml only orders the steps; it holds no secret and no write token, and scripts/aws-emulator/publish-update.sh is
// the controller's local step that re-verifies everything and publishes).
//
//   node scripts/aws-emulator/update-engine.ts resolve --out <new directory> [--only <release>] [--releases-file <file>]
//        Finds AWS's NEWEST SIGNED release that is newer than the pin: lists aws/aws-emulator's releases (newest first), and for each candidate with a scores asset runs
//        scripts/aws-emulator/verify-engine-package.sh (sha256 + gpgv VALIDSIG by the pinned signer). A candidate whose package or signature is not published yet is skipped; a package that is
//        published and does NOT verify stops the run (exit 1): that is never skipped. Writes <out>/resolved.json and prints it. Exit 10 = nothing newer is signed, nothing to do.
//        --only <release> considers that one release (the controller's re-verification of a prepared update; a release that is not published or does not verify fails). --releases-file reads the release list
//        from a file instead of the network (the workflow lists the releases in an earlier step that holds the job token, so this step holds none).
//   node scripts/aws-emulator/update-engine.ts apply --resolved <resolved.json>
//        Moves the pins in gen-service-table.ts (version, commit, scores sha256) and HOSTED_AWS_EMULATOR_BUILD.engineDebSha256 to the resolved release. Nothing else.
//   node scripts/aws-emulator/update-engine.ts set-fork-commit --commit <40 hex>
//        Moves HOSTED_AWS_EMULATOR_BUILD.forkCommit.
//   node scripts/aws-emulator/update-engine.ts fork-pins --fork <fork checkout> --table <aws-emulator-services.json>
//        Moves the pins of the fork's front/tools/gen/main.go (table sha256, engine, commit; the models sha256 is emptied, the generator prints it and the workflow sets it) and, when the service count
//        differs from the one the fork's own test states, the count its tests and README state. Prints the new table's service count.
//   node scripts/aws-emulator/update-engine.ts set-models-sha --fork <fork checkout> --sha <64 hex>
//   node scripts/aws-emulator/update-engine.ts diff --old <table.json> --new <table.json>
//        Markdown: the services, protocols, operations and scores that moved between two tables.
//   node scripts/aws-emulator/update-engine.ts state-get --file <publish.state> <KEY>
//        Parses the prepared update's state file STRICTLY (every key, in order, each value of its exact shape, nothing else; see parseState) and prints one value. The file is data, never sourced.
//   node scripts/aws-emulator/update-engine.ts files code|fork
//        The only paths the update's Code commit / fork commit may change, one per line (the prepare phase stages exactly these; the publish script refuses a commit that changes anything else).
//   node scripts/aws-emulator/update-engine.ts foundation-check --diff <git diff -U0 output>
//        Exit 0 only when the diff changes nothing but 64-hex pins and the one Starter tag value: every removed line, with those values masked, pairs with an added line (see foundationEditsOutsidePins).
//
// Node runs this file directly, so only erasable syntax and only Node's own modules. Every network call is a read of a public address; no credential is read here (GITHUB_TOKEN, optional and for the rate limit only, is read
// when set; the workflow's prepare step holds none and reads the release list from a file).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const GEN_SCRIPT = "scripts/aws-emulator/gen-service-table.ts";
const BUILD_FILE = "packages/contracts/src/hosted-aws-emulator.ts";
const SOURCE_REPOSITORY = "aws/aws-emulator";
const MAX_CANDIDATES = 15;

export const EXIT_NOTHING_NEWER = 10;
const RELEASE = /^1\.0\.([0-9]{1,5})$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const HEX40 = /^[0-9a-f]{40}$/u;

export class UpdateError extends Error {}
const fail = (message: string): never => {
  throw new UpdateError(message);
};

export interface ReleaseInfo {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: Array<{ name: string; digest?: string | null; browser_download_url: string }>;
}

export interface Resolved {
  version: string;
  commit: string;
  debSha256: string;
  scoresGzSha256: string;
  scoresJsonSha256: string;
  scoresPath: string;
  sourceDir: string;
  previousVersion: string;
}

/** The patch number of an engine release (`1.0.1222` is 1222), or undefined for anything that is not one. */
export const releasePatch = (version: string): number | undefined => {
  const match = RELEASE.exec(version);
  return match === null ? undefined : Number(match[1]);
};

/** The releases worth trying, newest first: published (not draft, not pre-release), a `v1.0.<n>` tag newer than the pin, with the scores asset the table is made from. */
export function candidateReleases(releases: readonly ReleaseInfo[], currentVersion: string, limit = MAX_CANDIDATES): Array<{ version: string; release: ReleaseInfo }> {
  const current = releasePatch(currentVersion);
  if (current === undefined) return fail(`the pinned version is not an engine release: ${currentVersion}`);
  return releases
    .filter((release) => !release.draft && !release.prerelease && release.assets.some((asset) => asset.name === "scores.json.gz"))
    .map((release) => ({ version: release.tag_name.replace(/^v/u, ""), release }))
    .filter((candidate) => {
      const patch = releasePatch(candidate.version);
      return patch !== undefined && patch > current && candidate.release.tag_name === `v${candidate.version}`;
    })
    .sort((a, b) => releasePatch(b.version)! - releasePatch(a.version)!)
    .slice(0, limit);
}

/** What `verify-engine-package.sh` said: 0 verified, 20 not published yet, anything else a failure. */
export type Verdict = { kind: "verified"; sha256: string } | { kind: "not-published" };

/** The newest candidate that verifies. A candidate that is published but does not verify throws, so a bad signature is never walked past to an older release. */
export function pickNewestSigned(candidates: ReadonlyArray<{ version: string }>, verify: (version: string) => Verdict): { version: string; debSha256: string; skipped: string[] } | undefined {
  const skipped: string[] = [];
  for (const candidate of candidates) {
    const verdict = verify(candidate.version);
    if (verdict.kind === "verified") {
      if (!HEX64.test(verdict.sha256)) return fail(`the package check of ${candidate.version} did not return a sha256`);
      return { version: candidate.version, debSha256: verdict.sha256, skipped };
    }
    skipped.push(candidate.version);
  }
  return undefined;
}

/** The paths the Code commit of an update may change (the weekly-update.sh prepare phase stages exactly these; publish-update.sh refuses a commit that touches another path). */
export const CODE_COMMIT_FILES: readonly string[] = [
  "packages/contracts/src/generated/aws-emulator-services.json",
  "packages/contracts/src/generated/aws-emulator-services.ts",
  "packages/contracts/src/generated/aws-emulator-not-implemented.json",
  "scripts/aws-emulator/gen-service-table.ts",
  "packages/contracts/src/hosted-aws-emulator.ts",
  "tests/contract/legacy-templates.test.ts",
  "tests/contract/__snapshots__/legacy-templates.test.ts.snap",
  "tests/contract/__snapshots__/named-templates.test.ts.snap",
];

/** The paths the fork commit of an update may change. */
export const FORK_COMMIT_FILES: readonly string[] = [
  "front/tools/gen/main.go",
  "front/services_gen.go",
  "front/services_gen_report.txt",
  "README.md",
  "front/planned_test.go",
  "front/tools/all_services_differential.py",
  "front/tools/route_differential.py",
];

/** The keys of the prepared update's state file, in the order they are written, each with the exact shape of its value. */
export const STATE_KEYS = {
  NEW: /^1\.0\.[0-9]{1,5}$/u, // the release moved to
  OLD: /^1\.0\.[0-9]{1,5}$/u, // the release moved from
  OLD_FORK: /^[0-9a-f]{40}$/u, // the fork commit Code pinned before
  FORK_SHA: /^[0-9a-f]{40}$/u, // the fork commit the prepare phase made
  CODE_SHA: /^[0-9a-f]{40}$/u, // the Code commit the prepare phase made
  CODE_BASE: /^[0-9a-f]{40}$/u, // the Code commit it was made on (mainline when the job ran)
  DEB_SHA256: /^[0-9a-f]{64}$/u, // the verified package's sha256
} as const;
export type StateKey = keyof typeof STATE_KEYS;
export type State = Record<StateKey, string>;

/** The state file, parsed strictly: exactly the seven keys in order, one `KEY=value` line each, each value of its exact shape, a final newline, nothing else (no blank line, comment, space, quote or extra key). It is data: never sourced or evaluated. */
export function parseState(text: string): State {
  if (text.length > 1024 || !text.endsWith("\n")) return fail("the state file is not well formed (size or final newline)");
  const lines = text.slice(0, -1).split("\n");
  const keys = Object.keys(STATE_KEYS) as StateKey[];
  if (lines.length !== keys.length) return fail(`the state file must hold exactly ${String(keys.length)} lines, it holds ${String(lines.length)}`);
  const state: Partial<State> = {};
  keys.forEach((key, index) => {
    const line = lines[index]!;
    if (!line.startsWith(`${key}=`)) return fail(`the state file's line ${String(index + 1)} must be ${key}=<value>`);
    const value = line.slice(key.length + 1);
    if (!STATE_KEYS[key].test(value)) return fail(`the state file's ${key} is not well formed`);
    state[key] = value;
  });
  return state as State;
}

const replaceOnce = (text: string, pattern: RegExp, replacement: string, what: string): string => {
  const matches = text.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? [];
  if (matches.length !== 1) return fail(`${what}: expected exactly one match, found ${String(matches.length)}`);
  return text.replace(pattern, (_match, group: string | undefined) => replacement.replace("$1", () => group ?? ""));
};

/** gen-service-table.ts with its four release pins moved. Refuses a file whose pins are not each there exactly once. */
export function rewriteGenPins(text: string, pins: { version: string; commit: string; scoresGzSha256: string; scoresJsonSha256: string }): string {
  if (!RELEASE.test(pins.version) || !HEX40.test(pins.commit) || !HEX64.test(pins.scoresGzSha256) || !HEX64.test(pins.scoresJsonSha256)) return fail("a pin is not well formed");
  let out = replaceOnce(text, /^export const ENGINE_VERSION = "[^"]+";$/mu, `export const ENGINE_VERSION = "${pins.version}";`, "ENGINE_VERSION");
  out = replaceOnce(out, /^export const ENGINE_COMMIT = "[0-9a-f]{40}";$/mu, `export const ENGINE_COMMIT = "${pins.commit}";`, "ENGINE_COMMIT");
  out = replaceOnce(out, /^export const SCORES_SHA256_GZ = "[0-9a-f]{64}";$/mu, `export const SCORES_SHA256_GZ = "${pins.scoresGzSha256}";`, "SCORES_SHA256_GZ");
  return replaceOnce(out, /^export const SCORES_SHA256_JSON = "[0-9a-f]{64}";$/mu, `export const SCORES_SHA256_JSON = "${pins.scoresJsonSha256}";`, "SCORES_SHA256_JSON");
}

/** hosted-aws-emulator.ts with the package's sha256 (and, when given, the fork snapshot commit) moved. */
export function rewriteBuildPins(text: string, pins: { debSha256?: string; forkCommit?: string }): string {
  let out = text;
  if (pins.debSha256 !== undefined) {
    if (!HEX64.test(pins.debSha256)) return fail("the package sha256 is not well formed");
    out = replaceOnce(out, /^(\s*engineDebSha256: )"[0-9a-f]{64}",$/mu, `$1"${pins.debSha256}",`, "engineDebSha256");
  }
  if (pins.forkCommit !== undefined) {
    if (!HEX40.test(pins.forkCommit)) return fail("the fork commit is not a 40 hex id");
    out = replaceOnce(out, /^(\s*forkCommit: )"[0-9a-f]{40}",$/mu, `$1"${pins.forkCommit}",`, "forkCommit");
  }
  return out;
}

/** The fork generator's four pins. The models sha256 is emptied: the generator prints the one it computes from the checked-out release, and `set-models-sha` pins it (the check against it then runs on every later run). */
export function rewriteForkGenPins(text: string, pins: { tableSha256: string; engine: string; commit: string }): string {
  if (!HEX64.test(pins.tableSha256) || !HEX40.test(pins.commit) || !/^aws-emulator@1\.0\.[0-9]{1,5}$/u.test(pins.engine)) return fail("a fork pin is not well formed");
  let out = replaceOnce(text, /^(\s*pinTableSHA\s*= )"[0-9a-f]{64}"$/mu, `$1"${pins.tableSha256}"`, "pinTableSHA");
  out = replaceOnce(out, /^(\s*pinModelsSHA\s*= )"[0-9a-f]*"$/mu, `$1""`, "pinModelsSHA");
  out = replaceOnce(out, /^(\s*pinEngine\s*= )"[^"]+"$/mu, `$1"${pins.engine}"`, "pinEngine");
  return replaceOnce(out, /^(\s*pinCommit\s*= )"[0-9a-f]{40}"$/mu, `$1"${pins.commit}"`, "pinCommit");
}

export function setForkModelsSha(text: string, sha: string): string {
  if (!HEX64.test(sha)) return fail("the models sha256 is not 64 hex");
  return replaceOnce(text, /^(\s*pinModelsSHA\s*= )""$/mu, `$1"${sha}"`, "pinModelsSHA");
}

/**
 * The lines of a `git diff -U0` of the Foundation pin files that change more than a 64-hex pin or the Starter tag value (`rovara-local-aws-<release>`): with those values masked, the removed lines and the
 * added lines must be the same lines (as a multiset). Empty = only pins moved. A line merely CONTAINING a hash is not enough: any other change on it (or an added line with no removed twin) is reported.
 */
export function foundationEditsOutsidePins(diff: string): string[] {
  const mask = (line: string): string => line.replace(/[0-9a-f]{64}/gu, "<sha256>").replace(/rovara-local-aws-1\.0\.[0-9]{1,5}/gu, "rovara-local-aws-<release>");
  const changed = diff.split("\n").filter((line) => /^[+-]/u.test(line) && !/^(\+\+\+|---) /u.test(line));
  const removed = changed.filter((line) => line.startsWith("-")).map((line) => mask(line.slice(1)));
  const outside: string[] = [];
  for (const line of changed.filter((candidate) => candidate.startsWith("+"))) {
    const twin = removed.indexOf(mask(line.slice(1)));
    if (twin < 0) outside.push(line);
    else removed.splice(twin, 1);
  }
  return [...outside, ...removed.map((line) => `-${line}`)];
}

/** The fork files that state the service count in prose or in a test. */
export const FORK_COUNT_FILES = ["README.md", "front/planned_test.go", "front/tools/all_services_differential.py", "front/tools/route_differential.py"] as const;

/** The service count the fork's planned-services test states (`len(keys) != 457`). */
export function forkServiceCount(plannedTest: string): number {
  const match = /len\(keys\) != ([0-9]+)/u.exec(plannedTest);
  return match === null ? fail("front/planned_test.go does not state the service count the way the updater reads it") : Number(match[1]);
}

export function rewriteCount(text: string, oldCount: number, newCount: number, file: string): string {
  const pattern = new RegExp(`\\b${String(oldCount)}\\b`, "gu");
  if (!pattern.test(text)) return fail(`${file}: the service count ${String(oldCount)} is not stated there; a person must update it`);
  return text.replace(new RegExp(`\\b${String(oldCount)}\\b`, "gu"), String(newCount));
}

/** The commit a tag names, from `git ls-remote` output: the peeled line (`^{}`) of an annotated tag, else the plain line of a lightweight one. */
export function peeledTagCommit(lsRemote: string, tag: string): string | undefined {
  const lines = lsRemote.split("\n").map((line) => line.split("\t"));
  return (lines.find(([, ref]) => ref === `refs/tags/${tag}^{}`) ?? lines.find(([, ref]) => ref === `refs/tags/${tag}`))?.[0];
}

// ---- the table diff

interface TableRow {
  key: string;
  protocols: string[];
  signingName: string | null;
  opCount: number;
  notImplementedCount: number;
  behavioralScore: number | null;
  wireScore: number | null;
}
interface Table { engine: string; services: TableRow[]; sharedSigningNames: Record<string, string[]> }

const KEY_SERVICES = ["s3", "dynamodb", "sqs", "sns", "sts", "secrets-manager", "ssm", "kms", "eventbridge", "lambda"];

/** Markdown for a PR body: what changed between two generated tables (services, protocols, signing names, operation counts, scores). */
export function diffTables(oldTable: Table, newTable: Table): string {
  const before = new Map(oldTable.services.map((row) => [row.key, row]));
  const after = new Map(newTable.services.map((row) => [row.key, row]));
  const added = [...after.keys()].filter((key) => !before.has(key)).sort();
  const removed = [...before.keys()].filter((key) => !after.has(key)).sort();
  const changed = (field: keyof TableRow): string[] => [...after.keys()].filter((key) => before.has(key) && JSON.stringify(before.get(key)![field]) !== JSON.stringify(after.get(key)![field])).sort();
  const list = (keys: string[]): string => (keys.length === 0 ? "none" : keys.length > 12 ? `${String(keys.length)} (${keys.slice(0, 12).join(", ")}, ...)` : `${String(keys.length)} (${keys.join(", ")})`);
  const lines = [
    `Engine: ${oldTable.engine} -> ${newTable.engine}. Services: ${String(oldTable.services.length)} -> ${String(newTable.services.length)}.`,
    "",
    `- Services added: ${list(added)}`,
    `- Services removed: ${list(removed)}`,
    `- Protocol set changed: ${list(changed("protocols"))}`,
    `- Signing name changed: ${list(changed("signingName"))}`,
    `- Operation count changed: ${list(changed("opCount"))}`,
    `- Not-implemented count changed: ${list(changed("notImplementedCount"))}`,
    `- Behavioral score changed: ${list(changed("behavioralScore"))}; wire score changed: ${list(changed("wireScore"))}`,
    `- Shared signing names changed: ${JSON.stringify(oldTable.sharedSigningNames) === JSON.stringify(newTable.sharedSigningNames) ? "no" : "yes (see the generated table)"}`,
    "",
    "Behavioral score of the services Rovara lists by default:",
  ];
  for (const key of KEY_SERVICES) {
    const a = before.get(key);
    const b = after.get(key);
    if (a !== undefined && b !== undefined) lines.push(`- ${key}: ${String(a.behavioralScore)} -> ${String(b.behavioralScore)}`);
  }
  return `${lines.join("\n")}\n`;
}

// ---- commands

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

function currentPins(): { version: string; signer: string; baseUrl: string } {
  const version = /^export const ENGINE_VERSION = "(1\.0\.[0-9]{1,5})";$/mu.exec(read(GEN_SCRIPT))?.[1];
  const build = read(BUILD_FILE);
  const signer = /engineSignerFingerprint: "([0-9A-F]{40})"/u.exec(build)?.[1];
  const baseUrl = /engineBaseUrl: "(https:\/\/[^"]+)"/u.exec(build)?.[1];
  if (version === undefined || signer === undefined || baseUrl === undefined) return fail("could not read the current pins");
  return { version, signer, baseUrl };
}

async function listReleases(file: string | undefined): Promise<ReleaseInfo[]> {
  if (file !== undefined) {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as ReleaseInfo[]) : fail(`${file} is not a list of releases`);
  }
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "rovara-engine-updater" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${SOURCE_REPOSITORY}/releases?per_page=100`, { headers });
  if (!response.ok) return fail(`listing the releases of ${SOURCE_REPOSITORY} failed: HTTP ${String(response.status)}`);
  return (await response.json()) as ReleaseInfo[];
}

function verifyPackage(version: string, directory: string, pins: { signer: string; baseUrl: string }): Verdict {
  const result = spawnSync(join(ROOT, "scripts/aws-emulator/verify-engine-package.sh"), [version, directory, pins.signer, pins.baseUrl], { encoding: "utf8" });
  if (result.status === 0) return { kind: "verified", sha256: result.stdout.trim() };
  if (result.status === 20) return { kind: "not-published" };
  return fail(`the signed package of ${version} did NOT verify (exit ${String(result.status)}): ${result.stderr.trim()}`);
}

async function resolveCommand(out: string, only: string | undefined, releasesFile: string | undefined): Promise<number> {
  const pins = currentPins();
  if (only !== undefined && releasePatch(only) === undefined) return fail(`--only is not an engine release: ${only}`);
  const candidates = candidateReleases(await listReleases(releasesFile), pins.version).filter((candidate) => only === undefined || candidate.version === only);
  if (only !== undefined && candidates.length !== 1) return fail(`release ${only} is not a published release newer than the pin ${pins.version} with a scores file`);
  if (candidates.length === 0) {
    process.stdout.write(`nothing newer than ${pins.version} has a published scores file\n`);
    return EXIT_NOTHING_NEWER;
  }
  mkdirSync(out, { recursive: true });
  const picked = pickNewestSigned(candidates, (version) => verifyPackage(version, join(out, `package-${version}`), pins));
  if (picked === undefined) return fail(`none of the ${String(candidates.length)} newest releases (${candidates.map((c) => c.version).join(", ")}) has a signed package published`);
  const release = candidates.find((candidate) => candidate.version === picked.version)!.release;
  const asset = release.assets.find((candidate) => candidate.name === "scores.json.gz")!;
  const response = await fetch(asset.browser_download_url, { headers: { "user-agent": "rovara-engine-updater" } });
  if (!response.ok) return fail(`downloading the scores of ${picked.version} failed: HTTP ${String(response.status)}`);
  const gz = new Uint8Array(await response.arrayBuffer());
  const scoresGzSha256 = sha256(gz);
  const published = asset.digest?.replace(/^sha256:/u, "");
  if (published !== undefined && published !== null && published !== scoresGzSha256) return fail(`the scores file's sha256 (${scoresGzSha256}) is not the one GitHub published for the asset (${published})`);
  const scoresPath = join(out, "scores.json.gz");
  writeFileSync(scoresPath, gz);
  const sourceDir = join(out, "source");
  if (existsSync(sourceDir)) return fail(`${sourceDir} already exists`);
  execFileSync("git", ["clone", "--quiet", "--depth", "1", "--branch", `v${picked.version}`, `https://github.com/${SOURCE_REPOSITORY}.git`, sourceDir], { stdio: ["ignore", "inherit", "inherit"] });
  const commit = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const remote = peeledTagCommit(execFileSync("git", ["ls-remote", `https://github.com/${SOURCE_REPOSITORY}.git`, `refs/tags/v${picked.version}^{}`, `refs/tags/v${picked.version}`], { encoding: "utf8" }), `v${picked.version}`);
  if (remote !== commit) return fail(`the checkout (${commit}) is not the commit the tag names (${String(remote)})`);
  const scores = JSON.parse(gunzipSync(gz).toString("utf8")) as { commit?: string };
  if (scores.commit !== commit) return fail(`the scores are of commit ${String(scores.commit)}, not of the release's commit ${commit}`);
  const resolved: Resolved = { version: picked.version, commit, debSha256: picked.debSha256, scoresGzSha256, scoresJsonSha256: sha256(gunzipSync(gz)), scoresPath: resolve(scoresPath), sourceDir: resolve(sourceDir), previousVersion: pins.version };
  writeFileSync(join(out, "resolved.json"), `${JSON.stringify(resolved, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(resolved)}\n`);
  if (picked.skipped.length > 0) process.stderr.write(`newer releases skipped, package or signature not published yet: ${picked.skipped.join(", ")}\n`);
  return 0;
}

const optionalArgOf = (args: readonly string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : argOf(args, name);
};

const argOf = (args: readonly string[], name: string): string => {
  const index = args.indexOf(name);
  const value = index < 0 ? undefined : args[index + 1];
  return value === undefined ? fail(`${name} is required`) : value;
};

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "resolve":
      return resolveCommand(resolve(argOf(args, "--out")), optionalArgOf(args, "--only"), optionalArgOf(args, "--releases-file"));
    case "apply": {
      const resolved = JSON.parse(readFileSync(resolve(argOf(args, "--resolved")), "utf8")) as Resolved;
      writeFileSync(join(ROOT, GEN_SCRIPT), rewriteGenPins(read(GEN_SCRIPT), resolved));
      writeFileSync(join(ROOT, BUILD_FILE), rewriteBuildPins(read(BUILD_FILE), { debSha256: resolved.debSha256 }));
      return 0;
    }
    case "set-fork-commit":
      writeFileSync(join(ROOT, BUILD_FILE), rewriteBuildPins(read(BUILD_FILE), { forkCommit: argOf(args, "--commit") }));
      return 0;
    case "fork-pins": {
      const fork = resolve(argOf(args, "--fork"));
      const tablePath = resolve(argOf(args, "--table"));
      const tableBytes = readFileSync(tablePath);
      const table = JSON.parse(tableBytes.toString("utf8")) as Table & { engineCommit: string };
      const mainGo = join(fork, "front/tools/gen/main.go");
      writeFileSync(mainGo, rewriteForkGenPins(readFileSync(mainGo, "utf8"), { tableSha256: sha256(tableBytes), engine: table.engine, commit: table.engineCommit }));
      const newCount = table.services.length;
      const oldCount = forkServiceCount(readFileSync(join(fork, "front/planned_test.go"), "utf8"));
      if (oldCount !== newCount) {
        for (const file of FORK_COUNT_FILES) writeFileSync(join(fork, file), rewriteCount(readFileSync(join(fork, file), "utf8"), oldCount, newCount, file));
      }
      process.stdout.write(`${String(newCount)}\n`);
      return 0;
    }
    case "set-models-sha": {
      const mainGo = join(resolve(argOf(args, "--fork")), "front/tools/gen/main.go");
      writeFileSync(mainGo, setForkModelsSha(readFileSync(mainGo, "utf8"), argOf(args, "--sha")));
      return 0;
    }
    case "diff": {
      const load = (path: string): Table => JSON.parse(readFileSync(resolve(path), "utf8")) as Table;
      process.stdout.write(diffTables(load(argOf(args, "--old")), load(argOf(args, "--new"))));
      return 0;
    }
    case "state-get": {
      const key = args[args.length - 1] as StateKey;
      if (!(key in STATE_KEYS)) return fail(`state-get: unknown key ${String(key)}`);
      process.stdout.write(parseState(readFileSync(resolve(argOf(args, "--file")), "utf8"))[key]);
      return 0;
    }
    case "files": {
      const kind = args[0];
      if (kind !== "code" && kind !== "fork") return fail("files: code or fork");
      process.stdout.write(`${(kind === "code" ? CODE_COMMIT_FILES : FORK_COMMIT_FILES).join("\n")}\n`);
      return 0;
    }
    case "foundation-check": {
      const outside = foundationEditsOutsidePins(readFileSync(resolve(argOf(args, "--diff")), "utf8"));
      if (outside.length > 0) return fail(`the Foundation pin edits change more than hashes and the Starter tag value:\n${outside.slice(0, 20).join("\n")}`);
      return 0;
    }
    default:
      return fail("usage: node scripts/aws-emulator/update-engine.ts resolve|apply|set-fork-commit|fork-pins|set-models-sha|diff|state-get|files|foundation-check ...");
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`update-engine: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
