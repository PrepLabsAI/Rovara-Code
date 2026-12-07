// H-HARNESS (FABLE-FIX-DESIGN-1207 section 6, items 1 to 3): the lints that keep tests honest about the other side of a boundary, each with a SHRINK-ONLY baseline
// (scripts/settings-lints-harness-baseline.json), the way scripts/settings-lints.ts holds the settings counts.
//
// The 12-06 sample failures all passed CI because each test checked the code against the author's own picture of the other side: a hand-made Linear body that left fields out
// instead of sending null, a mocked broker call that succeeded where the real broker refuses, a test that pinned "disabled" on the legacy layout as correct. Three lints:
//
//   capturedBoundary   A source file that reads a provider's webhook or request body with a zod schema (a "boundary file") must be in tests/fixtures/captured/manifest.json with at least
//                      one CAPTURED fixture (a real, redacted delivery) and a reader that runs the real code over it, or be named in `notProviderBodies` with a reason (our own
//                      web or internal bodies). The baseline's `awaitingCapture` lists the boundary files that still have no captured fixture; it may only shrink, and a new boundary file
//                      may not be added to it: it needs its captured delivery from the start.
//   handmadePayload    A test file that builds a provider payload by hand (a Slack event_callback, a Linear AgentSessionEvent, a GitHub delivery header) and does not load a captured
//                      fixture (tests/support/captured.ts, or a path under fixtures/captured) is counted per file at today's count, which may only fall. A hand-made body may ADD cases to a
//                      test that also loads a captured one; it may not be the only one.
//   seamMock           A test that stubs a service-seam client call (`ensureWorkspace` and its siblings, the Slack service's calls to the broker) with a function is counted per file at
//                      today's count, which may only fall. A journey test (tests/journeys, or a file named journey) may not hold one at all: it must use the far side's real handler
//                      (tests/support/real-seam.ts).
//   layoutOff          An assertion that a customer-facing feature is off, absent or refused on the LEGACY layout must name the decision that says so (a DEC, spec or issue number in the
//                      comment lines just above it or on the line). Counted per file at today's count, which may only fall.
//
// A lower count passes and `shrink` rewrites the baseline down to it (it refuses to raise any count). Usage, from the repository root:
//   node scripts/settings-lints-harness.ts check | shrink
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export type Counts = Record<string, number>;
export interface HarnessScan { awaitingCapture: string[]; handmadePayload: Counts; seamMock: Counts; layoutOff: Counts }
export type CountLint = "handmadePayload" | "seamMock" | "layoutOff";
export const COUNT_LINTS: readonly CountLint[] = ["handmadePayload", "seamMock", "layoutOff"];
export const BASELINE_PATH = "scripts/settings-lints-harness-baseline.json";
export const MANIFEST_PATH = "tests/fixtures/captured/manifest.json";

// ---------- the captured-fixture manifest ----------

export interface CapturedFixture {
  id: string;
  /** Repo-relative path of the delivery or response body, or of a folder of them. */
  path: string;
  provider: string;
  /** `captured`: a real delivery or response, redacted. Anything else (a hand-made or documented example) never satisfies the lint. */
  kind: "captured" | "documented";
  source: string;
  capturedAt: string;
  redaction: string;
  /** What the real caller knows and the reader needs (the bot's id, a hook's ids); see tests/support/captured-readers.ts. */
  readerArgs?: Record<string, string>;
}
export interface BoundaryEntry { reader: string; fixtures: string[] }
export interface CapturedManifest { fixtures: CapturedFixture[]; boundaries: Record<string, BoundaryEntry>; notProviderBodies: Record<string, string> }

export function readManifest(root: string): CapturedManifest {
  const path = join(root, MANIFEST_PATH);
  if (!existsSync(path)) return { fixtures: [], boundaries: {}, notProviderBodies: {} };
  return JSON.parse(readFileSync(path, "utf8")) as CapturedManifest;
}

const SKIPPED = new Set(["node_modules", "dist", "cdk.out", ".release-synth", ".git", ".timings"]);

function walk(root: string, directory: string, keep: (name: string, path: string) => boolean): string[] {
  const found: string[] = [];
  if (!existsSync(join(root, directory))) return found;
  for (const name of readdirSync(join(root, directory))) {
    if (SKIPPED.has(name)) continue;
    const path = join(directory, name);
    if (statSync(join(root, path)).isDirectory()) found.push(...walk(root, path, keep));
    else if (keep(name, path)) found.push(path);
  }
  return found;
}

