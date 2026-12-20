import type { WebApiProbeObservation } from "@agentx/contracts";

/**
 * What a failed runtime qualification may say about itself without host access. The qualification log can carry stack traces, paths and values echoed by a
 * schema error, so none of it travels as it is: only stable codes do, and every code is checked against one grammar here and again by the boot hook that reads the file.
 * A failure that is not a rejection also says what its error said, as `detail-N:` codes: the message redacted (`redactedFailureDetail`), cut to 240 characters and written
 * as lower-case words, so the next failure of a stage is diagnosable from the stored status and the operator's alert, through the channel and the bounds that already exist.
 */
export const QUALIFICATION_FAILURE_SCHEMA_VERSION = "runtime-install-failure/v1";
/** `qualification-rejected`, `probe-wrong-cause:api-egress-denial-v1` and the like: lower-case words with hyphens, and at most one colon. */
export const QUALIFICATION_FAILURE_CODE = /^[a-z0-9-]+(:[a-z0-9-]+)?$/;
/** The most codes one failure carries: its stage, then the reasons and the summary together. */
export const QUALIFICATION_FAILURE_MAX_CODES = 16;
/** The most bytes of codes one failure carries. */
export const QUALIFICATION_FAILURE_MAX_BYTES = 2_048;
/** The most characters of a failure's detail line, and the most `detail-N:` codes it is written as (chunks of at most 48 characters, packed by whole words, hold 240 characters in six). */
export const QUALIFICATION_FAILURE_MAX_DETAIL = 240;
export const QUALIFICATION_FAILURE_MAX_DETAIL_CODES = 6;
/** Each side of a code's colon is at most this long (so a code is at most 97 characters and 16 of them are under 2 KB), which the boot hook's filter holds to as well. */
const MAX_PART_LENGTH = 48;

/** Qualification failed closed; `reasons` are the stable per-probe codes, for example `negative-probe-passed:web-csv-negative-v1`, and `summary` the facts of the probes they name. */
export class WebApiQualificationRejected extends Error {
  constructor(readonly reasons: readonly string[], readonly summary: readonly string[] = []) { super(`web/API runtime qualification rejected: ${reasons.join(", ")}`); this.name = "WebApiQualificationRejected"; }
}

/** A step of the qualification that failed with an error whose message is free text; the stage is reported as it is, the message only redacted and bounded (`failureDetailCodes`). */
export class QualificationStageError extends Error {
  constructor(readonly stage: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "QualificationStageError";
  }
}

/** Runs one step; an error of it other than a rejection is reported as a failure of `stage`. */
export async function qualificationStage<T>(stage: string, step: () => T | Promise<T>): Promise<T> {
  try { return await step(); } catch (error) { throw error instanceof WebApiQualificationRejected ? error : new QualificationStageError(stage, error); }
}

export type QualificationFailure = Readonly<{ schemaVersion: typeof QUALIFICATION_FAILURE_SCHEMA_VERSION; stage: string; reasons: readonly string[]; summary: readonly string[] }>;

/**
 * The message of an error as one short line that is safe to store with the failure. Replaced by a placeholder, in this order: quoted text (what a parser or schema echoes of its
 * input), URLs, anything with an `@` (e-mail, `user:pass@host`), anything with a slash or a backslash (a path), IPv4 and IPv6 addresses, credential-shaped words (AWS key ids,
 * JWTs, `Bearer`/`Basic` values), everything after a credential word (secret, token, password, key, auth..., followed by `:`, `=` or a space) up to the end of its clause,
 * dotted names (hosts, domains, files), anything with `=` (an assignment or query string), and any run of 16 or more token characters. Then every character outside the detail
 * alphabet becomes a space and the line is cut to QUALIFICATION_FAILURE_MAX_DETAIL characters. A message that is empty after that has no detail. It is best effort by shape:
 * plain words (a name written as an ordinary word) cannot be told from any other word, which is why the detail is only ever shown to the operator.
 */
