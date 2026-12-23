// TE-H1 browser evidence, slice 2: the worker's half (DEC 241a). A CHECKS run that was sent the project's recipe (`payload.browserEvidence`) photographs the changed pages before and after, and hands the pictures to the broker.
//
// WHERE THINGS RUN (the rule this file keeps):
//   - THE PROJECT'S APP starts only in the TASK SANDBOX, through the same runners the project's checks use (`runners.runProjectCommand`, R56: project commands run only there), as one long command in its own process group that is
//     stopped by aborting it. The worker process never starts a project command.
//   - CHROMIUM runs only in a container of the EXECUTOR IMAGE, started as the e2e Docker host starts the executor (`executorContainerArgs`: every capability dropped, no-new-privileges, the pinned seccomp profile, a read-only root,
//     memory, process and CPU limits) with `--network container:<the sandbox>` and NOTHING else shared: no mount, no environment, no other network. It reaches the app on the sandbox's own loopback and prints what it saw.
//   - THE "BEFORE" CODE is the base commit, shown in the one workspace by `gitOriginalCode(...).run` (the test proof's way) while the app and the capture run; the agent's files are restored exactly afterwards. A restore that fails,
//     or a stop that cannot be confirmed, is NOT absorbed: it stops the task (`isWorkspaceUnsafe`).
// The run is the slice-1 runner (`runBrowserEvidence`): its time and byte limits, caps and fixed reasons hold for every picture whatever this driver answers. Informational: anything else that goes wrong is a fixed "Not run" reason.
import { randomBytes } from "node:crypto";
import { relative } from "node:path";
import {
  BrowserEvidenceSignInAnswerSchema, BROWSER_EVIDENCE_EXECUTOR_ENTRY, BROWSER_EVIDENCE_RUN_MS, BROWSER_EVIDENCE_SIGN_IN_ENV, BrowserEvidenceExecutorLineSchema, ProjectCommandSchema, encodeBrowserEvidenceExecutorPlan, encodeBrowserEvidenceSignInEnv,
  browserEvidenceExecutorOutputMax, browserEvidenceVideoWanted, encodeBrowserEvidenceUpload, traceField, isBrowserEvidenceRoute, pickChangedRoutes, recipeMaskSelectors, BROWSER_EVIDENCE_SCREENSHOT_MAX_BYTES,
  type SignedInDispatch, type PageMeasureAssertion, type PageMeasuredValue, type BrowserEvidenceAssertionResult, type BrowserEvidenceCaptured, type BrowserEvidenceExecutorLine, type PageAssertion, type PageCheck, type BrowserEvidenceNotRunReason, type BrowserEvidenceRecipe, type BrowserEvidenceSignInAnswer, type BrowserEvidenceSignInValues,
} from "@agentx/contracts";
import { executorContainerArgs, runBrowserEvidence, runSignedInMeasureUnits, runSignedInUnits, verifyExecutorSeccompProfile, type SignedInUnitRunner, type BrowserEvidenceCaptureAnswer, type BrowserEvidenceDriver, type BrowserEvidenceSide } from "@agentx/verifier";
import { assertionIdsOf, assertionsField, pageChecksRun, takeAssertionLine, verdictsOnPage } from "./browser-evidence-page-checks.js";
import { firstMeasureReads, measuresOnPage, measuresPlanField, measuresRun, measuresRunField, statesAsked, statesOnPage, statesPlanField, statesRunField, takeMeasureLine, takeStateLine } from "./browser-evidence-measures.js";
import { seedPreludeOfManifest } from "@agentx/environment";
import { isWorkspaceUnsafe, type OriginalCode, type OriginalCodeRepository } from "./verification/original-code.js";
import { candidateChanges } from "./verification/diff.js";
import type { CheckRunners } from "./verification/checks.js";
import type { DockerCli } from "./docker-cli.js";

/** The sandbox container name a `--network container:` may name: what a task sandbox is called, nothing with a separator or an option in it. */
export const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
/** An image reference as `EXECUTOR_IMAGE` gives it: no space, no control character, no leading dash (it is one docker argument). */
export const IMAGE_REFERENCE = /^[^\s\p{Cc}\p{Cf}-][^\s\p{Cc}\p{Cf}]{0,511}$/u;
export const EXECUTOR_LABEL = "rovara.browser-evidence";
/** What is added to the capture's own time for the container to start and Chromium to open, and for the docker CLI to answer. */
const START_MARGIN_MS = 10_000;
/** What a side keeps back for taking everything down again (the container, the app's group and the last probe) so the side is over before the run's own limit for it. */
const CLEANUP_RESERVE_MS = 20_000;
const STOP_MS = 10_000;
const PROBE_MS = 5_000;

/** The `docker run` arguments of the capture container. Pure, so a test can read every flag. The one shared thing is the sandbox's network namespace. */
export function browserEvidenceExecutorArgs(input: { image: string; sandbox: string; name: string; seccompProfile: string; plan: string; withSignIn?: boolean }): string[] {
  if (!IMAGE_REFERENCE.test(input.image) || !CONTAINER_NAME.test(input.sandbox) || !CONTAINER_NAME.test(input.name) || !/^[A-Za-z0-9_-]{1,32768}$/u.test(input.plan)) throw new Error("browser evidence executor arguments are not valid");
  return ["run", "--rm", "--pull=never", "--name", input.name, "--label", `${EXECUTOR_LABEL}=1`, "--network", `container:${input.sandbox}`,
    // The saved sign-in rides in ONE environment variable named without its value (`-e NAME` takes it from the docker CLI's own environment, set by the caller): the value is never an argument of the command line.
    ...(input.withSignIn === true ? ["-e", BROWSER_EVIDENCE_SIGN_IN_ENV] : []),
    // The executor's own sandbox and limits, the one shared definition (the image smoke test and the e2e host start it with the same).
    ...executorContainerArgs(input.seccompProfile),
    input.image, "node", BROWSER_EVIDENCE_EXECUTOR_ENTRY, input.plan];
}

