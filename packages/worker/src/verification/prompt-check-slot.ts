// AI behaviour checks: the CHECKS run's slot (after the project's own checks, the evidence and the test proof, where the eval's slot is). One function, never throws, and returns the artifact to save (or nothing: nothing to say, no cost).
//   mode "run"    the approved plan carries prompt checks: the digest is recomputed (a payload that is not the plan's own is refused), the golden file the plan asked for is read from the change, the static detector reads the real diff for the
//                 evidence's "what changed in the model call" line, and the stage runs the cases on the old and the new code.
//   mode "detect" the plan had none (PROMPT-CHECKS-DESIGN-1213 3.2, the unplanned-change path): the static detector reads the real diff. Nothing found, nothing said and nothing spent. Something found: the project's OWN golden file of an earlier
//                 task (the base commit's `rovara/prompt-cases.jsonl`) supplies guard cases, run like any other when the project's AI source is connected; otherwise one honest line, "AI behaviour changed and the plan had no prompt checks: not checked".
import {
  PROMPT_CASES_FILE, promptCasesFileState, promptChecksDigestOf, readPromptCasesFile,
  type PromptCheck, type PromptChangeReport, type PromptChecksArtifact, type PromptChecksPayload, type PromptNotRunReason,
} from "@agentx/contracts";
import { candidateFile, createPromptCheckPorts, type PromptCheckHost } from "./prompt-check-binding.js";
import { runPromptChecks } from "./prompt-check-stage.js";
import { pinnedFreshRepository } from "./eval-plan-source.js";

export interface PromptChecksSlotInput {
  readonly payload: PromptChecksPayload;
  /** The CHECKS run's own status: the project's checks must have passed first. */
  readonly status: string;
  readonly candidateDigest: string;
  readonly host: PromptCheckHost | undefined;
  /** The static detector's report over the real diff (`candidatePromptChanges`), or undefined when it could not be read or an AI-related file changed (unknown). */
  readonly report: PromptChangeReport | undefined;
  readonly signal: AbortSignal;
  readonly stageMs?: number | undefined;
}

const kindsOf = (report: PromptChangeReport | undefined): PromptChecksArtifact["changes"] => (report === undefined || report.status !== "changes" ? undefined : [...new Set(report.items.map((item) => item.kind))]);

/** A golden file's cases as guards: what an earlier task established is behaviour that must survive now. */
const asGuards = (cases: readonly PromptCheck[]): PromptCheck[] => cases.map((check) => ({ ...check, role: "guards" as const, proves: [] }));

type SlotBase = Pick<PromptChecksArtifact, "schemaVersion" | "candidateDigest" | "pass">;
type SlotPin = ReturnType<typeof pinnedFreshRepository>;

const notRunArtifact = (base: SlotBase, reason: PromptNotRunReason, extra: Partial<PromptChecksArtifact> = {}): PromptChecksArtifact => ({ ...base, outcome: "not_run", notRunReason: reason, cases: [], usage: { calls: 0, costMicros: 0 }, ...extra });

/** The project's own golden file as of the base commit, read as guard cases; undefined when there is none, or it cannot be read. */
async function baseGoldenOf(pin: SlotPin, signal: AbortSignal): Promise<ReturnType<typeof readPromptCasesFile>> {
  const text = pin === undefined ? undefined : await candidateFile(pin.directory, pin.baseCommit, PROMPT_CASES_FILE, signal);
  return text === undefined ? undefined : readPromptCasesFile(text.toString("utf8"));
}