export function redactedFailureDetail(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const text = message.slice(0, 4_096)
    .replace(/\p{Cc}+/gu, " ")
    .replace(/(["'`])(?:(?!\1).){0,400}\1/g, "<value>")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "<url>")
    // Each of these takes the whole run of non-space characters it is found in; a run starts after a space or at the start, so no rule rescans a run.
    .replace(/(?<!\S)\S*@\S*/g, "<email>")
    .replace(/(?<!\S)\S*[/\\]\S*/g, "<path>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/(?<![\w:])(?=[0-9A-Fa-f:]*::|(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4})[0-9A-Fa-f:]{2,}(?![\w:])/g, "<ip>")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<redacted>")
    .replace(/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, "<redacted>")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 <redacted>")
    .replace(/(?<![A-Za-z0-9])(token|secret|password|passwd|passphrase|pwd|credential|authorization|auth|key|cookie|signature)[\w-]*(?:\s*[:=]\s*|\s+)[^,;()]*/gi, "$1 <redacted>")
    .replace(/(?<![\w.-])[\w-]+(?:\.[\w-]+)+/g, "<host>")
    .replace(/(?<!\S)\S*=\S*/g, "<value>")
    .replace(/(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_=-]{16,}/g, "<redacted>")
    .replace(/[^A-Za-z0-9 .,:;()<>_=-]/g, " ")
    .replace(/\s+/g, " ").trim()
    .slice(0, QUALIFICATION_FAILURE_MAX_DETAIL).trim();
  return text === "" ? undefined : text;
}

const isCode = (value: unknown): value is string => typeof value === "string" && QUALIFICATION_FAILURE_CODE.test(value) && value.split(":").every((part) => part.length <= MAX_PART_LENGTH);

/** The places of the budget that the reasons may not take from the summary: with every probe rejected, the reasons alone would fill it and the summary (which says why) would be dropped. */
export const QUALIFICATION_SUMMARY_RESERVE = 4;

/**
 * The codes that fit the bounds, in order, reasons before summary: only strings of the grammar, and with the stage at most 16 codes and 2 KB in all. The first
 * QUALIFICATION_SUMMARY_RESERVE valid summary codes (the first probes' facts) are kept room for, so the reasons never push out all of the summary.
 */
export function boundQualificationCodes(reasons: readonly unknown[], summary: readonly unknown[]): { reasons: string[]; summary: string[] } {
  // The stage is the first code of the report and takes one place of the budget.
  let count = 1; let bytes = 0;
  const cost = (code: string): number => code.length + 3;
  const reserved = summary.filter(isCode).slice(0, QUALIFICATION_SUMMARY_RESERVE);
  const take = (codes: readonly unknown[], held: readonly string[]): string[] => {
    const kept: string[] = [];
    const heldBytes = held.reduce((sum, code) => sum + cost(code), 0);
    for (const code of codes) {
      if (!isCode(code)) continue;
      // Each code costs its length, its quotes and a comma in the JSON that carries it.
      if (count + held.length >= QUALIFICATION_FAILURE_MAX_CODES || bytes + heldBytes + cost(code) > QUALIFICATION_FAILURE_MAX_BYTES) break;
      kept.push(code); count += 1; bytes += cost(code);
    }
    return kept;
  };
  const keptReasons = take(reasons, reserved);
  return { reasons: keptReasons, summary: take(summary, []) };
}

/**
 * The values the observation's string fields can hold, as far as the code that fills them is concerned: the Docker host's unavailable reasons, the collector's and the
 * adapter's fixed reason codes, and the assertion kinds. The schema types these fields as free strings (a collector error message can reach one), so only a value on
 * these lists is ever reported as itself; any other becomes `other`.
 */
const KNOWN_UNAVAILABLE = new Set(["build-failed", "app-unhealthy", "app-exited", "deadline-exceeded", "executor-failed", "executor-result-mismatch", "image-missing", "mock-unavailable", "cancelled",
  "collector-unavailable", "application-evidence-floor-unmet", "unmocked-external-call"]);
const KNOWN_RUN_REASON = new Set([...KNOWN_UNAVAILABLE, "observed-application-test-failure"]);
const KNOWN_ASSERTION_KINDS = new Set(["text", "visible", "csv", "http-status", "json", "state", "file"]);
const known = (value: string, list: ReadonlySet<string>): string => (list.has(value) ? value : "other");

/**
 * The few facts of one probe's observation that tell which cause it showed, as codes: enums from fixed lists and counters only. The probe's own text (blocked hosts,
 * evidence digests, any message) is never turned into a code.
 */
export function summarizeProbeObservation(probeId: string, observation: WebApiProbeObservation): string[] {
  const codes: string[] = [`${probeId}:collector-${observation.collectorStatus === null ? "none" : observation.collectorStatus.toLowerCase()}`];
  const add = (prefix: string, text: string | null | undefined, list: ReadonlySet<string>) => { if (text !== null && text !== undefined) codes.push(`${probeId}:${prefix}-${known(text, list)}`); };
  add("unavailable", observation.runUnavailableReason, KNOWN_UNAVAILABLE);
  add("run", observation.runReason, KNOWN_RUN_REASON);
  for (const kind of observation.failedAssertionKinds.slice(0, 3)) add("assert", kind, KNOWN_ASSERTION_KINDS);
  if (observation.unmockedCalls !== undefined) codes.push(`${probeId}:sinkhole-${observation.unmockedCalls.sinkhole}`, `${probeId}:mocked-${observation.unmockedCalls.mocked}`);
  if (observation.buildExitCode !== null) codes.push(`${probeId}:build-exit-${observation.buildExitCode}`);
  return codes.filter(isCode);
}

/**
 * The detail line as codes: its words (lower-case letters and digits), packed in order into chunks of at most 48 characters and numbered, `detail-1:installed-runtime-manifest-exceeds-its-limit`,
 * at most QUALIFICATION_FAILURE_MAX_DETAIL_CODES of them.
 */
export function failureDetailCodes(error: unknown): string[] {
  const chunks: string[] = [];
  // No word is over 15 characters: a run of 16 or more is a token, and `redactedFailureDetail` has replaced it.
  for (const word of redactedFailureDetail(error)?.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= MAX_PART_LENGTH) chunks[chunks.length - 1] = `${last}-${word}`; else chunks.push(word);
  }
  return chunks.slice(0, QUALIFICATION_FAILURE_MAX_DETAIL_CODES).map((chunk, index) => `detail-${index + 1}:${chunk}`);
}

/**
 * The failure of one run of the qualification CLI. A rejection contributes its stable reasons and the summary of the probes it rejected; any other error contributes
 * the stage it happened in (`fallbackStage` when it carries none) and its message as `detail-N:` codes (redacted and bounded), never as it is.
 */
export function qualificationFailureOf(error: unknown, fallbackStage: string): QualificationFailure {
  const rejected = error instanceof WebApiQualificationRejected;
  const stage = rejected ? "qualification-rejected" : error instanceof QualificationStageError ? error.stage : fallbackStage;
  // What a rejection says is its reasons and probe facts; any other error says what its message said, as the summary.
  const bounded = rejected ? boundQualificationCodes(error.reasons, error.summary) : boundQualificationCodes([], failureDetailCodes(error));
  // The stage comes first in the file: the boot hook reads codes in order, and the stage is the first it keeps.
  return { schemaVersion: QUALIFICATION_FAILURE_SCHEMA_VERSION, stage: isCode(stage) && !stage.includes(":") ? stage : "internal", reasons: bounded.reasons, summary: bounded.summary };
}