/** The capture program's stdout as its lines: every line checked against its schema, the app's line first and once, one row per page at most once and only for a page that was asked for. Anything else is no answer at all (undefined). */
export function parseCaptureOutput(stdout: Uint8Array, routes: readonly string[], options: CaptureOptions = {}): { app: "ready" | "app_did_not_start" | "time_limit" | "sign_in_failed"; shots: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "shot" }>>; assertions: Map<string, BrowserEvidenceAssertionResult>; measures: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "measure" }>>; states: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "state" }>> } | undefined {
  // Only the candidate's side of a recipe with video may print recordings, and only it gets the larger bound; PCV: a side that asked for state pictures gets their room too.
  if (stdout.byteLength === 0 || stdout.byteLength > browserEvidenceExecutorOutputMax({ video: options.video, statePictures: options.statePictures })) return undefined;
  try {
    const text = Buffer.from(stdout).toString("utf8");
    let app: "ready" | "app_did_not_start" | "time_limit" | "sign_in_failed" | undefined;
    const shots = new Map<string, Extract<BrowserEvidenceExecutorLine, { t: "shot" }>>();
    const assertions = new Map<string, BrowserEvidenceAssertionResult>();
    const measures = new Map<string, Extract<BrowserEvidenceExecutorLine, { t: "measure" }>>();
    const states = new Map<string, Extract<BrowserEvidenceExecutorLine, { t: "state" }>>();
    for (const row of text.split("\n")) {
      if (row === "") continue;
      const line = BrowserEvidenceExecutorLineSchema.safeParse(JSON.parse(row));
      if (!line.success) return undefined;
      if (line.data.t === "app") { if (app !== undefined) return undefined; app = line.data.status; continue; }
      // One row per page at most and only for a page that was asked for; one verdict per assertion that was asked for (rung 2), once. Anything else is no answer at all.
      // BV5: one side per measure check that was asked for, once, under one policy.
      const taken = takeLineOf(line.data, { appPrinted: app !== undefined, routes, shots, assertions, measures, states, options });
      if (!taken) return undefined;
    }
    return app === undefined ? undefined : { app, shots, assertions, measures, states };
  } catch { return undefined; }
}

/** Takes one line that is not the app's into its book (`takeAssertionLine`, `takeMeasureLine`, `takeShotLine`); false when it is not one the program may print here. */
type CaptureOptions = { video?: boolean; assertionIds?: readonly string[]; measureIds?: readonly string[]; /** PCV: the side asked for state pictures. */ statePictures?: boolean };
function takeLineOf(line: Exclude<BrowserEvidenceExecutorLine, { t: "app" }>, state: { appPrinted: boolean; routes: readonly string[]; shots: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "shot" }>>; assertions: Map<string, BrowserEvidenceAssertionResult>; measures: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "measure" }>>; states: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "state" }>>; options: CaptureOptions }): boolean {
  if (line.t === "state") return takeStateLine(line, { appPrinted: state.appPrinted, asked: state.options.statePictures === true, routes: state.routes, seen: state.states });
  if (line.t === "assertion") return takeAssertionLine(line, { appPrinted: state.appPrinted, ids: state.options.assertionIds, seen: state.assertions });
  if (line.t === "measure") return takeMeasureLine(line, { appPrinted: state.appPrinted, ids: state.options.measureIds, seen: state.measures });
  return takeShotLine(line, { appPrinted: state.appPrinted, routes: state.routes, shots: state.shots, video: state.options.video === true });
}

/** Whether a page's line is one the program may print here: after the app's line, for a page that was asked for, once, and with a recording only on a side that was asked to record. Keeps it when it is. */
function takeShotLine(line: Extract<BrowserEvidenceExecutorLine, { t: "shot" }>, state: { appPrinted: boolean; routes: readonly string[]; shots: Map<string, Extract<BrowserEvidenceExecutorLine, { t: "shot" }>>; video: boolean }): boolean {
  if (!state.appPrinted || !state.routes.includes(line.route) || state.shots.has(line.route)) return false;
  // A side that was not asked to record has no recordings to hand over: a line that carries one is no answer at all.
  if (!state.video && (line.videoBase64 !== undefined || line.videoNotKept !== undefined)) return false;
  state.shots.set(line.route, line);
  return true;
}

/** Runs `work` and leaves the agent's files exactly as they were (`keepingAgentTree`, original-code.ts): what the project's own app writes while it runs is never part of the candidate. */
export type AgentTreeKeeper = <T>(directories: readonly string[], work: () => Promise<T>) => Promise<T>;

