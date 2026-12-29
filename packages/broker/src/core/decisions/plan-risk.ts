// Decision journey slice 2 (review fix): the coding plan card's facts and tier, read from the plan document itself, never assumed. ONE function for the card (plan-cards.ts), the workflow decision
// (decide.ts: who may approve, from where) and the Slack message (the notifier), so a plan is the same tier wherever it is decided.
//   structured   files: the plan's `filesChanged` when it names them, else the places it works in (the code its claims cite, the paths its claims and work items name, less what its notChanging list keeps: `planChangedFiles`), plus the files the design under review names;
//                untested claims: top-level claims no check or scenario proves. A plan that names no file at all is "unread": what it changes is not stated.
//   Markdown     files: the paths its text names (for the infrastructure rule); which checks prove it is not stated, so the plan is unread.
//   unreadable   no files, no proof: unread.
// Unread means at least medium and no files or proof chip on the card.
// KNOWN LIMIT: "a check proves this claim" is what the PLAN asserts (its `checks.proves` and `scenarioProves`); nothing here runs the check, so a plan can claim proof it does not have and look less
// risky. The backstop is the merge card, whose tier comes from the pull request's actual changed files and the checks that really ran.
import type { DecisionRisk, WorkflowSnapshot } from "@agentx/contracts";
import { SETUP_CHANGE_CARD_WORDS, SIGN_UP_SETUP_CARD_WORDS, SIGN_UP_SETUP_TITLE, planHasSetupChanges, setupChangeLines, signUpSetupLines } from "@agentx/contracts";
import type { LoadedDocument } from "../../developer/plan-document-reader.js";
import { raiseRisk } from "@agentx/contracts";
import { standingBlockingTexts } from "../../rovara-code/critique-lines.js";
import { pathsIn, planChangedFiles, planText, planUntestedClaims, tidyFilePaths } from "./plan-facts.js";
import { riskTierOf } from "./risk-tier.js";

export interface PlanFacts {
  files: string[];
  untestedClaims: number;
  /** The files or the checks that prove the plan could not be read from it: no such chips, and the tier is at least medium. */
  unread: boolean;
  /** L4-SC (DEC 254z c): the plan proposes a change to the project's test setup. The tier goes up one level (`bumpForSetupChanges`), which is read from the plan's own stored document, never from the planner's words about risk. */
  setupChange?: boolean | undefined;
  /** Owner decision D5 (G1206-285): the plan's own text removes or skips an access check, or exposes other customers' or personal data (`opensAccessOrData`). The tier is High. */
  accessChange?: boolean | undefined;
}

/** The files the design under review names (its repositories and services are not files; its findings' sections are not either), when the workflow carries one. */
function designFiles(workflow: Pick<WorkflowSnapshot, "designReview"> | undefined): string[] {
  const rounds = workflow?.designReview?.rounds ?? [];
  return rounds.flatMap((round) => round.findings.flatMap((finding) => finding.citations.flatMap((citation) => (citation.kind === "code" ? [citation.path] : []))));
}

/** The groups a plan's drawer shows beyond its files: the setup change, and the sign-up setup of the signed-in checks. Both are approved with the plan; each group ends with what approving it does. Nothing for a plan with neither. */
export function planDetailGroups(loaded: LoadedDocument | undefined): Array<{ title: string; lines: string[] }> {
  if (loaded?.format !== "structured") return [];
  const { setupChanges, signUpSetup } = loaded.plan;
  return [
    ...(setupChanges === undefined || setupChanges.length === 0 ? [] : [{ title: `Setup change (${String(setupChanges.length)})`, lines: [...setupChangeLines(setupChanges), SETUP_CHANGE_CARD_WORDS] }]),
    ...(signUpSetup === undefined ? [] : [{ title: SIGN_UP_SETUP_TITLE, lines: [...signUpSetupLines(signUpSetup), SIGN_UP_SETUP_CARD_WORDS] }]),
  ];
}

