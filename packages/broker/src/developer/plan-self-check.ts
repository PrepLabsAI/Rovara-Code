import { z } from "zod";
import { PLAN_DRY_RUN_CLASSES, PROPOSED_CHECKS_LIMIT_ADVICE, PlanQualityFindingSchema, StoredChecksSchema, type PlanDocument, type PlanDryRunClass, type PlanQualityFinding } from "@agentx/contracts";
import { plainLine } from "../core/decisions/text.js";
import type { PlanDryRunOutcome } from "./plan-dry-run-results.js";
import { notTriedOf, type PlanNotTriedClass } from "./plan-check-tried.js";
import { planDryRunWarnings } from "./plan-dry-run-results.js";

/**
 * Plan self-check wiring (the pure half): what the broker keeps of a plan's quality check, when it asks the planner to
 * write the plan again, and what it says to the planner. Everything here is a function of a parsed plan, the findings
 * `planQualityFindings` gave, and a small budget record; nothing reads storage. Findings carry fixed codes and plan IDs
 * only, so a revision prompt built from them (plus the fixed text here) holds no model text but those IDs.
 */

/** The most automatic revisions of one document version: unreadable-answer retries and finding revisions share it (owner decision Q1). */
export const PLAN_AUTO_REVISIONS_MAX = 1;

const ARTIFACT_TYPES = ["requirements", "design", "plan"] as const;
export type PlanSelfCheckArtifactType = (typeof ARTIFACT_TYPES)[number];

/** The most findings kept from a revision (the revision prompt names this many). */
const PLAN_REVISION_FINDINGS_MAX = 8;

/** Kept on the task record: which document version the automatic revision budget is for, and how much of it is spent. */
export const PlanSelfCheckStateSchema = z.object({
  artifactType: z.enum(ARTIFACT_TYPES),
  /** The version the planner is writing (the number of documents of that type already stored, plus one). */
  version: z.number().int().min(1).max(1_000),
  used: z.number().int().min(0).max(PLAN_AUTO_REVISIONS_MAX),
  /**
   * The workflow revision the planning run that asked for the automatic revision was RUNNING at (the revision its thread notice is keyed by). The revision is committed one revision on, and starting the planner
   * again commits one more, so the thread's "working on it" post of the later revisions is the same post as this one's. Absent: a record from before this existed.
   */
  runRevision: z.number().int().min(1).optional(),
  /** The findings the automatic revision was spent on (absent for an unreadable-answer retry, and on a record written before this existed); stored with the revised plan so the owner can see why it was sent back. */
  revised: z.array(PlanQualityFindingSchema).max(PLAN_REVISION_FINDINGS_MAX).optional(),
  /** The checks member of the plan the revision was asked for, as it was read (never lost: a revision whose checks cannot be read keeps these). Absent: that plan proposed no checks, or a record from before this existed. */
  lastReadable: StoredChecksSchema.optional(),
}).strict();
export type PlanSelfCheckState = z.infer<typeof PlanSelfCheckStateSchema>;

/** The checks kept beside the automatic revision of the version being written (`lastReadable`); none for a budget of another version, or when the earlier plan proposed none. */
export function planRevisionChecks(state: unknown, artifactType: PlanSelfCheckArtifactType, version: number): PlanSelfCheckState["lastReadable"] {
  const parsed = PlanSelfCheckStateSchema.safeParse(state);
  return parsed.success && parsed.data.artifactType === artifactType && parsed.data.version === version ? parsed.data.lastReadable : undefined;
}

/**
 * PLAN ROWS 1227: what the automatic revision of one document version was sent back for (the rows to tag "keep" by ID, the rows to move by ID and text), kept in its OWN attribute of the task (`planRowsSentBack`), never in the budget record above:
 * that record is strict, so a server that does not know a member of it would reject the whole budget (revisions read as 0, the kept checks lost). A server that does not know this attribute never reads it.
 */
export const PlanRowsSentBackSchema = z.object({
  artifactType: z.enum(ARTIFACT_TYPES),
  version: z.number().int().min(1).max(1_000),
  keepIds: z.array(z.string().min(1).max(60)).max(32),
  moved: z.array(z.object({ id: z.string().min(1).max(60), text: z.string().max(220) }).strict()).max(16),
}).strict();
export type PlanRowsSentBack = z.infer<typeof PlanRowsSentBackSchema>;

