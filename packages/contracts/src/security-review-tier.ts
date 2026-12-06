import { z } from "zod";

/**
 * The security review is scaled by what the change touches (owner decision 2026-12-06). The tier is decided by the broker from the change tier's own predicates (`security-tier.ts` in the broker, which reuses the
 * change-tier classification and adds no second classifier); this file is the shared vocabulary: the three levels, the kinds a security finding may have, which kinds may block, the reviewer's instructions for each
 * level, and the one sentence that says it ("Light security check: docs-only change").
 *
 * - light: a docs-only and/or tests-only change. Only secrets and dangerous file types are checked.
 * - normal: ordinary code. The usual security review, security issues only.
 * - full: a change that touches auth, permissions, secrets, money, infrastructure, dependency manifests, network or command execution, or user data. A focused checklist.
 * Whatever the level, a robustness or quality finding never blocks as a security finding: it is a note.
 */
export const SECURITY_REVIEW_LEVELS = ["light", "normal", "full"] as const;
export const SecurityReviewLevelSchema = z.enum(SECURITY_REVIEW_LEVELS);
export type SecurityReviewLevel = z.infer<typeof SecurityReviewLevelSchema>;

/**
 * What a security finding is about. `secret`, `dangerous_file` and `security` may block (the level says which); `robustness` (input validation, error handling and the like that is not an exploitable problem) and `quality` never block
 * as security; `outside_tier` is a remark that is outside what this level checks (set by the reader, never asked of the reviewer). The last three are notes.
 */
export const SECURITY_FINDING_KINDS = ["secret", "dangerous_file", "security", "robustness", "quality", "outside_tier"] as const;
export const SecurityFindingKindSchema = z.enum(SECURITY_FINDING_KINDS);
export type SecurityFindingKind = z.infer<typeof SecurityFindingKindSchema>;

/** The kinds the reviewer is asked to choose between (`outside_tier` is only ever written by the reader). */
export const SECURITY_ASKED_KINDS = ["secret", "dangerous_file", "security", "robustness", "quality"] as const;

/** The kinds that may send the work back, at any level. */
const BLOCKING_KINDS: ReadonlySet<string> = new Set(["secret", "dangerous_file", "security"]);
/** The kinds a light check is about; a `security` finding at the light level is outside it. */
const LIGHT_KINDS: ReadonlySet<string> = new Set(["secret", "dangerous_file"]);

/**
 * The security classes a finding's words can name. Blocking must not rest on the reviewer's own label: a finding labelled "robustness" or "quality" whose text names one of these is read as a "security" finding (the level's
 * rules then decide, so a light check still treats it as outside the check). Data, not code: plain lowercase phrases; a word ending in "*" matches any word it starts (so "deserializ*" matches "deserialization"), and every
 * other word also matches its plural. Matched on whole words, case and punctuation ignored. Generic: no language, repository or customer is named.
 */
export const SECURITY_CLASS_PHRASES: Readonly<Record<string, readonly string[]>> = {
  injection: ["injection", "injectable", "sqli"],
  auth_bypass: [
    "auth bypass", "authentication bypass", "authorization bypass", "authorisation bypass", "permission bypass", "access control bypass", "broken access control", "bypass* auth*", "bypass* the auth*", "bypass* permission*",
    "bypass* the permission*", "privilege escalation", "escalat* privilege*", "unauthorized access", "unauthorised access", "unauthenticated access", "missing authorization", "missing authentication", "missing auth check", "idor",
    "insecure direct object",
  ],
  secret_exposure: [
    "secret exposure", "credential exposure", "expos* secret*", "expos* the secret*", "expos* credential*", "expos* the credential*", "expos* token*", "expos* the token*", "expos* api key*", "expos* password*", "leak* secret*",
    "leak* the secret*", "leak* credential*", "leak* the credential*", "leak* token*", "leak* the token*", "leak* api key*", "leak* password*", "secret leak*", "credential leak*", "token leak*", "password leak*", "hardcoded secret*",
    "hard coded secret*", "hardcoded credential*", "hard coded credential*", "hardcoded password*", "hard coded password*", "hardcoded api key*", "hardcoded token*", "committed secret*", "committed credential*", "log* the token*",
    "log* secret*", "log* credential*", "log* password*",
  ],
  ssrf: ["ssrf", "server side request forgery", "request forgery"],
  path_traversal: ["path traversal", "directory traversal", "zip slip"],
  rce: ["rce", "remote code execution", "code execution", "command execution", "arbitrary code", "arbitrary command*", "execut* arbitrary"],
  deserialization: ["deserializ*", "deserialis*", "unpickl*", "pickle load*"],
  xss: ["xss", "cross site scripting"],
};