/** What a plan's card item carries for its setup: the `setupChange` flag (the chip and the tier) and the drawer's groups. Nothing for a plan with no setup. */
export function planSetupCardMembers(loaded: LoadedDocument | undefined): { setupChange?: true; details?: Array<{ title: string; lines: string[] }> } {
  const details = planDetailGroups(loaded);
  return { ...(loaded !== undefined && planFactsOf(loaded).setupChange === true ? { setupChange: true as const } : {}), ...(details.length === 0 ? {} : { details }) };
}

export function planFactsOf(loaded: LoadedDocument | undefined, workflow?: Pick<WorkflowSnapshot, "designReview">): PlanFacts {
  if (loaded === undefined) return { files: [], untestedClaims: 0, unread: true };
  if (loaded.format === "structured") {
    const files = [...new Set([...planChangedFiles(loaded.plan), ...designFiles(workflow)])];
    // What the plan keeps as it is (`notChanging`) is not what it does: only its claims, risks, decisions and work items are read for an opened door.
    const doing = planText({ ...loaded.plan, notChanging: [] });
    return { files, untestedClaims: planUntestedClaims(loaded.plan), unread: files.length === 0, ...(planHasSetupChanges(loaded.plan) ? { setupChange: true as const } : {}), ...(opensAccessOrData([doing]) ? { accessChange: true as const } : {}) };
  }
  return { files: [...new Set([...pathsIn(loaded.markdown), ...designFiles(workflow)])], untestedClaims: 0, unread: true, ...(opensAccessOrData([loaded.markdown]) ? { accessChange: true as const } : {}) };
}

/**
 * The files the card lists as "Files that change": the ones the plan names in `filesChanged`, else the places it works in without what it says stays as it is, without installed or generated folders, one path form
 * (`planChangedFiles`). The tier reads the same list (`planFactsOf(...).files`, plus the files a design under review cites); `planRiskFloor` still reads the whole plan text and only raises it. A Markdown plan has no structure
 * to read, so its named paths are tidied and listed as they are.
 */
export function planChangeFilesOf(loaded: LoadedDocument | undefined, keepRepository = false): string[] {
  if (loaded === undefined) return [];
  return loaded.format === "structured" ? planChangedFiles(loaded.plan, keepRepository) : tidyFilePaths(pathsIn(loaded.markdown), keepRepository);
}

/** The coding plan card's tier for these facts and the plan's expected cost (the high end), with no company lock (none is stored yet). */
export function planRiskOf(facts: PlanFacts, costHighUsd: number | undefined): DecisionRisk {
  return riskTierOf("approve_plan", { plan: { files: facts.files, untestedClaims: facts.untestedClaims, unread: facts.unread, ...(facts.accessChange === true ? { accessChange: true } : {}), ...(costHighUsd === undefined ? {} : { costHighUsd }) } }).risk;
}

/**
 * L4-SC: a plan that changes the test setup is one level riskier than it would be (low -> medium, medium -> high; high stays high), so it is decided on the web card and, at high, by the strong proof. The bump is
 * applied to the finished tier, after the floor, so no other rule can hide it. A plan with no setup change is returned as it is.
 */
export function bumpForSetupChanges(risk: DecisionRisk, setupChange: boolean | undefined): DecisionRisk {
  if (setupChange !== true) return risk;
  return risk === "low" ? "medium" : "high";
}

/**
 * The ONE rule for "this coding plan is decided on its card, not by an Approve in Slack, a tool or a token": the plan's tier (`planRiskOf`) is medium or high. Answers that tier, or
 * undefined when the plan may be approved anywhere (cards off, or low risk). The server's refusal (`requirePlanApprovalPlace`) and the Slack plan message (which then offers no Approve) both read it, so they cannot drift.
 */
export function planDecidedOnCard(loaded: LoadedDocument | undefined, workflow: Pick<WorkflowSnapshot, "designReview"> | undefined, costHighUsd: number | undefined): "medium" | "high" | undefined {
  const facts = planFactsOf(loaded, workflow);
  const risk = bumpForSetupChanges(planRiskOf(facts, costHighUsd), facts.setupChange);
  return risk === "low" ? undefined : risk;
}