export type BrowserEvidenceWorkInput = Readonly<{
  recipe: BrowserEvidenceRecipe;
  /** Rung 2: the approved plan's page checks. Evaluated on the base code and on the change in this run, for a recipe with no sign-in (assertions are for signed-out pages only); every page they name is visited whether a changed file picked it or not. Absent: none. */
  pageChecks?: readonly PageCheck[] | undefined;
  /** BV5: the approved plan's measure checks, flat (`pageMeasureAssertionsOf`). Read on the base code and on the change in this run, in visits of their own; their pages are always visited. Absent: none, and the upload has no measure run. */
  pageMeasures?: readonly PageMeasureAssertion[] | undefined;
  /** PCV: also take one picture per measure visit after its steps (the dispatch's `browserEvidenceStatePictures`, sent only to a worker whose image takes them). Only with `pageMeasures`. */
  statePictures?: boolean | undefined;
  /** FX4 item 1: keep a state picture with the new picture alone (the dispatch's `browserEvidenceNewOnlyStates`: the broker said it accepts them). Absent: they are dropped before the upload, so a broker built before them takes the rest. */
  newOnlyStates?: boolean | undefined;
  /** Rung 3: the approved plan's signed-in checks with the verified app and its sign-in facts (a verification run's `browserEvidenceSignedIn`). Each requirement gets one row in the upload: the runner's verdicts, or the fixed reason it could not run. Absent: none. */
  signedIn?: SignedInDispatch | undefined;
  /** Rung 3: the host's signed-in runner (`signedInUnitRunnerOf`). Absent on a worker that has none: every signed-in requirement then keeps the row "worker cannot run" (never a silent skip). */
  signedInRunner?: SignedInUnitRunner | undefined;
  /**
   * Rung 3, the production runner: made for THIS run from what the run holds (its sandbox, runners, executor image and original-code provider), so the signed-in checks run in the same sandbox and executor as rung 2's pictures. `onFault` is
   * told a fault that must stop the task (the agent's files could not be put back, a stopped command not confirmed stopped): the run throws it once the units are over, as for the pictures. Used only when `signedInRunner` is absent.
   */
  signedInRunnerFor?: ((work: BrowserEvidenceWorkInput, onFault: (error: Error) => void) => SignedInUnitRunner) | undefined;
  /** The task's repositories (directory, id, and the commit the task started from) and the checked tree of each. */
  repositories: ReadonlyArray<{ repositoryId: string; directory: string; baseCommitSha?: string | undefined }>;
  candidateTrees: ReadonlyMap<string, string>;
  rootPath: string;
  /** The runners of the check round: the project's commands run through them. Only the task sandbox's are used (`kind` "sandbox"). */
  runners: Pick<CheckRunners, "kind" | "runProjectCommand" | "freshServices" | "sealedRound" | "endRound">;
  /** The task sandbox's container name; the capture container joins its network namespace. Absent (a devcontainer, the local shell): no browser evidence. */
  sandboxName: string | undefined;
  /**
   * CLEAN-PROOF-2: the container the runners' next command runs in, when it is not the task sandbox (a clean proof round's own, the original code's while `originalCode` runs). Asked at the start of each side; the capture joins it.
   * Absent: `sandboxName`.
   */
  sandboxNameNow?: (() => Promise<string | undefined>) | undefined;
  originalCode: (repositories: OriginalCodeRepository[]) => OriginalCode;
  /** The candidate's own side runs the project's app on the agent's files, which the app may write to (a lockfile, a generated file, a database): this puts them back, as `originalCode` does for the base side. Absent: no restore (tests with no repository on disk). */
  keepAgentTree?: AgentTreeKeeper | undefined;
  docker: Pick<DockerCli, "run" | "execBytes"> | undefined;
  /** `EXECUTOR_IMAGE` of the worker's environment. */
  executorImage: string | undefined;
  /** Slice 3: asks the broker for the project's saved sign-in (`browserEvidenceSignIn` of the callback sinks). Only called for a recipe with a sign-in, and only once a page was picked. Absent: such a recipe is not run. */
  signIn?: (() => Promise<BrowserEvidenceSignInAnswer>) | undefined;
  signal: AbortSignal;
  budgetMs: number;
  /** Test seams. */
  changedFilesOf?: ((repositories: BrowserEvidenceWorkInput["repositories"]) => Promise<string[] | undefined>) | undefined;
  seccompProfile?: (() => string) | undefined;
  newName?: (() => string) | undefined;
  now?: (() => number) | undefined;
}>;

const notRun = (reason: BrowserEvidenceNotRunReason): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 0, routes: [], notShown: [], moreNotShown: 0, notRun: reason });

/**
 * The repository the app lives in: the recipe's `repository` (a project repository name; the worker names a repository by it) when it has one, otherwise the workspace's one repository. Several repositories and no
 * `repository`, or a name that is none of the task's repositories, is none (never a guess among several).
 */
function chosenRepository(input: Pick<BrowserEvidenceWorkInput, "repositories" | "recipe">): BrowserEvidenceWorkInput["repositories"][number] | undefined {
  const named = input.recipe.repository;
  if (named !== undefined) return input.repositories.find((repository) => repository.repositoryId === named);
  const [only] = input.repositories;
  return input.repositories.length === 1 ? only : undefined;
}

/** The repository the app lives in (`chosenRepository`) and where the project's commands start: its directory relative to the workspace root, in the plain form a project command's `cwd` takes. Undefined when no repository is chosen, or its directory is not a plain folder below the root. */
export function appRepository(input: Pick<BrowserEvidenceWorkInput, "repositories" | "rootPath" | "recipe">): { repository: BrowserEvidenceWorkInput["repositories"][number]; cwd: string } | undefined {
  const repository = chosenRepository(input);
  if (repository === undefined) return undefined;
  const path = relative(input.rootPath, repository.directory);
  return path !== "" && ProjectCommandSchema.shape.cwd.safeParse(path).success ? { repository, cwd: path } : undefined;
}

/** The changed files of every repository, from its start commit to its checked tree (names only, bounded by the picker). Undefined when any cannot be read, so the pick is "changes unreadable" and never from part of the change. */
async function changedFilesOfRepositories(repositories: BrowserEvidenceWorkInput["repositories"], trees: ReadonlyMap<string, string>): Promise<string[] | undefined> {
  const names: string[] = [];
  try {
    for (const repository of repositories) {
      const tree = trees.get(repository.repositoryId);
      if (repository.baseCommitSha === undefined || tree === undefined) return undefined;
      for (const change of await candidateChanges({ directory: repository.directory, baseCommitSha: repository.baseCommitSha, treeSha: tree })) names.push(change.path);
    }
    return names;
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    return undefined;
  }
}

