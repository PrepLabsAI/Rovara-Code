// OP-FIX-DESCRIPTION 1227: what the text of a pull request's description was written FROM, and whether the proof reads differently now.
//
// The description was rewritten only for the events that were thought of: a kept review, an ended review, the end of a task (`changed-files.ts`). When the same stored evidence read differently with no such event (a new release's
// rules, a record that could be read again), the "Rovara" Check was repaired by the tracking pass and the text was left as it was: the task page said Proven and the description said "Not proven, 0 of 1".
//
// So the pull request's record keeps, with the text, the proof's READING that text was written from (`textFrom`), and the pass that holds a verified task (`alreadyVerified`) compares it with what the proof reads now, whatever moved
// it. A difference marks the text owed (the verified row's `descriptionPending`), and the existing bounded retry writes it. The reading is a small digest of what the Proof says of each requirement (proven, or its shown state), made
// by the one function (`proofReadingOf`) that the writer and the comparison both call over the same inputs, so they can only differ when the proof does.
//
// Two servers of different releases running side by side (a deploy) read the same evidence differently for a while. Each rewrite would then look like a difference to the other. What stops that is written beside `followDecision`.
import { createHash } from "node:crypto";
import { proofParts, type ProofContext } from "../proof/proof-section.js";
import type { ChangedFilesRead } from "../proof/pull-request-body.js";
import type { WorkflowSnapshot } from "@agentx/contracts";

/** The digest the pull request's record keeps of a text (the texts Rovara wrote, and the text a source says it is of). */
export const bodyDigestOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** What the proof reads, as far as a text can be greener or less green than it: `reading` is the digest of every requirement's reading, `ids` every requirement it reads, `proven` the ids of those the proof counts as proven. */
export type ProofReading = { reading: string; ids: string[]; proven: string[] };

/** What a text was written from: the reading, and `of`, the digest of the text itself (a text changed by a writer that kept no source reads as having none). */
export type TextSource = ProofReading & { of: string };

export const textSourceOf = (reading: ProofReading, body: string): TextSource => ({ of: bodyDigestOf(body), reading: reading.reading, ids: [...reading.ids], proven: [...reading.proven] });

/**
 * What the proof reads of the task's requirements for the description, from the same call the description's own Proof table is made by (`proofParts`): the state of each requirement (proven, or the state the record shows for it, its result and the reason code the rule gave),
 * not its sentence, so a change of wording alone is no difference. `undefined`: no reading can be made (the proof's reads were not made in time), so nothing is compared and nothing is written from it. No requirements: a reading of its own.
 */
export function proofReadingOf(workflow: WorkflowSnapshot, proof: ProofContext | undefined, files: ChangedFilesRead | undefined): ProofReading | undefined {
  const parts = proofParts(workflow, proof, files);
  if (parts?.stale === true) return undefined;
  const rows = (parts?.table.rows ?? []).map((row): [string, string] => [row.claimId, parts?.provenIds?.has(row.claimId) === true ? "proven" : `${parts?.reading?.get(row.claimId)?.state ?? "unread"}:${row.result}:${row.ruleVerdict?.reason ?? ""}`]);
  return { reading: createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 32), ids: rows.map(([id]) => id), proven: rows.filter(([, state]) => state === "proven").map(([id]) => id) };
}

/** What was marked for one pull request's text, kept on the verified row (`descriptionFollow`, by pull request number): the reading it was marked for, and when the last marks that are not a correction were made. */
export type FollowMark = { for: string; at: number[] };

/** The most marks, for a text that the proof now reads as greener, in `FOLLOW_WINDOW_MS`. */
export const FOLLOW_GREENER_MAX = 3;
export const FOLLOW_WINDOW_MS = 60 * 60_000;