/** The rows the automatic revision of the version being written was sent back for (none for a record of another version, or one that cannot be read). */
export function planRowsSentBackOf(state: unknown, artifactType: PlanSelfCheckArtifactType, version: number): { keepIds: string[]; moved: Array<{ id: string; text: string }> } {
  const parsed = PlanRowsSentBackSchema.safeParse(state);
  return parsed.success && parsed.data.artifactType === artifactType && parsed.data.version === version ? { keepIds: [...parsed.data.keepIds], moved: parsed.data.moved.map((row) => ({ ...row })) } : { keepIds: [], moved: [] };
}

/** The automatic revisions already spent on the version being written. A budget for another version (or none) is unspent. */
export function planRevisionsUsed(state: unknown, artifactType: PlanSelfCheckArtifactType, version: number): number {
  const parsed = PlanSelfCheckStateSchema.safeParse(state);
  return parsed.success && parsed.data.artifactType === artifactType && parsed.data.version === version ? parsed.data.used : 0;
}

/** The revisions one planning run takes after its own: the automatic revision asked for, and the planner starting again. */
const PLAN_RUN_REVISIONS_MAX = 2;

/**
 * How many revisions the planning step at `revision` is past the run its thread notice is keyed by: the automatic revision of the document version being written is the same planning run, however many revisions it took
 * to commit and to start (two: the revision asked for, then its start). Falls back to the revisions spent for a record without `runRevision`. Zero when no automatic revision is spent on this version, or the step is a later run (a retry).
 */
export function planRunRevisionsPast(state: unknown, artifactType: PlanSelfCheckArtifactType, version: number, revision: number): number {
  const parsed = PlanSelfCheckStateSchema.safeParse(state);
  if (!parsed.success || parsed.data.artifactType !== artifactType || parsed.data.version !== version || parsed.data.used === 0) return 0;
  const { runRevision, used } = parsed.data;
  if (runRevision === undefined) return used;
  // Only the revisions of the run itself (the one asked for, then its start) are the same run: a later revision of the same document version (Retry planning after the run stopped) is a new run, keyed by its own revision and said again.
  const past = revision - runRevision;
  return past >= 1 && past <= PLAN_RUN_REVISIONS_MAX ? past : 0;
}

export const PLAN_SELF_CHECK_NOTE_CODES = ["checks-not-tried", "grounding-not-checked", "grounding-undecided", "check-dropped", "checks-kept", "checks-cut"] as const;
/** The most notes a record holds. */
export const PLAN_SELF_CHECK_NOTES_MAX = 8;
const PlanSelfCheckNoteSchema = z.object({ code: z.enum(PLAN_SELF_CHECK_NOTE_CODES), ownerSentence: z.string().min(1).max(300) }).strict();
export type PlanSelfCheckNote = z.infer<typeof PlanSelfCheckNoteSchema>;

/** Why a document was stored without its checks having run: shown to the owner as "not checked", never as "no problems". */
export const PLAN_SELF_CHECK_SKIP_REASONS = ["disabled", "not-a-coding-plan", "checks-not-read", "rules-failed"] as const;
export type PlanSelfCheckSkipReason = (typeof PLAN_SELF_CHECK_SKIP_REASONS)[number];

/**
 * What is stored beside every document the planner's answer became (never inside it, so the digest the owner's approval binds does not move).
 * Object key: `planSelfCheckKey(prefix)`, i.e. the document's own object key with `.json` replaced by `.quality.json`.
 * `status: "checked"`: the rules ran; `findings` (possibly empty) and `notes` are the result. `status: "not-checked"`: they did not (`reason` says why);
 * `findings` and `notes` are empty and mean nothing. A document with no such object at all (stored before this existed, or the write failed) is also "not checked".
 */