const sourceFiles = (root: string, directory: string): string[] => walk(root, directory, (name) => name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts"));
/** The lints' own test names the forms it looks for in strings, so it is not scanned. */
const LINTS_OWN_TEST = "tests/contract/harness-lints.test.ts";
const testFiles = (root: string): string[] => walk(root, "tests", (name) => name.endsWith(".test.ts")).filter((file) => file !== LINTS_OWN_TEST);

// ---------- capturedBoundary ----------

const BOUNDARY_NAME = /(?:webhooks?|ingress|intake|events)\.ts$/u;
const TOP_LEVEL_SCHEMA = /^(?:export )?const [A-Za-z0-9_]+ = z\.(?:strict)?[oO]bject\(/mu;

/** The source files that read an outside body: a name that says webhook, ingress, intake or events, with a module-level zod object schema, that parses JSON or a schema result. */
export function isBoundaryFile(file: string, text: string): boolean {
  return /^packages\/[^/]+\/src\//u.test(file) && BOUNDARY_NAME.test(file) && TOP_LEVEL_SCHEMA.test(text) && /\bJSON\.parse\(|\.safeParse\(|\.parse\(/u.test(text);
}

export function discoverBoundaryFiles(root: string): string[] {
  return sourceFiles(root, "packages").filter((file) => isBoundaryFile(file, readFileSync(join(root, file), "utf8"))).sort();
}

function fixtureProblems(root: string, manifest: CapturedManifest): string[] {
  const problems: string[] = [];
  for (const fixture of manifest.fixtures) {
    if (!existsSync(join(root, fixture.path))) problems.push(`captured fixture ${fixture.id}: ${fixture.path} does not exist`);
    if (fixture.kind === "captured" && (fixture.source.trim() === "" || fixture.capturedAt.trim() === "" || fixture.redaction.trim() === "")) problems.push(`captured fixture ${fixture.id}: a captured fixture names its source, the day it was captured and how it was redacted`);
  }
  return problems;
}

function manifestBoundaryProblems(root: string, manifest: CapturedManifest): string[] {
  const problems: string[] = [];
  const byId = new Map(manifest.fixtures.map((fixture) => [fixture.id, fixture]));
  for (const [file, entry] of Object.entries(manifest.boundaries)) {
    if (!existsSync(join(root, file))) problems.push(`manifest boundary ${file} does not exist; remove the entry`);
    const captured = entry.fixtures.map((id) => byId.get(id));
    for (const [index, fixture] of captured.entries()) if (fixture === undefined) problems.push(`manifest boundary ${file}: fixture ${entry.fixtures[index]} is not in the fixtures list`);
    if (!captured.some((fixture) => fixture?.kind === "captured")) problems.push(`manifest boundary ${file} has no captured fixture (a documented or hand-made body does not count)`);
  }
  for (const [file, reason] of Object.entries(manifest.notProviderBodies)) {
    if (reason.trim().length < 20) problems.push(`manifest notProviderBodies ${file}: say in a sentence why it is not a provider's body`);
  }
  return problems;
}

function boundaryCoverageProblems(boundaries: readonly string[], manifest: CapturedManifest, awaiting: readonly string[]): string[] {
  const problems: string[] = [];
  for (const file of boundaries) {
    const covered = file in manifest.boundaries;
    const waiting = awaiting.includes(file);
    if (!covered && !(file in manifest.notProviderBodies) && !waiting) problems.push(`${file} reads an outside body with a schema and has no captured fixture: capture one real delivery (npx tsx scripts/capture-fixture.ts) and list the file in ${MANIFEST_PATH} under boundaries with a reader in tests/support/captured-readers.ts`);
    if (covered && waiting) problems.push(`${file} now has captured fixtures: remove it from awaitingCapture in ${BASELINE_PATH} (run: node scripts/settings-lints-harness.ts shrink)`);
  }
  for (const file of awaiting) if (!boundaries.includes(file)) problems.push(`${file} is in awaitingCapture but is no longer a boundary file: remove it (run: node scripts/settings-lints-harness.ts shrink)`);
  return problems;
}

/** One sentence per boundary file that has no captured evidence, and per manifest entry that is wrong. `awaiting` is the baseline's list. */
export function capturedBoundaryProblems(root: string, boundaries: readonly string[], manifest: CapturedManifest, awaiting: readonly string[]): string[] {
  return [...fixtureProblems(root, manifest), ...manifestBoundaryProblems(root, manifest), ...boundaryCoverageProblems(boundaries, manifest, awaiting)];
}

// ---------- the three counted lints ----------

/** What marks a test body as a provider's payload: Slack event and signature names, Linear's agent session names and signature header, GitHub's delivery headers. */
export const PROVIDER_PAYLOAD_MARKER = /\bevent_callback\b|\bapp_mention\b|\bAgentSessionEvent\b|\bagentSession\b|\bagentActivity\b|x-hub-signature|x-github-event|linear-signature/giu;
/** Slack's signature header counts only beside a Slack body marker: a request header to Rovara's own core-host (a thread API or a dev answer test) is not a hand-made Slack delivery. */
export const SLACK_SIGNATURE_MARKER = /x-slack-signature/giu;
const SLACK_BODY_MARKER = /\bevent_callback\b|\bapp_mention\b|\burl_verification\b|\bblock_actions\b/u;
/** A test that loads a captured fixture: through the helper, or by the path. */
export const LOADS_CAPTURED = /support\/captured(?:-readers)?\.js|fixtures\/captured\//u;
export function countHandmadePayloads(text: string): number {
  if (LOADS_CAPTURED.test(text)) return 0;
  const signatures = SLACK_BODY_MARKER.test(text) ? [...text.matchAll(SLACK_SIGNATURE_MARKER)].length : 0;
  return [...text.matchAll(PROVIDER_PAYLOAD_MARKER)].length + signatures;
}

/** The Slack service's client calls to the broker: stubbing one with a function is a mocked success across the seam. */
export const SEAM_CALLS = ["ensureWorkspace", "prepareWorkspace", "taskAnswerWorkspace", "startQuickFromIntake"] as const;
const SEAM_NAMES = SEAM_CALLS.join("|");
const SEAM_MOCK = new RegExp(`\\b(?:${SEAM_NAMES})\\s*:\\s*(?:async\\b|vi\\.fn\\b|jest\\.fn\\b|\\(|function\\b)|\\bconst (?:${SEAM_NAMES}) = vi\\.fn\\b`, "gu");
export const countSeamMocks = (text: string): number => [...text.matchAll(SEAM_MOCK)].length;
/** A journey test: it crosses services, so no seam call in it may be stubbed. */
export const isJourneyFile = (file: string): boolean => /(?:^|\/)journeys\//u.test(file) || /journey[^/]*\.test\.ts$/u.test(file);

const DECISION_NAMED = /\b(?:DEC|decision|spec|ruling|owner)\b[^\n]{0,40}\d+|#\d{3,5}\b|\bDEC\s?\d+/iu;
/** A line that expects something off, absent or refused on the legacy layout's template (`legacy`, `legacyTemplate`, `legacyStack` as a value). */
const LEGACY_VALUE = /\blegacy(?:Template|Stack|Json)?\b(?!-|\w|\s*(?:layout|stack|deployment)\b)/u;
const OFF_ASSERTION = /"disabled"|\.not\.(?:toContain|toHaveProperty|toMatchObject|toEqual)|toBeUndefined\(\)|\.toBe\((?:false|0)\)|toHaveLength\(0\)/u;
/** The assertions on the legacy layout that say a feature is off and name no decision in the three comment lines above or on the line. */
export function countLayoutOffWithoutDecision(text: string): number {
  const lines = text.split("\n");
  let count = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.includes("expect(") || !LEGACY_VALUE.test(line) || !OFF_ASSERTION.test(line)) continue;
    const context = lines.slice(Math.max(0, index - 3), index + 1).join("\n");
    if (!DECISION_NAMED.test(context)) count += 1;
  }
  return count;
}

