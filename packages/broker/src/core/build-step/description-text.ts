// The ONE way Rovara changes the description of a pull request it opened. Several passes write it (the proof's text, the scope banner, the customer's eval line, the "No CI ran" line), at the same time and in different processes, and the
// code host has no conditional write. So the pull request's record holds the text the description is to have, and every writer does the same two steps: it changes the record first (`changeDescription`, conditional on the text it read),
// then brings the host to whatever the record says at that moment (`pushDescription`). A late write of an older text is found and put right, because the text stays owed until the host is seen to hold it a while after the last write.
//
// A person's edit is never overwritten: only a text Rovara itself wrote (the record's, or one of the last few it put there, kept as digests) is replaced. The host is read again right before every write.
import { change, when, type ChangeRequestRef, type CodeHost, type DocumentStore, type HostScope, type OrgId, type UpdateOp } from "@agentx/contracts";
import { evalCiLineIn, withEvalCiLine, withNoCiRanLine } from "../proof/pull-request-body.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import { bodyDigestOf, textSourceOf, type ProofReading } from "./description-source.js";
import { pullRequestRecordKey, pullRequestRecordOf, type PullRequestRecord } from "./records.js";

export interface DescriptionSink {
  host: Pick<CodeHost, "getChangeRequest" | "updateChangeRequest">;
  store: DocumentStore;
  companyId: OrgId;
  workspaceId: string;
  repositoryId: string;
  number: number;
  ref: ChangeRequestRef;
  scope: HostScope;
  /** Called before every read of the host; it throws when the pass has no request left. */
  beforeRequest?: (() => void) | undefined;
  now: () => number;
}

/** The host's text is trusted to be the last word only this long after the last write began: a slower writer's request may still land before (the client gives up on one after seconds). */
export const DESCRIPTION_SETTLE_MS = 5 * 60_000;
/** The digests kept of the texts Rovara put on the host; the one the host is known to hold is always among them. */
const WRITTEN_MAX = 12;
/** The texts sent to the host whose outcome is not known (the call failed, or the pass died) that are kept apart from the rest: at most this many, the newest. With the one it held before, the one being recorded and the one it is to have, they fit in `WRITTEN_MAX`. */
const SENT_MAX = 8;
const ROUNDS_MAX = 5;

const digestOf = bodyDigestOf;

export const descriptionRecordOf = (sink: Pick<DescriptionSink, "store" | "companyId" | "workspaceId" | "repositoryId" | "number">): Promise<PullRequestRecord | undefined> =>
  pullRequestRecordOf({ store: sink.store, companyId: sink.companyId }, sink.workspaceId, sink.repositoryId, sink.number);

export async function descriptionKeyOf(sink: Pick<DescriptionSink, "store" | "companyId" | "workspaceId" | "repositoryId" | "number">): Promise<ReturnType<typeof pullRequestRecordKey>> {
  return pullRequestRecordKey((await workspaceKeys({ store: sink.store, companyId: sink.companyId }, sink.workspaceId)).workspaceKey, sink.repositoryId, sink.number);
}

/**
 * The digests that tell Rovara's own texts from a person's, once `next` is recorded too. Nothing owed: the host holds the record's text. Owed: it may still hold the one it was last known to (`textHeld`) or one it was sent and the call did not
 * answer for (`textSent`), however many were recorded since.
 */
function knownTexts(record: PullRequestRecord, next: string): UpdateOp[] {
  const held = record.textOwedAt === undefined ? digestOf(record.body) : record.textHeld;
  const sent = record.textOwedAt === undefined ? [] : record.textSent ?? [];
  const latest = [...new Set([...(held === undefined ? [] : [held]), ...sent, digestOf(record.body), digestOf(next)])];
  const written = [...(record.textsWritten ?? []).filter((one) => !latest.includes(one)), ...latest].slice(-WRITTEN_MAX);
  return [change.set("textsWritten", written), ...(held === undefined ? [] : [change.set("textHeld", held)])];
}

/**
 * Keeps what the text the record holds was written FROM (`textFrom`, `description-source.ts`), once the text is the one the proof reads now: a text that was just changed, and one that was already right (nothing is sent to the host for it).
 * The source is of the text itself (`of`), so any writer that changes the text after (the "No CI ran" line, the customer's eval line, a person's record edit, an older release) leaves it of another text, which reads as having none. A text another writer changed meanwhile is left alone (its own writer's next pass records it). Never throws.
 */
export async function keepTextSource(sink: DescriptionSink, record: PullRequestRecord | undefined, reading: ProofReading): Promise<void> {
  if (record === undefined) return;
  await sink.store.update({ key: await descriptionKeyOf(sink), ops: [change.set("textFrom", textSourceOf(reading, record.body))], condition: when.eq("body", record.body) }).catch(() => undefined);
}

/**
 * Records the text the description is to have, made from the record as it is now (made again when another writer changed it in between), and that the host is still owed it. `undefined` from `compose`: nothing to change. Returns the record
 * as it stands; undefined when the pull request has none.
 */