/** Whether anything listens on the port in the sandbox's own loopback: the same probe command runs in the sandbox, so a stale app of the other side can never be photographed as this one. */
export const PROBE_SCRIPT = "const n=require('net');const s=n.connect({host:'127.0.0.1',port:Number(process.argv[1])});s.once('connect',()=>process.exit(1));s.once('error',()=>process.exit(0));setTimeout(()=>process.exit(2),2000)";

/**
 * Takes the before and after screenshots of the changed pages. Never throws, except for the faults that must stop the task (the agent's files could not be put back, or a stopped command could not be confirmed stopped).
 * A run that cannot start says why with a fixed reason (a `notRun` result), and the broker's pack and the pull request say "Not run: ..." from it.
 */
export async function collectBrowserEvidence(input: BrowserEvidenceWorkInput): Promise<BrowserEvidenceCaptured> {
  try {
    const { docker, sandboxName, executorImage } = input;
    // The one place the app may run is the task sandbox, and the one place Chromium may run is the executor image sharing its network. Anything missing is a run that does not happen.
    if (input.runners.kind !== "sandbox" || sandboxName === undefined || !CONTAINER_NAME.test(sandboxName) || docker?.execBytes === undefined || executorImage === undefined || !IMAGE_REFERENCE.test(executorImage)) return notRun("capture_failed");
    let seccompProfile: string;
    try { seccompProfile = (input.seccompProfile ?? verifyExecutorSeccompProfile)(); } catch { return notRun("capture_failed"); }
    // The app lives in ONE repository: the recipe's `repository`, or (no name) the workspace's only one. Several repositories and no name, or a name that is none of them, is a run that does not happen (never a guess among several).
    const app = appRepository(input);
    if (app === undefined) return notRun("capture_failed");
    const { cwd } = app;
    // The pages' globs are written relative to that repository, so only ITS changed files are matched: a file of another repository can never match them by its look-alike path, and a change there picks no page.
    const scoped = [app.repository];
    const files = await (input.changedFilesOf?.(scoped) ?? changedFilesOfRepositories(scoped, input.candidateTrees));
    // Rung 2: the plan's page checks, for a recipe with no sign-in only (signed-out pages). Their pages are always visited; a pick of no changed page does not skip the run when assertions are asked.
    const checked = pageChecksRun(input, pickChangedRoutes({ changedFiles: files, recipe: input.recipe }));
    const { assertions } = checked;
    // BV5: the measure checks' pages join the run's pages the same way (first, within the route cap); a check whose page did not fit is left out of the run and reads "couldn't check".
    const { picked, measures } = measuresRun(input.pageMeasures, checked.picked);
    if (picked.status === "not_run") return notRun(picked.reason);
    const originalRepositories = input.repositories.map((repository) => ({ directory: repository.directory, commit: repository.baseCommitSha ?? "" }));
    if (originalRepositories.some((repository) => !/^[a-f0-9]{40,64}$/u.test(repository.commit))) return notRun("capture_failed");
    // A recipe with a sign-in needs the saved values: asked for only now (a page was picked, a sandbox and an executor exist), held in memory for this run, and never written anywhere. No saved sign-in, or no way to ask, is a run that
    // does not happen: a signed-out page photographed as the signed-in one would be a false picture.
    let signIn: BrowserEvidenceSignInValues | undefined;
    if (input.recipe.signIn !== undefined) {
      let answer: BrowserEvidenceSignInAnswer | undefined;
      try { answer = await input.signIn?.(); } catch { answer = undefined; }
      // Whatever the callback gave is read again here: only exactly an answer (the values of a valid sign-in, or `not_set`) is used.
      const checked = BrowserEvidenceSignInAnswerSchema.safeParse(answer);
      if (!checked.success) return notRun("capture_failed");
      if (checked.data.status === "not_set") return notRun("sign_in_not_set");
      signIn = checked.data.values;
    }
    const base = input.originalCode(originalRepositories);
    const video = browserEvidenceVideoWanted(input.recipe);
    const now = input.now ?? Date.now;
    const runMs = Math.max(1, Math.min(input.budgetMs, BROWSER_EVIDENCE_RUN_MS));
    // One side at a time, and the next side starts only when the one before it is over (its files put back, its app gone), whatever the runner's own race said about it.
    let pending: Promise<unknown> = Promise.resolve();
    let fault: Error | undefined;
    const side = (which: BrowserEvidenceSide, routes: readonly string[], timeoutMs: number): Promise<Map<string, BrowserEvidenceCaptureAnswer> | "app_did_not_start" | "time_limit" | "sign_in_failed"> => {
      // The base code gets half of what is left (the candidate's side the rest), so the first side can never use the second one's time.
      const budget = which === "before" ? Math.floor(timeoutMs / 2) : timeoutMs;
      // Slice 4: only the candidate's side records, and only for a recipe that parses whole with `video` (fixture data only, no sign-in).
      // CLEAN-PROOF-2: in a clean proof round the app runs in the round's own container for the side being shown (the original code's while its phase runs), so the capture joins THAT container, asked when the side starts.
      // BV5: the change's side plants the base side's first reads in its canary (the base side ran first, in another container).
      const measureBase = baseReadsFor(which, answers.get("before"));
      const work = async () => runSideForEvidence({ ...input, docker: docker as Required<Pick<DockerCli, "run" | "execBytes">>, sandboxName: await sideSandboxName(input, sandboxName), executorImage, seccompPath: seccompProfile, cwd, routes, timeoutMs: budget, now, signInValues: signIn, video: which === "after" && video, assertions, measures, side: which, measureBase, statePictures: statesAsked(input.statePictures, measures) });
      // The base code is shown while the app starts and the pages are taken, and the agent's files are put back exactly before this returns.
      // The runner counts a driver that throws as a page that did not load, so a fault that must stop the task is kept here and thrown again once the run is over; nothing starts after it.
      const run = pending.then(() => { if (fault !== undefined) throw fault; return which === "before" ? base.run(work) : keepingCandidateFiles(input, work); }).catch((error: unknown) => { if (isWorkspaceUnsafe(error)) fault ??= error as Error; throw error; });
      pending = run.then(() => undefined, () => undefined);
      return run;
    };
    const answers = new Map<BrowserEvidenceSide, Map<string, BrowserEvidenceCaptureAnswer> | "app_did_not_start" | "time_limit" | "sign_in_failed">();
    const driver: BrowserEvidenceDriver = {
      async startApp(which, options) {
        const result = await side(which, picked.routes, options.timeoutMs);
        if (typeof result === "string") return result;
        answers.set(which, result);
        return "ready";
      },
      async capture(which, route) {
        const held = answers.get(which);
        const answer = held instanceof Map ? held.get(route) : undefined;
        return answer ?? { ok: false, reason: "capture_failed" };
      },
      async stopApp() { /* each side stops its own app before it answers */ },
    };
    const captured = await runBrowserEvidence({
      isolation: "sandbox", routes: picked.routes, notShown: picked.notShown, moreNotShown: picked.moreNotShown, maskSelectors: recipeMaskSelectors(input.recipe), driver, ...(video ? { video: true } : {}), ...assertionsField(assertions), ...measuresRunField(measures), ...statesRunField(input.statePictures, measures, input.newOnlyStates),
      // Defence in depth: a picture whose bytes carry either saved value is dropped (a JPEG is compressed pixels, so this rarely sees one; the page's own masks are the defence).
      ...(signIn === undefined ? {} : { redactor: { contains: (bytes: Uint8Array) => [signIn.username, signIn.password].some((value) => Buffer.from(bytes).includes(Buffer.from(value, "utf8"))) } }),
      limits: { runMs }, now,
    });
    await pending;
    if (fault !== undefined) throw fault;
    return captured;
  } catch (error) {
    // The one fault that must stop the task: the agent's files are not back, or a stopped command is not confirmed stopped.
    if (isWorkspaceUnsafe(error)) throw error;
    return notRun("capture_failed");
  }
}