/** The tests that synthesize the stacks (so a `legacy` value in them is the legacy layout's template). */
const SYNTHESIZES_STACK = /\bbuildAgentXApp\b|Template\.fromStack\b/u;

export function scanTests(root: string): Pick<HarnessScan, CountLint> {
  const scan: Pick<HarnessScan, CountLint> = { handmadePayload: {}, seamMock: {}, layoutOff: {} };
  for (const file of testFiles(root)) {
    const text = readFileSync(join(root, file), "utf8");
    const handmade = countHandmadePayloads(text);
    if (handmade > 0) scan.handmadePayload[file] = handmade;
    const seam = countSeamMocks(text);
    if (seam > 0) scan.seamMock[file] = seam;
    const off = file.startsWith("tests/contract/") && SYNTHESIZES_STACK.test(text) ? countLayoutOffWithoutDecision(text) : 0;
    if (off > 0) scan.layoutOff[file] = off;
  }
  return scan;
}

export function scanRepository(root: string): HarnessScan {
  return { awaitingCapture: [], ...scanTests(root) };
}

// ---------- baseline ----------

const ADVICE: Record<CountLint, string> = {
  handmadePayload: "load a captured delivery (tests/support/captured.ts) instead of building the provider's payload by hand; a hand-made body may only add cases next to a captured one",
  seamMock: "use the far side's real handler across the seam (tests/support/real-seam.ts); a stubbed success is what hid the retired chat route",
  layoutOff: "name the decision that says this feature is off on the legacy layout in the comment above the assertion (DEC, spec or issue number), or assert it on both layouts (tests/support/stack-layouts.ts)",
};