export const PlanSelfCheckRecordSchema = z.object({
  schemaVersion: z.literal(1),
  status: z.enum(["checked", "not-checked"]),
  reason: z.enum(PLAN_SELF_CHECK_SKIP_REASONS).optional(),
  artifactId: z.string().min(1).max(200),
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  checkedAt: z.string().min(1).max(40),
  findings: z.array(PlanQualityFindingSchema).max(64),
  notes: z.array(PlanSelfCheckNoteSchema).max(PLAN_SELF_CHECK_NOTES_MAX),
  /** Automatic revisions spent on this document version before this plan was shown. */
  autoRevisions: z.number().int().min(0).max(PLAN_AUTO_REVISIONS_MAX),
  /** The findings that made Rovara send the planner's earlier answer back once, unseen, before this plan was written; absent when the plan is the first answer or the retry was for an unreadable answer. */
  revisedFor: z.array(PlanQualityFindingSchema).max(PLAN_REVISION_FINDINGS_MAX).optional(),
  /** What the worker's dry run found for each proposed check on the unchanged code (a fixed class, never output or a duration); absent when nothing was tried. */
  tried: z.array(z.object({ checkId: z.string().min(1).max(64), class: z.enum(PLAN_DRY_RUN_CLASSES) }).strict()).max(16).optional(),
}).strict();

/** What a reader says when a document has no usable record: never "no problems". */
export const NOT_CHECKED_SENTENCE = "Not checked by Rovara's plan check.";

/** What the owner sees of a stored record: whether the rules ran, the fixed sentences to show (most serious first), and what the dry run found per check. */
export interface PlanSelfCheckView {
  checked: boolean;
  sentences: string[];
  /** Only the classes that say something about the check's result on the unchanged code; `not-run` and `not-checked` are in `notTried`. */
  tried: Readonly<Record<string, Extract<PlanDryRunClass, "passed" | "failed" | "broken">>>;
  /** The checks the dry run did not try, with the fixed class (`not-checked`: needs tools the sandbox does not run; `not-run`: out of time or could not start). */
  notTried: Readonly<Record<string, PlanNotTriedClass>>;
  /** The fixed sentences of the findings that made Rovara send the planner's first answer back before showing this plan; present only when it did. */
  revisedFor?: string[];
  /** How many checks the code contradicted: a check that could not run on the unchanged code, or that gave the other result than the plan said it would (`planContradictionCount`). Absent: none, or not checked. */
  contradicted?: number;
}

/** The finding codes that say the plan's own statements about the unchanged code are wrong (a person is told to look before approving; the planner has already had its one revision). */
const CONTRADICTION_CODES = new Set<PlanQualityFinding["code"]>(["check-broken-on-base", "check-base-mismatch", "scenario-base-mismatch"]);

/** The checks and scenarios the unchanged code contradicted, from a record's findings. */
export function planContradictionCount(findings: readonly PlanQualityFinding[]): number {
  return findings.filter((finding) => CONTRADICTION_CODES.has(finding.code)).reduce((sum, finding) => sum + Math.max(1, (finding.checkIds ?? finding.scenarioIds ?? []).length), 0);
}

/** For a document the plan check never judges (requirements, a design): nothing to say, and not "not checked". */
export const SELF_CHECK_NOT_APPLICABLE: PlanSelfCheckView = Object.freeze({ checked: true, sentences: [], tried: Object.freeze({}), notTried: Object.freeze({}) });

const NOT_CHECKED_VIEW = (): PlanSelfCheckView => ({ checked: false, sentences: [NOT_CHECKED_SENTENCE], tried: {}, notTried: {} });
/** The most a record may be: well over any real one (64 findings of a few hundred characters). */
const SELF_CHECK_RECORD_MAX_CHARS = 64 * 1024;

/**
 * T4's reader rules for T5's record. No text, unparsable text, a record that is not this document's (its digest differs from the workflow artifact's) and a
 * `not-checked` record all read as "not checked". A checked record gives each finding's and note's fixed sentence, the ones only a person can settle first.
 */