export async function changeDescription(sink: DescriptionSink, compose: (record: PullRequestRecord) => { body: string; ops?: readonly UpdateOp[] } | undefined): Promise<PullRequestRecord | undefined> {
  const key = await descriptionKeyOf(sink);
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const record = await descriptionRecordOf(sink);
    const next = record === undefined ? undefined : compose(record);
    if (record === undefined || next === undefined) return record;
    const at = new Date(sink.now()).toISOString();
    const { applied } = await sink.store.update({
      key, ops: [change.set("body", next.body), ...knownTexts(record, next.body), change.set("textOwedAt", at), change.set("updatedAt", at), change.remove("textTries"), change.remove("textRetryAt"), ...(next.ops ?? [])],
      condition: when.eq("body", record.body),
    });
    if (applied) return await descriptionRecordOf(sink);
  }
  throw new Error("the pull request's description is being changed by others");
}

/**
 * Brings the host's description to the record's text. `written`: it was put there. `same`: the host has it. `edited`: a person's text is there and was left alone; only Rovara's own lines in it are brought in step (the "No CI ran" line as
 * the record says it, and `ownLine`); their words stay. `not_open`: the pull request ended and `openOnly` leaves it. `later`: others kept changing it; it stays owed. A host that refuses throws, and the text stays owed.
 */
export async function pushDescription(sink: DescriptionSink, options: { openOnly?: boolean; ownLine?: (body: string) => string } = {}): Promise<"written" | "same" | "edited" | "not_open" | "later"> {
  let wrote = false;
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const did = await pushOnce(sink, options);
    if (did === "overtaken") wrote = true;
    else if (did !== "moved") return wrote && did !== "not_open" ? "written" : did;
  }
  return "later";
}

/** One look and at most one write. `moved`: the host's text changed between the two looks, so nothing was written. `overtaken`: it was written, but the record's text moved meanwhile, so the host may hold the older one now. */
async function pushOnce(sink: DescriptionSink, options: { openOnly?: boolean; ownLine?: (body: string) => string }): Promise<"written" | "same" | "edited" | "not_open" | "moved" | "overtaken"> {
  const now = await readHost(sink);
  if (options.openOnly === true && !now.open) return "not_open";
  // Read after the host: a text recorded while the host was read is the one to bring.
  const record = await descriptionRecordOf(sink);
  const ours = whoseText(record, now.body) === "ours";
  const next = ours ? record!.body : ownLines(record, now.body, options.ownLine);
  if (next === now.body) {
    await settled(sink, record);
    return ours ? "same" : "edited";
  }
  // Again right before the write, so the time a person's edit could slip in between is as short as it can be made.
  if ((await readHost(sink)).body !== now.body) return "moved";
  await writeHost(sink, { record, from: now.body, to: next, ours });
  return !ours || (await descriptionRecordOf(sink))?.body === next ? "written" : "overtaken";
}

async function readHost(sink: DescriptionSink): Promise<{ open: boolean; body: string }> {
  sink.beforeRequest?.();
  const now = await sink.host.getChangeRequest(sink.ref, sink.scope);
  return { open: now.state === "open", body: now.body ?? "" };
}

/** Whether the host's text is one of Rovara's (the record's, or one it wrote before), or a person's. */
const whoseText = (record: PullRequestRecord | undefined, body: string): "ours" | "person" => (record !== undefined && (body === record.body || (record.textsWritten ?? []).includes(digestOf(body))) ? "ours" : "person");

/**
 * One write to the host. That it is owed, what the host held before (`textHeld`) and the text being sent (`textSent`) are recorded first: the host may take a write and still fail the call, and a write whose outcome is never known is looked at
 * again. When the call answers, the host holds the text sent, and only that one stays as `textHeld`. A send never answered for stays in `textSent`, the newest `SENT_MAX` of them, until the host is seen settled (`settled`), so several in a row are
 * each known; only digests of texts Rovara sent are kept, so a person's text is never taken for Rovara's.
 */
async function writeHost(sink: DescriptionSink, write: { record: PullRequestRecord | undefined; from: string; to: string; ours: boolean }): Promise<void> {
  const { record, from, to, ours } = write;
  const key = await descriptionKeyOf(sink);
  const at = new Date(sink.now()).toISOString();
  const sentNow = digestOf(to);
  if (record !== undefined) {
    const begun = [change.set("textPushedAt", at), change.set("textOwedAt", record.textOwedAt ?? at)];
    if (ours) await changeSent(sink, key, record, (sent) => [...begun, change.set("textHeld", digestOf(from)), change.set("textSent", [...sent.filter((one) => one !== sentNow), sentNow].slice(-SENT_MAX))]);
    else await sink.store.update({ key, ops: begun, condition: when.present() });
  }
  // Not counted: a pass that was let read twice for this write makes it.
  await sink.host.updateChangeRequest(sink.ref, { body: to }, sink.scope);
  if (ours) await changeSent(sink, key, await descriptionRecordOf(sink), (sent) => [change.set("textHeld", sentNow), ...sentWithout(sent, sentNow)]);
}