/** Why a look at one page gave no picture: fixed words for the model (nothing of the app's own output is passed on). */
export type LookAtPageResult =
  | { ok: true; jpeg: Uint8Array; consoleErrors: number }
  | { ok: false; reason: "unavailable" | "app_did_not_start" | "port_in_use" | "time_limit" | "page_did_not_load" };

export type LookAtPageInput = Readonly<{
  recipe: BrowserEvidenceRecipe;
  /** The task's repositories: the one repository's directory is where the app's command starts (a workspace of several repositories is not looked at). */
  repositories: BrowserEvidenceWorkInput["repositories"];
  rootPath: string;
  runners: BrowserEvidenceWorkInput["runners"];
  sandboxName: string | undefined;
  docker: BrowserEvidenceWorkInput["docker"];
  executorImage: string | undefined;
  signal: AbortSignal;
  /** What is left of the time this look may take; the capture's own run limit also holds. */
  budgetMs: number;
  /** One page: a path on the app's own origin (`isBrowserEvidenceRoute`). */
  route: string;
  seccompProfile?: (() => string) | undefined;
  newName?: (() => string) | undefined;
  now?: (() => number) | undefined;
}>;

/** The executor's seccomp profile, verified; undefined when it cannot be (no look is taken then). */
function seccompProfileOf(input: Pick<LookAtPageInput, "seccompProfile">): string | undefined {
  try { return (input.seccompProfile ?? verifyExecutorSeccompProfile)(); } catch { return undefined; }
}

/** The check every picture of the evidence meets: a JPEG within the cap. */
const isJpegWithinCap = (bytes: Uint8Array): boolean => bytes.byteLength > 0 && bytes.byteLength <= BROWSER_EVIDENCE_SCREENSHOT_MAX_BYTES && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/** Where and for what a look can run: the task sandbox, an executor image, a recipe without a sign-in or a video, and a path on the app's own origin. */
function lookCanRun(input: LookAtPageInput): boolean {
  return input.runners.kind === "sandbox" && input.sandboxName !== undefined && CONTAINER_NAME.test(input.sandboxName) && input.executorImage !== undefined && IMAGE_REFERENCE.test(input.executorImage)
    && input.recipe.signIn === undefined && !browserEvidenceVideoWanted(input.recipe) && isBrowserEvidenceRoute(input.route);
}

/**
 * TE-H1, the coding agent's own look at a page: starts the project's app from the recipe in the task sandbox, takes ONE picture of `route` on the code the workspace holds NOW (no base code is shown, nothing is uploaded), and stops
 * the app. It is the same run as one side of `collectBrowserEvidence` (`runSide`): the app only in the sandbox, Chromium only in the executor image sharing the sandbox's network and nothing else, the recipe's masks (and the default
 * masks) painted over before the picture leaves the container, the run's byte and time limits. A recipe with a sign-in or a video, a repository that is none (several repositories and the recipe names none, or a name that is none of them), or a missing sandbox or executor is "unavailable". Never throws, except
 * for the fault that must stop the task (a command that was stopped could not be confirmed stopped).
 */