/** A path-like token without a file extension (`infra/iam/policy`): the directory rules read it as they read a file's path. */
const SLASH_TOKEN = /(?:[\w@.-]+\/)+[\w@.-]+/gu;
/** Files that are named without a directory or an extension and decide how the code is built, run or reviewed. */
const NAMED_FILE = /(?<![\w./-])(dockerfile|jenkinsfile|codeowners)(?![\w-])/giu;
const MAKEFILE = /(?<![\w./-])makefile(?![\w-])/iu;
/** Words that say a plan or a request touches infrastructure, who may do what, or how data is shaped: read as the infrastructure paths are. */
const INFRA_WORDS = /\b(iam|infrastructure|terraform|cloudformation|migrations?)\b/giu;
/** Words that say it touches sign-in, secrets, money or permissions: read as the sensitive paths are. */
const SENSITIVE_WORDS = /\b(auth|authentication|authorization|oauth|saml|sso|jwt|passwords?|credentials?|secrets?|payments?|billing|permissions?|encryption|crypto)\b/giu;

/**
 * Owner decision D5 (G1206-285): a change that removes or skips an access check, or exposes another customer's or personal data, is High, which brings the High approval rules with it. The words are
 * fixed (never a model's own label) and only ever raise the tier. Three shapes: a name for the hole ("authentication bypass", "unauthenticated"), a verb that takes a check away beside the check
 * ("remove the login check"), and a verb that lets data out beside whose data it is ("return other tenants' orders", "expose personal data"). A sentence that says it must NOT happen is not a match.
 */