/**
 * Whether a pull request's text is to be marked owed, from the text's recorded source and what the proof reads now (`reading`), and why not when not.
 *
 *  - `same`: the text was written from this reading. Nothing to do, and nothing asked of anyone.
 *  - `marked`: the text has a source, and this very reading was marked for it already (the bounded retry, `DESCRIPTION_TRIES_MAX`, is working on it, or gave up on it: a NEW reading is a new difference and gets fresh tries, this one does not).
 *  - `slowed`: the text would become greener than it is (it claims no requirement the proof no longer proves) and `FOLLOW_GREENER_MAX` marks of that kind were made in the last `FOLLOW_WINDOW_MS`.
 *
 * Side by side, a release that reads the evidence more strictly and one that reads it less strictly would take turns: each one's rewrite is a difference to the other. A text that claims what the proof no longer proves is always followed (a
 * text must never stay greener than the proof), and it is followed only after a text that was made greener, which is itself slowed; so the turns are at most `FOLLOW_GREENER_MAX` an hour, and end when the older release does. A text with no
 * source (written before this release, or by a release that keeps none) is marked once for each reading: it is not slowed, for the rewrite gives it one, and a release that keeps none never marks.
 */
export function followDecision(record: { body: string; textFrom?: TextSource | undefined }, reading: ProofReading, marked: FollowMark | undefined, nowMs: number, pending: boolean): { mark: true; greener: boolean } | { mark: false; why: "same" | "marked" | "slowed" } {
  const source = record.textFrom?.of === bodyDigestOf(record.body) ? record.textFrom : undefined;
  if (source?.reading === reading.reading) return { mark: false, why: "same" };
  // A source that is there (this release wrote the text), a mark for this very reading, and the text still owed (its number is in the row's `descriptionPending`, the retry is on it or gave up on it). A mark whose number was cleared since
  // (a pass that was cut, a settle that wrote nothing) says nothing of this text: it is looked at again. No source (an older release changed the text since) is owed a look, whatever was marked.
  if (source !== undefined && pending && marked?.for === reading.reading) return { mark: false, why: "marked" };
  if (source === undefined || claimsMoreThanProven(source, reading)) return { mark: true, greener: false };
  const recent = (marked?.at ?? []).filter((at) => nowMs - at < FOLLOW_WINDOW_MS);
  return recent.length >= FOLLOW_GREENER_MAX ? { mark: false, why: "slowed" } : { mark: true, greener: true };
}

/** Whether the text says more is proven than the proof reads now: a requirement it counted as proven that is not, one it never counted (added since) that is not proven, or one it counted as proven that is no longer there. A source that does not say which requirements it read says so too. */
function claimsMoreThanProven(source: TextSource, reading: ProofReading): boolean {
  const known = new Set<string>(source.ids ?? []);
  return source.ids === undefined || source.proven.some((id) => !reading.proven.includes(id)) || reading.ids.some((id) => !reading.proven.includes(id) && !known.has(id));
}

/** The marks of a pull request after one more: the reading it is marked for, and (for a text made greener) the times of the last marks of that kind. */
export function followMarkAfter(marked: FollowMark | undefined, reading: ProofReading, decision: { greener: boolean }, nowMs: number): FollowMark {
  const recent = (marked?.at ?? []).filter((at) => nowMs - at < FOLLOW_WINDOW_MS);
  return { for: reading.reading, at: decision.greener ? [...recent, nowMs] : recent };
}

/** What was marked for each pull request's text (`descriptionFollow` on the verified row, by pull request number): only entries that read as whole. */
export function followMarksOf(kept: Record<string, unknown>): Record<string, FollowMark> {
  const stored = kept["descriptionFollow"];
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored as Record<string, unknown>).flatMap(([number, mark]): Array<[string, FollowMark]> => {
    const read = mark as Partial<FollowMark> | null;
    return typeof read?.for === "string" && Array.isArray(read.at) ? [[number, { for: read.for, at: read.at }]] : [];
  }));
}

/** The pull request numbers the verified row says are owed a text (`descriptionPending`). */
export const pendingOf = (kept: Record<string, unknown>): number[] => (Array.isArray(kept["descriptionPending"]) ? (kept["descriptionPending"] as unknown[]).filter((value): value is number => typeof value === "number") : []);