export async function lookAtPage(input: LookAtPageInput): Promise<LookAtPageResult> {
  try {
    const { docker, sandboxName, executorImage } = input;
    if (!lookCanRun(input) || sandboxName === undefined || executorImage === undefined || docker?.execBytes === undefined) return { ok: false, reason: "unavailable" };
    const seccompProfile = seccompProfileOf(input);
    const cwd = appRepository(input)?.cwd;
    if (seccompProfile === undefined || cwd === undefined) return { ok: false, reason: "unavailable" };
    const now = input.now ?? Date.now;
    const timeoutMs = Math.min(input.budgetMs, BROWSER_EVIDENCE_RUN_MS);
    if (timeoutMs < CLEANUP_RESERVE_MS + START_MARGIN_MS + 1_000) return { ok: false, reason: "time_limit" };
    const answer = await runSide({ recipe: input.recipe, signal: input.signal, runners: input.runners, ...(input.newName === undefined ? {} : { newName: input.newName }), docker: docker as Required<Pick<DockerCli, "run" | "execBytes">>, sandboxName, executorImage,
      seccompPath: seccompProfile, cwd, routes: [input.route], timeoutMs, now, signInValues: undefined, video: false });
    if (typeof answer === "string") return { ok: false, reason: lookReasonOf(answer) };
    const shot = answer.get(input.route);
    return shot !== undefined && shot.ok && isJpegWithinCap(shot.bytes) ? { ok: true, jpeg: shot.bytes, consoleErrors: shot.consoleErrors } : { ok: false, reason: "page_did_not_load" };
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    return { ok: false, reason: "unavailable" };
  }
}

/** What a capture line says about the page's recording: the bytes (base64 in the line, checked again by the runner), or the fixed reason there are none. */
function videoOf(shot: { videoBase64?: string | undefined; videoNotKept?: "over_size_cap" | "withheld" | "not_recorded" | "not_stored" | undefined }): { video?: Uint8Array; videoNotKept?: "over_size_cap" | "withheld" | "not_recorded" } {
  if (shot.videoBase64 !== undefined) return { video: new Uint8Array(Buffer.from(shot.videoBase64, "base64")) };
  return shot.videoNotKept === "over_size_cap" || shot.videoNotKept === "withheld" ? { videoNotKept: shot.videoNotKept } : shot.videoNotKept === undefined ? {} : { videoNotKept: "not_recorded" };
}

type SideInput = Pick<BrowserEvidenceWorkInput, "recipe" | "signal" | "runners" | "newName"> & { docker: Required<Pick<DockerCli, "run" | "execBytes">>; sandboxName: string; executorImage: string; seccompPath: string; cwd: string; routes: readonly string[]; timeoutMs: number; now: () => number; signInValues: BrowserEvidenceSignInValues | undefined; video: boolean; /** Rung 2: the page assertions of this run (none with a sign-in). */ assertions?: readonly PageAssertion[];
  /** BV5: the measure checks of this run, the side this is, and (the change's side) the base side's first reads. */ measures?: readonly PageMeasureAssertion[]; side?: BrowserEvidenceSide; measureBase?: ReadonlyMap<string, PageMeasuredValue>; /** PCV: take the state pictures (only with measures). */ statePictures?: boolean };

/** BV5: the base side's first measure reads, for the change's side only (the base side has none to plant). */
function baseReadsFor(which: BrowserEvidenceSide, before: Map<string, BrowserEvidenceCaptureAnswer> | string | undefined): Map<string, PageMeasuredValue> {
  return which === "after" && before instanceof Map ? firstMeasureReads(before) : new Map<string, PageMeasuredValue>();
}

/** `runSide` for the evidence: `port_in_use` is a look's own reason; for the evidence it is an app that did not start. */
async function runSideForEvidence(input: SideInput): Promise<Exclude<Awaited<ReturnType<typeof runSide>>, "port_in_use">> {
  const answer = await runSide(input);
  return answer === "port_in_use" ? "app_did_not_start" : answer;
}

/** The candidate's side runs on the agent's own files: whatever the app writes there is undone before the next step reads the tree (the base side's swap does this for itself). */
export function keepingCandidateFiles<T>(input: Pick<BrowserEvidenceWorkInput, "keepAgentTree" | "repositories">, work: () => Promise<T>): Promise<T> {
  return input.keepAgentTree === undefined ? work() : input.keepAgentTree(input.repositories.map((repository) => repository.directory), work);
}

/** The reason a look gives for a side that did not answer: its time limit and a taken port are its own; everything else is an app that did not start. */
const lookReasonOf = (answer: "app_did_not_start" | "port_in_use" | "time_limit" | "sign_in_failed"): "app_did_not_start" | "port_in_use" | "time_limit" => (answer === "time_limit" || answer === "port_in_use" ? answer : "app_did_not_start");

/**
 * The script that starts the app on one side: the recipe's start command, with the repository's declared seed step in front when its package.json declares one (`seedPreludeOfManifest`, the one reading Get ready's app start uses too).
 * The manifest is read in the sandbox the app runs in, from the side's own checkout. Anything that cannot be read is no seed: the start command alone, as before.
 */
export async function seededStartScript(input: Pick<SideInput, "runners" | "cwd" | "signal">, startCommand: string): Promise<string> {
  try {
    const manifest = await input.runners.runProjectCommand(ProjectCommandSchema.parse({ cwd: input.cwd, executable: "cat", args: ["package.json"], timeoutSeconds: 10 }), AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]));
    const prelude = manifest.exitCode === 0 && !manifest.timedOut && manifest.stdout.length <= 262_144 ? seedPreludeOfManifest(manifest.stdout) : undefined;
    return prelude === undefined ? startCommand : `${prelude}\n${startCommand}`;
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    return startCommand;
  }
}