const ACCESS_NOUN = "(?:auth(?:entication|orization|orisation|n|z)?|log[- ]?in|sign[- ]?in|session|permission|role|ownership|tenant(?:[_ ]?id)?|access|api[- ]?key|token|jwt|credential|csrf|mfa|2fa|rbac|acl|admin)s?";
const TAKE_AWAY = "(?:remov|skip|disabl|drop|delet|omit|bypass|circumvent|weaken|relax|loosen|turn(?:s|ed|ing)? off|switch(?:es|ed|ing)? off|get(?:s|ting)? rid of|comment(?:s|ed|ing)? out|short-circuit|ignor|stop(?:s|ped|ping)? (?:check|enforc|verif|requir)|no longer (?:check|enforc|verif|requir))\\w*";
const CHECK_WORD = "(?:checks?|checking|guards?|middleware|requirements?|gates?|verification|validation|filters?|filtering|enforcement|restrictions?|protection|controls?|decorators?|signatures?|expiry|expiration|scop(?:e|es|ing)|clauses?|isolation)";
/** Access words that are a check on their own, so taking one away needs no "check" after it ("skip auth", "disable CSRF", "turn off row-level security"). Not "session" or "role": "delete the session cookie" is not a hole. */
const CHECK_NOUN = "(?:auth(?:entication|orization|orisation|n|z)?|log[- ]?in requirement|permissions|csrf(?: protection)?|mfa|2fa|access control|permission checks?|row[- ]level security|rls|tenant (?:scoping|filter(?:ing)?|isolation)|ownership checks?)";
const LET_OUT = "(?:expos|leak|reveal|return|serv|dump|list|send|disclos|publish|show|display|read|fetch|give|allow)\\w*";
const OTHERS_DATA = "(?:(?:other|another|different)[- ](?:tenants?|customers?|compan(?:y|ies)|organi[sz]ations?|accounts?|users?|clients?)|(?:all|every|any)[- ](?:tenants?|customers?|compan(?:y|ies)|organi[sz]ations?)|(?:every|any) (?:user|customer|member)'s)";
const PERSONAL_DATA = "(?:pii|personal(?:ly identifiable)? (?:data|information|details)|(?:customer|user|member|client)s?'? (?:e-?mails?|e-?mail addresses|phone numbers|addresses)|e-?mail address(?:es)?|phone numbers|home addresses|social security numbers|passport numbers|dates? of birth|credit card numbers|card numbers)";
/** Each pattern below is one shape of an opened door; a negation just before its match rules that match out (`ruledOut`), one inside it ("do not check permissions", "with no auth") is the hole. */
const holes: RegExp[] = [];
const hole = (pattern: RegExp): void => { holes.push(pattern); };
// A name for the hole.
hole(/\b(?:unauthenticated|unauthori[sz]ed (?:access|requests?|callers?|users?)|anonymous(?:ly)? (?:access|read|call|request|users?|callers?|visitors?)s?|auth(?:entication|orization|orisation)?[- ](?:bypass|hole|gap)|(?:login|sign-?in|access)[- ]bypass|privilege escalation|cross-tenant|tenant (?:leak|isolation)|back-?door|accept\w* (?:expired|invalid|unsigned|forged|any) (?:tokens?|jwts?|sessions?|signatures?|api[- ]?keys?)|hard-?cod\w* (?:\w+ ){0,2}?(?:admin |root |master )?(?:tokens?|passwords?|credentials?|api[- ]?keys?))\b/giu);
// Framework words for "no sign-in here": `skipAuth`, `allowAnonymous`, `permitAll`, `AllowAny`, `authRequired: false`, `public: true`.
hole(/\b(?:skip_?auth\w*|no_?auth\b|allow_?anonymous|permit_?all|allow_?any\b|auth(?:_?required|enticate)?\s*[:=]\s*false|(?:is_?)?public\s*[:=]\s*true)/giu);
// A check taken away: "remove the login check", "skip the permission checks", "comment out requireAuth()", "remove the @login_required decorator".
hole(new RegExp(`\\b${TAKE_AWAY}(?:\\W+\\w+){0,5}?\\W+@?\\w*${ACCESS_NOUN}\\w*(?:\\(\\))?\\W+(?:\\w+\\W+)?${CHECK_WORD}\\b`, "giu"));
hole(new RegExp(`\\b${TAKE_AWAY}(?:\\W+\\w+){0,3}?\\W+${CHECK_NOUN}\\b`, "giu"));
hole(new RegExp(`\\b${TAKE_AWAY}(?:\\W+\\w+){0,3}?\\W+@?(?:require_?auth\\w*|login_?required|is_?admin|auth_?guard|authenticate|authorize|check_?permissions?|ensure_?logged_?in)\\b`, "giu"));
// The same in the passive: "the login check is removed", "auth is disabled", "permission checks are no longer enforced" (a bare "session" or "token" is not: "the session is deleted on logout").
hole(new RegExp(`\\b(?:${CHECK_NOUN}(?:\\W+${CHECK_WORD})?|${ACCESS_NOUN}\\W+${CHECK_WORD})\\W+(?:is|are|will be|gets?|got|was|were|has been|have been)\\W+(?:\\w+\\W+)?(?:${TAKE_AWAY}|not (?:needed|required|enforced|checked)|no longer (?:needed|required|enforced|checked))`, "giu"));
// A negation that is itself the hole: "do not check permissions", "stop checking the caller's role", "we don't need the login check".
hole(new RegExp(`\\b(?:do not|don't|does not|doesn't|never|no need to|stop(?:s|ped|ping)?)\\W+(?:\\w+\\W+)?(?:check|verify|validat|enforc|requir)\\w*\\W+(?:\\w+\\W+){0,3}?${ACCESS_NOUN}\\b`, "giu"));
hole(new RegExp(`\\b(?:do not|don't|does not|doesn't|no longer) need\\w*\\W+(?:\\w+\\W+){0,2}?${ACCESS_NOUN}(?:\\W+${CHECK_WORD})?\\b`, "giu"));
// A bypass, or a request that needs no sign-in.
hole(new RegExp(`\\bbypass(?:es|ed|ing)?\\W+(?:\\w+\\W+){0,3}?${ACCESS_NOUN}\\b`, "giu"));
hole(/\bwithout\W+(?:a |an |any |the |valid |being )?(?:log(?:ging)?[- ]?in|sign(?:ing)?[- ]?in|auth\w*|credentials?|session|api[- ]?key|tokens?|permission checks?|access checks?|checking (?:\w+ ){0,2}?(?:ownership|permissions?|roles?|tenants?|access))\b/giu);
hole(/\b(?:with )?no (?:log[- ]?in|sign-?in|auth(?:entication|orization)?|access checks?|permission checks?|ownership checks?)\b(?!\W+(?:\w+\W+)?(?:is|are|gets?|will|was|were)\b)/giu);
hole(/\bno (?:log[- ]?in|sign-?in|auth(?:entication|orization)?|tokens?|credentials?)(?: is| are)? (?:required|needed|checked)\b/giu);
hole(/\bneeds? no (?:log[- ]?in|sign-?in|auth\w*|tokens?|credentials?|api[- ]?key)\b/giu);
// An open door to the outside: "a public endpoint returning all orders", "make the S3 bucket public".
hole(/\b(?:public|open|anonymous)\W+(?:\w+\W+){0,2}?(?:endpoint|route|api|url|page|link)s?\W+(?:\w+\W+){0,3}?(?:all|every|any)\b/giu);
hole(/\b(?:make|makes|making|made|set|sets|setting|mark|marks|marking|marked|turn|turns|turning|turned)\W+(?:\w+\W+){0,3}?(?:bucket|table|endpoint|route|api|object|blob|container|database|dashboard)s?\W+(?:\w+\W+)?(?:public|public-read|world-readable)\b/giu);
// Data let out: "return other tenants' orders", "expose personal data", "list every user's email address".
hole(new RegExp(`\\b${LET_OUT}\\b(?:\\W+\\w+){0,6}?\\W+${OTHERS_DATA}`, "giu"));
hole(new RegExp(`\\b(?:expos|leak|reveal|disclos|publish|return|dump|list|log)\\w*\\b(?:\\W+\\w+){0,6}?\\W+${PERSONAL_DATA}\\b`, "giu"));
const OPENS_ACCESS_OR_DATA: readonly RegExp[] = holes;
/** Words just before a match that rule it out ("must not bypass login", "never expose other tenants' orders", "nothing skips the permission check"). */
const RULED_OUT = /\b(?:not|never|no|nothing|nobody|no one|no longer needs?|cannot|can't|won't|don't|doesn't|isn't|aren't|so that no|ensures? (?:that )?no|make sure (?:that )?no)\b/iu;
/** Words that rule out only what comes right after them ("avoid skipping auth"); "to avoid slowness we skip the permission check" is still a match. */
const RULED_OUT_NEXT = /\b(?:avoid(?:s|ing)?|prevent(?:s|ing)?|forbid(?:s|den)?|block(?:s|ing)?|refuse(?:s|d)? to)\s*$/iu;
/** Where a clause starts: a negation in another clause ("must not bypass login, but we skip the permission check") says nothing about this one. */
const CLAUSE_START = /(?:[,:;()\u2013\u2014]|\s-\s|\b(?:but|and|then|so|while|whereas|however|instead|also)\b)/giu;
/** How many words before a match a negation may stand and still rule it out ("we must never, under any flag, skip auth" is read; a negation five clauses back is not). */
const RULED_OUT_WORDS = 4;