export function readPlanSelfCheck(raw: string | undefined, artifactSha256: string): PlanSelfCheckView {
  if (raw === undefined || raw.length === 0 || raw.length > SELF_CHECK_RECORD_MAX_CHARS) return NOT_CHECKED_VIEW();
  let parsed: ReturnType<typeof PlanSelfCheckRecordSchema.safeParse>;
  try { parsed = PlanSelfCheckRecordSchema.safeParse(JSON.parse(raw)); } catch { return NOT_CHECKED_VIEW(); }
  if (!parsed.success || parsed.data.artifactSha256 !== artifactSha256 || parsed.data.status !== "checked") return NOT_CHECKED_VIEW();
  const { findings, notes, tried, revisedFor } = parsed.data;
  const sentences = [...findings.filter((finding) => !finding.revisable), ...findings.filter((finding) => finding.revisable)].map((finding) => finding.ownerSentence)
    .concat(notes.map((note) => note.ownerSentence));
  return {
    checked: true, sentences: [...new Set(sentences)],
    tried: Object.fromEntries((tried ?? []).flatMap((entry) => (entry.class === "passed" || entry.class === "failed" || entry.class === "broken" ? [[entry.checkId, entry.class] as const] : []))),
    notTried: notTriedOf(tried ?? []),
    ...(revisedFor === undefined || revisedFor.length === 0 ? {} : { revisedFor: [...new Set(revisedFor.map((finding) => finding.ownerSentence))] }),
    ...(planContradictionCount(findings) === 0 ? {} : { contradicted: planContradictionCount(findings) }),
  };
}

/** The record's own object key, from the document's: `.json` becomes `.quality.json`. Undefined for a document that is not stored as `.json`. */
export function planSelfCheckKeyOf(objectKey: string): string | undefined {
  return objectKey.endsWith(".json") && !objectKey.endsWith(".quality.json") ? planSelfCheckKey(objectKey.slice(0, -".json".length)) : undefined;
}

/** Reads the record beside a stored document; a record that cannot be found, read or trusted is "not checked". */
export async function loadPlanSelfCheck(read: (objectKey: string) => Promise<string | undefined>, artifact: { objectKey: string; sha256: string }): Promise<PlanSelfCheckView> {
  const key = planSelfCheckKeyOf(artifact.objectKey);
  if (key === undefined) return NOT_CHECKED_VIEW();
  try { return readPlanSelfCheck(await read(key), artifact.sha256); } catch { return NOT_CHECKED_VIEW(); }
}

/** The object key of a plan document's self-check record, given the document's own key prefix. */
export const planSelfCheckKey = (documentPrefix: string): string => `${documentPrefix}.quality.json`;

/**
 * The notes for what the self-check could not do, from the dry run's outcome (`readPlanDryRunOutcome`): the proposed checks were not tried on the unchanged code, or some of
 * them were not. The sentences are T6's fixed ones; nothing the worker or a command said is kept.
 */
export function selfCheckNotes(outcome: PlanDryRunOutcome): PlanSelfCheckNote[] {
  return planDryRunWarnings(outcome).map((ownerSentence) => ({ code: "checks-not-tried" as const, ownerSentence }));
}

/** Findings that only a planner told about the new plan members (`scenarioProves`, `expectOnBase`) can fix. */
const NEEDS_NEW_MEMBERS = new Set<PlanQualityFinding["code"]>(["claim-not-covered", "claim-static-only", "claim-one-off-only", "check-command-lint", "check-base-mismatch", "scenario-base-mismatch", "permission-server-claim-missing", "page-check-missing", "page-check-not-naming", "keep-claim-expects-fail", "prompt-check-missing", "sign-up-setup-missing", "sign-up-setup-invalid"]);

/**
 * The findings an automatic revision may be spent on. A finding whose fix names the new plan members (`scenarioProves`, `expectOnBase`,
 * built-in file checks) counts only for a run whose planner was asked for them (`planQualityAsked`, which delivery clears for an older
 * worker): its strict parser would reject a plan that followed the advice. Everything else revisable counts.
 */
export function autoRevisableFindings(findings: readonly PlanQualityFinding[], planQualityAsked: boolean): PlanQualityFinding[] {
  return findings.filter((finding) => finding.revisable && (planQualityAsked || !NEEDS_NEW_MEMBERS.has(finding.code)));
}

/** The most findings named in a revision prompt. */
const PROMPT_FINDINGS_MAX = PLAN_REVISION_FINDINGS_MAX;