const phrasePattern = (phrase: string): string => phrase.split(" ").map((word) => (word.endsWith("*") ? `${word.slice(0, -1)}[a-z0-9]*` : `${word}s?`)).join(" ");
const SECURITY_CLASS_PATTERNS: ReadonlyArray<{ securityClass: string; pattern: RegExp }> = Object.entries(SECURITY_CLASS_PHRASES).flatMap(([securityClass, phrases]) =>
  phrases.map((phrase) => ({ securityClass, pattern: new RegExp(`(?:^| )${phrasePattern(phrase)}(?: |$)`, "u") })));

/** The security class a finding's words name, or undefined. */
export function securityClassNamed(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const words = text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
  return SECURITY_CLASS_PATTERNS.find((entry) => entry.pattern.test(words))?.securityClass;
}

/** The kinds the reviewer may set that never block on their own word; a finding so labelled whose text names a security class is read as `security`. */
const LABELLED_NOTE_KINDS: ReadonlySet<string> = new Set(["robustness", "quality"]);

/** A finding's kind as the gate reads it: the reviewer's label, except that a robustness or quality finding whose text names a security class is a `security` finding. */
export function effectiveSecurityKind(finding: { kind?: string | undefined; text?: string | undefined }): string | undefined {
  return finding.kind !== undefined && LABELLED_NOTE_KINDS.has(finding.kind) && securityClassNamed(finding.text) !== undefined ? "security" : finding.kind;
}

/** Whether a finding of this kind may block as a security finding (before the level). A finding with no kind is read as before: it may. */
export const securityKindMayBlock = (kind: string | undefined): boolean => kind === undefined || BLOCKING_KINDS.has(kind);

/** Whether a finding of this kind may block at this level: a light check blocks only on a secret or a dangerous file type. */
export const securityKindBlocksAt = (level: SecurityReviewLevel, kind: string | undefined): boolean =>
  level === "light" ? kind !== undefined && LIGHT_KINDS.has(kind) : securityKindMayBlock(kind);

export const SECURITY_REVIEW_REASON_MAX = 200;

/** What the worker is sent: the level and why. */
export const SecurityReviewTierSchema = z.object({
  level: SecurityReviewLevelSchema,
  reason: z.string().trim().min(1).max(SECURITY_REVIEW_REASON_MAX),
}).strict();
export type SecurityReviewTier = z.infer<typeof SecurityReviewTierSchema>;