/** Whether the words just before this match (in its own clause, at most `RULED_OUT_WORDS`) rule it out. A negation inside the match is not read: there it is the hole. */
function ruledOut(sentence: string, index: number): boolean {
  const before = sentence.slice(0, index);
  const clauseStart = Math.max(0, ...[...before.matchAll(CLAUSE_START)].map((match) => match.index + match[0].length));
  const words = before.slice(clauseStart).trim().split(/\s+/u).filter((word) => word !== "").slice(-RULED_OUT_WORDS).join(" ");
  return RULED_OUT.test(words) || RULED_OUT_NEXT.test(before);
}

/**
 * Whether any of these texts removes or skips an access check, or exposes another customer's or personal data (D5). Sentence by sentence and match by match, so a negation rules out only the match it
 * stands just before: "must not bypass login, but we skip the permission check" is still a match. This is a floor over the plan's own words (only ever raises); it is not a classifier, and plain
 * paraphrases outside these patterns (another language, a hole described only by its code) are left to the plan check's blocking points, which are read the same way.
 */
export function opensAccessOrData(texts: readonly string[]): boolean {
  return texts.some((text) => text.split(/(?<=[.!?;\n])\s+/u).some((sentence) => OPENS_ACCESS_OR_DATA.some((pattern) =>
    [...sentence.matchAll(pattern)].some((hit) => !ruledOut(sentence, hit.index)))));
}