/** Mode "detect": the static detector's finding, run against the project's own guard cases when it has them and the AI source is connected; otherwise one honest line. */
async function detectUnplanned(input: PromptChecksSlotInput, base: SlotBase, pin: SlotPin, changes: PromptChecksArtifact["changes"]): Promise<PromptChecksArtifact | undefined> {
  const { payload } = input;
  // Nothing found with complete coverage: nothing to say. (An unreadable diff, or an AI-related file that changed, is "may have changed".)
  if (input.report?.status === "none_found") return undefined;
  const golden = await baseGoldenOf(pin, input.signal);
  const found = { ...base, ...(changes === undefined ? {} : { changes }) };
  if (golden === undefined || golden.runner === undefined || payload.access === undefined || input.status !== "verified") {
    return { ...found, outcome: "unplanned", unplanned: golden === undefined ? "no_guards" : "not_checked", cases: [], usage: { calls: 0, costMicros: 0 } };
  }
  const guards = asGuards(golden.cases);
  const checksDigest = promptChecksDigestOf(guards, golden.runner);
  const made = input.host === undefined ? undefined : createPromptCheckPorts({ host: input.host, payload, runner: golden.runner, pin, signal: input.signal });
  const artifact = await runPromptChecks({ checks: guards, checksDigest, candidateDigest: input.candidateDigest, pass: payload.pass, signal: input.signal, ports: typeof made === "string" || made === undefined ? undefined : made.ports, ...(typeof made === "string" ? { notRun: made } : {}), ...(payload.access === undefined ? {} : { runsOn: payload.access.runsOn }), ...(changes === undefined ? {} : { changes }), stageMs: input.stageMs });
  const { checksDigest: _own, ...rest } = artifact; void _own;
  return { ...rest, outcome: artifact.outcome === "done" ? "unplanned" : artifact.outcome, unplanned: artifact.outcome === "done" ? "guards_run" : "not_checked" };
}

/** Mode "run": the plan's own checks, refused unless they are the approved ones and the project's checks passed. */
async function runPlanned(input: PromptChecksSlotInput, base: SlotBase, pin: SlotPin, changes: PromptChecksArtifact["changes"]): Promise<PromptChecksArtifact> {
  const { payload } = input;
  const { checks, runner } = payload;
  if (checks === undefined || runner === undefined || payload.digest === undefined || promptChecksDigestOf(checks, runner) !== payload.digest) return notRunArtifact(base, "not_the_approved_checks");
  if (input.status !== "verified") return notRunArtifact(base, "checks_failed", { checksDigest: payload.digest });
  const golden = pin === undefined ? undefined : promptCasesFileState((await candidateFile(pin.directory, pin.candidateCommit, PROMPT_CASES_FILE, input.signal))?.toString("utf8"), checks, runner);
  const facts = { ...(golden === undefined ? {} : { goldenFile: golden }), ...(changes === undefined ? {} : { changes }), ...(payload.access === undefined ? {} : { runsOn: payload.access.runsOn }) };
  const { notRun, ports } = plannedPortsOf(input, runner, pin);
  return await runPromptChecks({
    checks, checksDigest: payload.digest, candidateDigest: input.candidateDigest, pass: payload.pass, ...(payload.only === undefined ? {} : { only: payload.only }),
    ...(notRun === undefined ? {} : { notRun }),
    signal: input.signal, ports, stageMs: input.stageMs, ...facts,
  });
}

/** The ports for the plan's checks, or why there are none: the broker's own reason first, then the one the ports gave, else not connected. */
function plannedPortsOf(input: PromptChecksSlotInput, runner: NonNullable<PromptChecksPayload["runner"]>, pin: SlotPin): { notRun?: PromptNotRunReason; ports: Extract<ReturnType<typeof createPromptCheckPorts>, object>["ports"] | undefined } {
  const reason = input.payload.notRun;
  const made = reason !== undefined || input.host === undefined ? undefined : createPromptCheckPorts({ host: input.host, payload: input.payload, runner, pin, signal: input.signal });
  const notRun = reason !== undefined ? reason : typeof made === "string" ? made : made === undefined ? "not_connected" as const : undefined;
  return { ...(notRun === undefined ? {} : { notRun }), ports: typeof made === "object" ? made.ports : undefined };
}

export async function runPromptChecksSlot(input: PromptChecksSlotInput): Promise<PromptChecksArtifact | undefined> {
  const { payload } = input;
  const base = { schemaVersion: 1 as const, candidateDigest: input.candidateDigest, pass: payload.pass };
  try {
    const pin = pinnedFreshRepository();
    const changes = kindsOf(input.report);
    return payload.mode === "detect" ? await detectUnplanned(input, base, pin, changes) : await runPlanned(input, base, pin, changes);
  } catch {
    return payload.mode === "run" ? notRunArtifact(base, "not_connected", payload.digest === undefined ? {} : { checksDigest: payload.digest }) : undefined;
  }
}