/** One side: start the app in the sandbox, take every page in one capture container, stop the app. Everything the app and the container leave behind is removed before this returns. */
async function runSide(input: SideInput): Promise<Map<string, BrowserEvidenceCaptureAnswer> | "app_did_not_start" | "port_in_use" | "time_limit" | "sign_in_failed"> {
  const { recipe, signal } = input;
  const deadline = input.now() + input.timeoutMs;
  const left = () => Math.max(0, deadline - input.now());
  const portFree = async (): Promise<boolean> => {
    const probe = AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]);
    try {
      const result = await input.runners.runProjectCommand(ProjectCommandSchema.parse({ cwd: input.cwd, executable: "node", args: ["-e", PROBE_SCRIPT, String(recipe.port)], timeoutSeconds: Math.ceil(PROBE_MS / 1000) }), probe);
      return result.exitCode === 0 && !result.timedOut;
    } catch (error) {
      if (isWorkspaceUnsafe(error)) throw error;
      return false;
    }
  };
  // Nothing may already answer on the port: it would be photographed as this code's app.
  if (!(await portFree())) return "port_in_use";
  // The seed step the repository declares (the same reading and the same lines as Get ready's app start) runs first, in the same script, and leaves the accounts file and data folder for the app. A seed that fails ends the script: the app is "did not start".
  const startScript = await seededStartScript(input, recipe.startCommand);
  let command;
  try {
    command = ProjectCommandSchema.parse({ cwd: input.cwd, executable: "/bin/sh", args: ["-c", startScript], timeoutSeconds: Math.max(1, Math.ceil(left() / 1000) + 5), env: { PORT: String(recipe.port) } });
  } catch { return "app_did_not_start"; }
  const stopApp = new AbortController();
  // The app is one long command of the sandbox's runners, ended by aborting it (the runners stop its whole process group). It ending by itself before the pages are taken is an app that did not stay up.
  // `ended` is set the moment the app's command ends, whatever the reason: an app that is gone (it could not bind the port, it crashed) is not what answered the capture, whatever answered it.
  let ended = false;
  const appRun = input.runners.runProjectCommand(command, AbortSignal.any([signal, stopApp.signal])).then(() => { ended = true; return "ended" as const; }, (error: unknown) => { ended = true; if (isWorkspaceUnsafe(error)) throw error; return "ended" as const; });
  appRun.catch(() => undefined);
  const name = input.newName?.() ?? `rovara-be-${randomBytes(6).toString("hex")}`;
  let answer: Map<string, BrowserEvidenceCaptureAnswer> | "app_did_not_start" | "time_limit" | "sign_in_failed";
  let fault: Error | undefined;
  try {
    // The capture's own time: what is left less the clean-up and the container's start. Too little left is the run's time limit, not a shorter try.
    const captureMs = left() - CLEANUP_RESERVE_MS - START_MARGIN_MS;
    if (captureMs < 1_000) { answer = "time_limit"; return answer; }
    const signInPlan = recipe.signIn === undefined ? undefined : { path: recipe.signIn.path, usernameSelector: recipe.signIn.usernameSelector, passwordSelector: recipe.signIn.passwordSelector, submitSelector: recipe.signIn.submitSelector,
      ...(recipe.signIn.successPath === undefined ? {} : { successPath: recipe.signIn.successPath }), ...(recipe.signIn.successSelector === undefined ? {} : { successSelector: recipe.signIn.successSelector }) };
    // (A recipe with a sign-in is never run without its values: `collectBrowserEvidence` refuses it first, and the capture program refuses a plan with a sign-in and no values.)
    const plan = encodeBrowserEvidenceExecutorPlan({ port: recipe.port, ...(recipe.readyPath === undefined ? {} : { readyPath: recipe.readyPath }), ...(signInPlan === undefined ? {} : { signIn: signInPlan }), routes: [...input.routes], maskSelectors: recipeMaskSelectors(recipe),
      ...assertionsField(input.assertions), runMs: Math.min(120_000, captureMs), pageMs: 15_000, ...(input.video ? { video: true as const } : {}), ...measuresPlanField(input.measures, input.side, input.measureBase), ...statesPlanField(input.statePictures, input.measures) });
    const args = browserEvidenceExecutorArgs({ image: input.executorImage, sandbox: input.sandboxName, name, seccompProfile: input.seccompPath, plan, withSignIn: signInPlan !== undefined });
    const run = await input.docker.execBytes(args, { signal, timeoutMs: captureMs + START_MARGIN_MS, maxStdoutBytes: browserEvidenceExecutorOutputMax({ video: input.video, statePictures: statesAsked(input.statePictures, input.measures) }),
      ...(input.signInValues === undefined || signInPlan === undefined ? {} : { env: { [BROWSER_EVIDENCE_SIGN_IN_ENV]: encodeBrowserEvidenceSignInEnv(input.signInValues) } }) });
    const parsed = run.exitCode === 0 && run.tooLarge !== true && run.timedOut !== true && run.aborted !== true ? parseCaptureOutput(run.stdout, input.routes, { video: input.video, assertionIds: assertionIdsOf(input.assertions), measureIds: (input.measures ?? []).map((measure) => measure.id), statePictures: statesAsked(input.statePictures, input.measures) }) : undefined;
    // Pictures taken while the app we started was not running were taken of something else (a program that held the port first): no picture is kept.
    if (ended) answer = "app_did_not_start";
    else if (parsed === undefined) answer = run.timedOut === true ? "time_limit" : "app_did_not_start";
    else if (parsed.app !== "ready") answer = parsed.app;
    else {
      const picked = new Map<string, BrowserEvidenceCaptureAnswer>();
      for (const route of input.routes) {
        const shot = parsed.shots.get(route);
        // Rung 2: the verdicts of this page's assertions ride on its answer, whatever became of its picture.
        const verdicts = { ...verdictsOnPage(input.assertions, route, parsed.assertions), ...measuresOnPage(input.measures, route, parsed.measures), ...statesOnPage(route, parsed.states) };
        picked.set(route, shot === undefined ? { ok: false, reason: "capture_failed", ...verdicts }
          : shot.ok ? { ok: true, bytes: new Uint8Array(Buffer.from(shot.jpegBase64, "base64")), consoleErrors: shot.consoleErrors, ...traceField(shot.trace), ...videoOf(shot), ...verdicts } : { ok: false, reason: shot.reason, ...videoOf(shot), ...verdicts });
      }
      answer = picked;
    }
  } catch (error) {
    if (isWorkspaceUnsafe(error)) fault = error as Error;
    answer = "app_did_not_start";
  } finally {
    // The container is removed whatever happened (the docker CLI being killed does not stop it), then the app's group is stopped and its stop is awaited.
    await input.docker.run(["rm", "--force", name], { timeoutMs: STOP_MS }).catch(() => undefined);
    stopApp.abort();
    try { await appRun; } catch (error) { if (isWorkspaceUnsafe(error)) fault = error as Error; }
  }
  if (fault !== undefined) throw fault;
  // The port must be free again before the other side starts: an app that left its group would answer for the next code.
  if (!(await portFree())) return "app_did_not_start";
  return answer;
}