/** The change that takes a text out of `textSent`: the call answered, so the host held it then (`textHeld`). */
const sentWithout = (sent: readonly string[], digest: string): UpdateOp[] => {
  const rest = sent.filter((one) => one !== digest);
  if (rest.length === sent.length) return [];
  return [rest.length === 0 ? change.remove("textSent") : change.set("textSent", rest)];
};

/** A change to `textSent` made from the list as it stands (read again when another writer changed it in between; the last round goes without the condition, for a list is only ever kept longer than needed, never shorter by it). */
async function changeSent(sink: DescriptionSink, key: Awaited<ReturnType<typeof descriptionKeyOf>>, first: PullRequestRecord | undefined, ops: (sent: readonly string[]) => UpdateOp[]): Promise<void> {
  let record = first;
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const sent = record?.textSent;
    const same = sent === undefined ? when.notExists("textSent") : when.eq("textSent", sent);
    const last = round === ROUNDS_MAX - 1;
    const { applied } = await sink.store.update({ key, ops: ops(sent ?? []), condition: last ? when.present() : when.and(when.present(), same) });
    if (applied) return;
    record = await descriptionRecordOf(sink);
  }
}

/** The body with the "No CI ran" line, or without it. */
export function bodyWithNoCiLine(body: string, said: boolean): string {
  const next = withNoCiRanLine(body, said);
  return next.kind === "changed" ? next.body : body;
}

/** The body with the customer's eval line, or without it (`undefined`). */
export function bodyWithEvalLine(body: string, line: string | undefined): string {
  const next = withEvalCiLine(body, line);
  return next.kind === "changed" ? next.body : body;
}

/**
 * What the record says of the customer's eval line (`evalCiLine`, `eval-ci.ts`): `line` (the line), `none` (taken out), or `leave` (nothing is known of it: a text a person edited is left as it is). The record's own text is the newer word where it
 * has a marked block: a line in it is the line (a record from before the record kept one of its own), and a block with none says none when the record ever decided on one (an older build wrote the text after). The kept `evalCiLine` speaks
 * where the text has no block to say it ("" is taken out).
 */
export function evalWantedOf(record: Pick<PullRequestRecord, "body" | "evalCiLine">): { kind: "line"; line: string } | { kind: "none" } | { kind: "leave" } {
  const read = evalCiLineIn(record.body);
  if (read.line !== undefined) return { kind: "line", line: read.line };
  if (record.evalCiLine === undefined) return { kind: "leave" };
  if (read.block || record.evalCiLine === "") return { kind: "none" };
  return { kind: "line", line: record.evalCiLine };
}

/** `body` with the customer's eval line as the record says it (left as it is where the record says nothing). */
export function bodyWithRecordedEvalLine(body: string, record: Pick<PullRequestRecord, "body" | "evalCiLine">): string {
  const wanted = evalWantedOf(record);
  return wanted.kind === "leave" ? body : bodyWithEvalLine(body, wanted.kind === "line" ? wanted.line : undefined);
}

/** A freshly written text with the lines of Rovara's own the record keeps (the customer's eval line as the record says it, the "No CI ran" line): the one way a rewrite of the whole description keeps them. */
export function bodyWithKeptLines(written: string, record: Pick<PullRequestRecord, "body" | "evalCiLine" | "noCiLine">): string {
  const withEval = bodyWithRecordedEvalLine(written, record);
  return record.noCiLine === true ? bodyWithNoCiLine(withEval, true) : withEval;
}

/** A person's text with BOTH of Rovara's own lines in step with the record (the "No CI ran" line and the customer's eval line): whichever pass pushes finishes the other's owed line. */
function ownLines(record: PullRequestRecord | undefined, body: string, ownLine: ((body: string) => string) | undefined): string {
  const noCi = record?.noCiLine === undefined ? body : bodyWithNoCiLine(body, record.noCiLine);
  const text = record === undefined ? noCi : bodyWithRecordedEvalLine(noCi, record);
  return ownLine?.(text) ?? text;
}

/** The host holds what it is to hold: nothing is owed any more, once no write that began before could still land. */
async function settled(sink: DescriptionSink, record: PullRequestRecord | undefined): Promise<void> {
  if (record?.textOwedAt === undefined || recentlyPushed(record, sink.now())) return;
  await sink.store.update({
    key: await descriptionKeyOf(sink), ops: [change.remove("textOwedAt"), change.remove("textPushedAt"), change.remove("textTries"), change.remove("textRetryAt"), change.remove("textSent")],
    condition: when.and(when.eq("body", record.body), when.eq("textOwedAt", record.textOwedAt), record.textPushedAt === undefined ? when.notExists("textPushedAt") : when.eq("textPushedAt", record.textPushedAt)),
  });
}

export const recentlyPushed = (record: Pick<PullRequestRecord, "textPushedAt">, now: number): boolean => record.textPushedAt !== undefined && now - Date.parse(record.textPushedAt) < DESCRIPTION_SETTLE_MS;