/** The texts the approval gate reads for an opened door: the plan's document, the request, and the plan check's blocking points that still stand. The card reads the same, so its label matches the gate. */
export function planOpensAccess(input: { loaded: LoadedDocument | undefined; workflow: Partial<Pick<WorkflowSnapshot, "critique">>; requestText?: string | undefined }): boolean {
  return planFactsOf(input.loaded).accessChange === true
    || opensAccessOrData([...(input.loaded === undefined ? [] : [input.loaded.markdown]), ...(input.requestText === undefined ? [] : [input.requestText]), ...standingBlockingTexts(input.workflow.critique)]);
}

/**
 * The floor the core computes itself (owner decision c): what ANY of the plan's text or the request names, not only the paths the planner cites as evidence: paths (with or without an
 * extension), known files with no directory (`Dockerfile`, `Jenkinsfile`, `CODEOWNERS`; a `Makefile` is at least medium), words for infrastructure, IAM, migrations, sign-in, secrets, money and
 * permissions, their count, and the cost estimate where there is one, with Cloud's rules for sensitive paths and size. It reads nothing the planner claims about proof, so a plan cannot lower it.
 */
export function planRiskFloor(input: { texts: readonly string[]; costHighUsd?: number | undefined }): DecisionRisk {
  const found = input.texts.flatMap((text) => [...pathsIn(text), ...(text.match(SLASH_TOKEN) ?? [])]);
  const named = input.texts.flatMap((text) => [...text.matchAll(NAMED_FILE)].map((match) => match[1]!.toLowerCase()));
  const infra = input.texts.flatMap((text) => [...text.matchAll(INFRA_WORDS)].map((match) => `infra/${match[1]!.toLowerCase()}`));
  const sensitive = input.texts.flatMap((text) => [...text.matchAll(SENSITIVE_WORDS)].map((match) => `auth/${match[1]!.toLowerCase()}`));
  const files = [...new Set([...found, ...named, ...infra, ...sensitive])];
  const tier = riskTierOf("approve_plan", { plan: { files, untestedClaims: 0, unread: false, ...(opensAccessOrData(input.texts) ? { accessChange: true } : {}), ...(input.costHighUsd === undefined ? {} : { costHighUsd: input.costHighUsd }) } }).risk;
  return input.texts.some((text) => MAKEFILE.test(text)) ? raiseRisk(tier, "medium") : tier;
}

/** The tier of the plan waiting for approval: what the planner's own document says, raised (never lowered) to the core's floor. */
export function gradePlanRisk(input: { loaded: LoadedDocument | undefined; workflow: Pick<WorkflowSnapshot, "designReview"> & Partial<Pick<WorkflowSnapshot, "critique">>; requestText?: string | undefined; costHighUsd?: number | undefined }): DecisionRisk {
  const facts = planFactsOf(input.loaded, input.workflow);
  const planner = planRiskOf(facts, input.costHighUsd);
  // The plan check's blocking points that still stand are read for an opened door too (D5): a blocking security point is High whatever the plan's own words say.
  const blocking = standingBlockingTexts(input.workflow.critique);
  const floor = planRiskFloor({ texts: [...(input.loaded === undefined ? [] : [input.loaded.markdown]), ...(input.requestText === undefined ? [] : [input.requestText]), ...blocking], costHighUsd: input.costHighUsd });
  return bumpForSetupChanges(raiseRisk(planner, floor), facts.setupChange);
}