/** What the task keeps (`flow.securityReview`): the tier, a stable code for why, the words, and the candidate it was decided for. */
export const SecurityReviewRecordSchema = z.object({
  level: SecurityReviewLevelSchema,
  code: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/),
  reason: z.string().trim().min(1).max(SECURITY_REVIEW_REASON_MAX),
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type SecurityReviewRecord = z.infer<typeof SecurityReviewRecordSchema>;

const LEVEL_NAMES: Readonly<Record<SecurityReviewLevel, string>> = { light: "Light security check", normal: "Security review", full: "Full security review" };

/** The sentence the task shows for the security review: "Light security check: docs-only change". */
export const securityScopeSentence = (tier: Pick<SecurityReviewTier, "level" | "reason">): string => `${LEVEL_NAMES[tier.level]}: ${tier.reason}`;

/** Ask for a kind on every finding, and say what each one means. Only added when the broker sent a tier (an older broker's strict report schema refuses the field). */
export const SECURITY_KIND_RULE = 'Give every finding a "kind": "secret" (a credential, token, key or password in the change), "dangerous_file" (an executable, binary or archive, an install or self-running script, or a symbolic link that does not belong), "security" (an exploitable security problem), "robustness" (input validation, error handling or hardening that is not an exploitable problem here), or "quality" (anything else). Only secret, dangerous_file and security findings can block; a robustness or quality finding is a note: set "blocking": false on it.';

/** The reviewer's job at a level. Generic: no language, repository or customer is named. */
export function securityTierFocus(tier: SecurityReviewTier): string {
  if (tier.level === "light") {
    return `This is a LIGHT security check: ${tier.reason}. Check only two things in the diff: (1) a secret: a credential, token, private key, password or connection string in any file; (2) a dangerous file type: an executable, binary, compiled or archive file, a script or install hook, or a symbolic link that does not belong in this change. Do not review anything else: not logic, not input validation, not error handling, not style. If you find neither, return {"findings":[]}.`;
  }
  if (tier.level === "normal") {
    return `Security review of an ordinary code change (${tier.reason}). Report a security issue only when an attacker or untrusted input can cause harm through the changed code: broken authorization, a committed secret, injection, unsafe deserialization, a dangerous operation or exposed data. Input validation, error handling and hardening that does not open one of those are robustness, not security: if you mention one, mark it "robustness" and not blocking. Report only issues in the change; omit anything else.`;
  }
  return `FULL security review: this change touches ${tier.reason}. Work through this checklist on the changed code and report only what it shows. 1. Authentication and authorization: who can reach this, are the checks on every path, can one user act on another's data. 2. Secrets: committed, logged, returned to a caller, or passed in a URL or to a child process. 3. Money and data integrity: amounts, ownership and deletion. 4. Infrastructure and permissions: least privilege, public exposure, encryption. 5. Dependency manifests: new or changed packages, registry sources, install scripts, lock file changes. 6. Network and command execution: server-side requests to a caller-chosen address, command or argument injection, path traversal, unsafe deserialization. 7. User data: who can read it, what is logged, how it is kept and deleted. Input validation counts as security only where untrusted input reaches one of these; a missing check anywhere else is robustness: mark it "robustness" and not blocking.`;
}

/**
 * A security finding read under a tier: a robustness or quality finding is a note; at the light level anything but a secret or a dangerous file type is a remark outside the check, also a note. A finding with no kind is left as it
 * is (it blocks by the old rule) except that a kind the level does not check is moved to `outside_tier`. The label is not the reviewer's last word: a robustness or quality finding whose text names a security class
 * (`effectiveSecurityKind`) is read as `security` and the level's rules apply to it (it blocks at normal and full, and is outside a light check).
 */
export function securityFindingUnderTier<T extends { kind?: SecurityFindingKind | undefined; blocking?: boolean | undefined; text?: string | undefined }>(finding: T, level: SecurityReviewLevel): T {
  const { kind } = finding;
  if (kind === undefined) return finding;
  const effective = effectiveSecurityKind(finding);
  if (!securityKindMayBlock(effective)) return { ...finding, blocking: false };
  if (!securityKindBlocksAt(level, effective)) return { ...finding, kind: "outside_tier" as const, blocking: false };
  if (effective === kind) return finding;
  // Relabelled: kept as the security finding it is, without the reviewer's "not blocking" (a security finding is never a note).
  const { blocking: _blocking, ...rest } = finding;
  void _blocking;
  return { ...rest, kind: "security" as const } as T;
}

/** What the security reviewer's run reads from the broker's review context: the tier (the security role only), whether the answer asks for a kind, and the option the reader of the answer is given. Kept here so the run itself branches on nothing. */
export function securityTierOptions(role: "CRITIC" | "SECURITY", context: { securityTier?: SecurityReviewTier | undefined } | undefined): { tier: SecurityReviewTier | undefined; asked: boolean; parse: { securityLevel?: SecurityReviewLevel } } {
  const tier = role === "SECURITY" ? context?.securityTier : undefined;
  return { tier, asked: tier !== undefined, parse: tier === undefined ? {} : { securityLevel: tier.level } };
}

/** Whether an answer asks for a finding's kind: the security reviewer under a tier, and only to a reader that knows the `blocking` flag it rides on. */
export const securityKindsAsked = (role: string, securityTier: boolean | undefined, notes: boolean | undefined): boolean => role === "SECURITY" && securityTier === true && notes !== false;

/** The answer shape with the kind asked for: the field in the JSON and the rule for its words. */
export function withSecurityKinds(shape: string, asked: boolean): string {
  if (!asked) return shape;
  return `${shape.replace(',"blocking":boolean', `,"blocking":boolean,"kind":${SECURITY_ASKED_KINDS.map((kind) => `"${kind}"`).join("|")}`)} ${SECURITY_KIND_RULE}`;
}

/** A finding read under the reviewer's tier: only a security reviewer's, only when a tier was sent, and not for a reader that predates the flags. */
export function findingUnderTier<T extends { kind?: SecurityFindingKind | undefined; blocking?: boolean | undefined }>(finding: T, options: { role?: string | undefined; securityLevel?: SecurityReviewLevel | undefined; notes?: boolean | undefined }): T {
  return options.role === "SECURITY" && options.securityLevel !== undefined && options.notes !== false ? securityFindingUnderTier(finding, options.securityLevel) : finding;
}