/**
 * The CHECKS run's hook (run-task.ts, only when the invocation carries `browserEvidence`): takes the pictures and hands them to the broker as one upload. Informational: a run that took none still uploads its fixed "Not run" reason, so
 * the pack and the pull request can say why; an upload the broker does not accept is only a progress line. Returns whether an upload was accepted. Never throws, except for the faults that must stop the task.
 */
export async function saveBrowserEvidence(input: BrowserEvidenceWorkInput & {
  sink: ((bytes: Uint8Array) => Promise<void>) | undefined;
  progress: (message: string) => Promise<void>;
  collect?: typeof collectBrowserEvidence;
}): Promise<boolean> {
  try {
    const collected = await (input.collect ?? collectBrowserEvidence)(input);
    const captured: BrowserEvidenceCaptured = { ...collected, ...(await signedInRowsOf(input)) };
    if (input.sink === undefined) return false;
    await input.sink(uploadOf(captured));
    const shown = captured.routes.filter((row) => row.status === "shown").length;
    const clips = captured.routes.filter((row) => row.video !== undefined).length;
    await input.progress(`${shown > 0 ? `Rovara took before and after screenshots of ${String(shown)} changed page${shown === 1 ? "" : "s"} (visual evidence only).` : "Rovara took no screenshots of the changed pages (see the evidence for why)."}${clips > 0 ? ` It kept a video of ${String(clips)} page${clips === 1 ? "" : "s"} that failed.` : ""}`).catch(() => undefined);
    return true;
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    await input.progress("Rovara could not keep the screenshots of the changed pages.").catch(() => undefined);
    return false;
  }
}

/**
 * Rung 3: the signed-in checks run after the pictures, each in its own run of the host's runner; their rows ride on the same upload (verdicts only). BVW2: the signed-in measure units run after the page units, by the same
 * runner; their rows ride on the same upload too (typed sides only). A fault that must stop the task is thrown after the runs.
 */
async function signedInRowsOf(input: BrowserEvidenceWorkInput): Promise<Pick<BrowserEvidenceCaptured, "signedIn" | "signedInMeasures">> {
  const dispatch = input.signedIn;
  if (dispatch === undefined) return {};
  let fault: Error | undefined;
  const runner = input.signedInRunner ?? input.signedInRunnerFor?.(input, (error) => { fault ??= error; });
  const signedIn = await runSignedInUnits({ dispatch, run: runner, signal: input.signal });
  const signedInMeasures = dispatch.measures === undefined || fault !== undefined ? [] : await runSignedInMeasureUnits({ dispatch, run: runner, signal: input.signal });
  if (fault !== undefined) throw fault;
  return { ...(dispatch.checks === undefined ? {} : { signedIn }), ...(signedInMeasures.length === 0 ? {} : { signedInMeasures }) };
}

/**
 * BVW2: the upload of a run. Should the signed-in measure rows make it larger than the upload allows (each row is bounded, the header is too), they are kept as "couldn't check" rows instead (`host_failed`), so the pictures, the
 * page checks and the other rows are never lost for them. Throws only what the upload itself refuses.
 */
function uploadOf(captured: BrowserEvidenceCaptured): Uint8Array {
  try { return encodeBrowserEvidenceUpload(captured); } catch (error) {
    if (captured.signedInMeasures === undefined) throw error;
    return encodeBrowserEvidenceUpload({ ...captured, signedInMeasures: captured.signedInMeasures.map((row) => ({ claimId: row.claimId, status: "not_run" as const, reason: "host_failed" })) });
  }
}

/** The container one side's capture joins: the runners' own when they name one (a clean proof round), else the task sandbox. A name that is not a container name is refused (the side's pages then do not load). */
async function sideSandboxName(input: Pick<BrowserEvidenceWorkInput, "sandboxNameNow">, sandboxName: string): Promise<string> {
  const name = input.sandboxNameNow === undefined ? sandboxName : await input.sandboxNameNow();
  if (name === undefined || !CONTAINER_NAME.test(name)) throw new Error("the clean round's container has no usable name");
  return name;
}