export interface BaselineComparison { raised: string[]; lowered: string[] }

export function compareToBaseline(scan: Pick<HarnessScan, CountLint>, baseline: Pick<HarnessScan, CountLint>): BaselineComparison {
  const raised: string[] = [];
  const lowered: string[] = [];
  for (const name of COUNT_LINTS) {
    for (const file of new Set([...Object.keys(scan[name]), ...Object.keys(baseline[name])])) {
      const now = scan[name][file] ?? 0;
      const before = baseline[name][file] ?? 0;
      const journey = name === "seamMock" && isJourneyFile(file) && now > 0;
      if (journey) raised.push(`${name}: ${file} is a journey test and stubs a seam call ${now} time(s): ${ADVICE[name]}`);
      else if (now > before) raised.push(`${name}: ${file} has ${now} (baseline ${before}): ${ADVICE[name]}`);
      else if (now < before) lowered.push(`${name}: ${file} is down to ${now} (baseline ${before})`);
    }
  }
  return { raised, lowered };
}

/** The baseline with every lowered count taken down and every file no longer awaiting capture removed; a raised count or a new waiting file is never written. */
export function shrunkBaseline(scan: HarnessScan, baseline: HarnessScan, boundaries: readonly string[], manifest: CapturedManifest): HarnessScan {
  const result: HarnessScan = { awaitingCapture: [], handmadePayload: {}, seamMock: {}, layoutOff: {} };
  for (const name of COUNT_LINTS) {
    for (const [file, before] of Object.entries(baseline[name])) {
      const now = Math.min(scan[name][file] ?? 0, before);
      if (now > 0) result[name][file] = now;
    }
  }
  result.awaitingCapture = baseline.awaitingCapture.filter((file) => boundaries.includes(file) && !(file in manifest.boundaries));
  return result;
}

export function readBaseline(root: string): HarnessScan {
  return { awaitingCapture: [], handmadePayload: {}, seamMock: {}, layoutOff: {}, ...(JSON.parse(readFileSync(join(root, BASELINE_PATH), "utf8")) as Partial<HarnessScan>) };
}

export function formatBaseline(scan: HarnessScan): string {
  const sorted = (counts: Counts) => Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ awaitingCapture: [...scan.awaitingCapture].sort(), handmadePayload: sorted(scan.handmadePayload), seamMock: sorted(scan.seamMock), layoutOff: sorted(scan.layoutOff) }, null, 2)}\n`;
}

/** Every problem the lints find at `root` against its baseline and manifest. Empty when they all hold. */
export function harnessProblems(root: string): { problems: string[]; lowered: string[] } {
  const scan = scanRepository(root);
  const baseline = readBaseline(root);
  const { raised, lowered } = compareToBaseline(scan, baseline);
  const boundaryProblems = capturedBoundaryProblems(root, discoverBoundaryFiles(root), readManifest(root), baseline.awaitingCapture);
  return { problems: [...boundaryProblems, ...raised], lowered };
}

function main(): void {
  const mode = process.argv[2];
  const root = process.cwd();
  if (mode === "shrink") {
    const scan = scanRepository(root);
    const baseline = readBaseline(root);
    const { raised } = compareToBaseline(scan, baseline);
    if (raised.length > 0) throw new Error(`a count went up; fix it, the baseline never rises:\n${raised.join("\n")}`);
    writeFileSync(join(root, BASELINE_PATH), formatBaseline(shrunkBaseline(scan, baseline, discoverBoundaryFiles(root), readManifest(root))));
    process.stdout.write(`${relative(root, join(root, BASELINE_PATH))} shrunk\n`);
    return;
  }
  const { problems, lowered } = harnessProblems(root);
  if (problems.length > 0) {
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`harness lints pass${lowered.length > 0 ? `; ${lowered.length} counts are below the baseline, run: node scripts/settings-lints-harness.ts shrink` : ""}\n`);
}

if (process.argv[1]?.endsWith("settings-lints-harness.ts")) main();