/** What the planner is told when a plan that parsed is sent back for the findings: fixed text and plan IDs only. */
export function planRevisionPrompt(findings: readonly PlanQualityFinding[]): string {
  const lines = findings.slice(0, PROMPT_FINDINGS_MAX).map((finding) => `- ${finding.plannerLine}`);
  const more = findings.length > PROMPT_FINDINGS_MAX ? [`- and ${findings.length - PROMPT_FINDINGS_MAX} more problems of the same kinds`] : [];
  return [
    "Your last coding plan could be read, but Rovara checked it before showing it to the owner and found problems. The IDs below are from your plan:",
    ...lines, ...more,
    PROPOSED_CHECKS_LIMIT_ADVICE,
    "Fix each problem and return the complete coding plan again, ending with the same fenced block as before. Do not edit files.",
  ].join("\n");
}


/** The coding plan a task holds back while its must-not-change checks run on the current app (kept on the task row until the one finish clears it). */
export interface PlanGroundingHold {
  artifactId: string; artifactSha256: string; artifactCreatedAt: string; version: number; attempt: number;
  /** The planning run whose answer is held (its operation holds the exported unchanged code). */
  planOperationId: string;
  heldAt: string; deadlineAt: string;
}



/**
 * The finding codes that name a proposed check Rovara itself wrote so that it cannot work: lint refuses its command, or its dry run could not run it at all. A customer never has to judge these; Rovara fixes or drops the check.
 * A check that ran and did the other thing on the unchanged code than the plan predicted (`check-base-mismatch`) works: it stays, and the finding is told to the person (a working check is never dropped, G1206).
 */
const OWN_CHECK_FLAW_CODES = new Set<PlanQualityFinding["code"]>(["check-command-lint", "check-broken-on-base"]);

/** The ids of the proposed checks the findings flag as Rovara's own mistake, in plan order. */
export function flaggedOwnCheckIds(plan: PlanDocument, findings: readonly PlanQualityFinding[]): string[] {
  const flagged = new Set(findings.filter((finding) => OWN_CHECK_FLAW_CODES.has(finding.code)).flatMap((finding) => finding.checkIds ?? []));
  return (plan.checks?.proposed ?? []).map((check) => check.id).filter((id) => flagged.has(id));
}

/** Why Rovara left one of its own proposed checks out: its dry run could not run it on the unchanged code, lint refused its command, or it passed on the unchanged code although the plan said it should fail there. */
export type DroppedCheckWhy = "broken" | "lint" | "passes-before" | "reads-code";

const DROPPED_CHECK_WHY_WORDS: Record<DroppedCheckWhy, string> = {
  broken: "it could not run on the unchanged code",
  lint: "its command was not written so that it can run",
  "passes-before": "it passed on the unchanged code, so it can't show this change works",
  "reads-code": "it only read the text of a code file, which does not show the code works",
};

/** One line of plain words for a check Rovara dropped: its label (one line, cut) and the true reason it was left out. Never a command, a pattern or a quoting rule. */
export function droppedCheckSentence(label: string, uncovered: boolean, why: DroppedCheckWhy): string {
  const name = plainLine(label, 60);
  return `Rovara removed its own check "${name}": ${DROPPED_CHECK_WHY_WORDS[why]}.${uncovered ? " Part of the plan is now checked less than planned." : ""}`;
}

/**
 * The plan with the named proposed checks removed, with what they proved and predicted. A check Rovara wrote and then flagged (and could not fix in its one revision) must not reach the person's approval or the build, where it would fail correct work.
 * The remaining ids keep their numbers, so what the dry run said of them still matches.
 */
export function withoutChecks(plan: PlanDocument, ids: readonly string[]): { plan: PlanDocument; dropped: Array<{ id: string; label: string }> } {
  const checks = plan.checks;
  if (checks === undefined || ids.length === 0) return { plan, dropped: [] };
  const gone = new Set(ids);
  const dropped = checks.proposed.filter((check) => gone.has(check.id)).map((check) => ({ id: check.id, label: check.label }));
  const keep = <T,>(record: Record<string, T> | undefined): Record<string, T> | undefined => (record === undefined ? undefined : Object.fromEntries(Object.entries(record).filter(([id]) => !gone.has(id))));
  const { expectOnBase: _before, ...rest } = checks;
  void _before;
  const expectOnBase = keep(checks.expectOnBase);
  return { plan: { ...plan, checks: { ...rest, proposed: checks.proposed.filter((check) => !gone.has(check.id)), proves: keep(checks.proves) ?? {}, ...(expectOnBase === undefined || Object.keys(expectOnBase).length === 0 ? {} : { expectOnBase }) } }, dropped };
}
