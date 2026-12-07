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
import { planHasSetupChanges } from "@agentx/contracts";
import type { LoadedDocument } from "../../developer/plan-document-reader.js";
import { raiseRisk } from "@agentx/contracts";
import { critiqueIsOfEarlierVersion } from "../../rovara-code/critique-lines.js";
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
export function planChangeFilesOf(loaded: LoadedDocument | undefined): string[] {
  if (loaded === undefined) return [];
  return loaded.format === "structured" ? planChangedFiles(loaded.plan) : tidyFilePaths(pathsIn(loaded.markdown));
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

/** The text of the plan check's blocking points that still stand (none when the plan was revised for them since), as `standingBlockingPoints` counts them. */
function standingBlockingTexts(critique: WorkflowSnapshot["critique"] | undefined): string[] {
  if (critique === undefined || critiqueIsOfEarlierVersion(critique)) return [];
  return (critique.critiques.at(-1)?.points ?? []).filter((point) => point.severity === "blocking").map((point) => point.text);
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
const ACCESS_NOUN = "(?:auth(?:entication|orization|orisation|n|z)?|log[- ]?in|sign[- ]?in|session|permission|role|ownership|tenant|access|api[- ]?key|token|credential|csrf|mfa|2fa|rbac|acl)s?";
const TAKE_AWAY = "(?:remov|skip|disabl|drop|delet|omit|bypass|circumvent|weaken|relax|loosen|turn(?:s|ed|ing)? off|get(?:s|ting)? rid of|comment(?:s|ed|ing)? out|short-circuit|ignor)\\w*";
const CHECK_WORD = "(?:checks?|guards?|middleware|requirements?|gates?|verification|validation|filters?|enforcement|restrictions?|protection|controls?)";
const LET_OUT = "(?:expos|leak|reveal|return|serv|dump|list|send|disclos|publish|show|display|read|fetch|give|allow)\\w*";
const OTHERS_DATA = "(?:(?:other|another|different)[- ](?:tenants?|customers?|compan(?:y|ies)|organi[sz]ations?|accounts?|users?|clients?)|(?:all|every|any)[- ](?:tenants?|customers?|compan(?:y|ies)|organi[sz]ations?))";
const OPENS_ACCESS_OR_DATA: readonly RegExp[] = [
  // A name for the hole.
  /\b(?:unauthenticated|unauthori[sz]ed (?:access|requests?|callers?|users?)|anonymous(?:ly)? (?:access|read|call|request)s?|auth(?:entication|orization|orisation)?[- ](?:bypass|hole|gap)|(?:login|sign-?in|access)[- ]bypass|privilege escalation|cross-tenant|tenant (?:leak|isolation))\b/iu,
  // A check taken away: "remove the login check", "skip the permission checks".
  new RegExp(`\\b${TAKE_AWAY}(?:\\W+\\w+){0,5}?\\W+${ACCESS_NOUN}\\W+(?:\\w+\\W+)?${CHECK_WORD}\\b`, "iu"),
  // A bypass, or a request that needs no sign-in.
  new RegExp(`\\bbypass(?:es|ed|ing)?\\W+(?:\\w+\\W+){0,3}?${ACCESS_NOUN}\\b`, "iu"),
  new RegExp(`\\bwithout\\W+(?:a |an |any |the |valid )?(?:log[- ]?in|sign[- ]?in|auth\\w*|credentials?|session|api[- ]?key|permission check|access check)\\b`, "iu"),
  /\bno (?:log[- ]?in|sign-?in|auth(?:entication|orization)?)(?: is| are)? (?:required|needed|checked)\b/iu,
  // Data let out: "return other tenants' orders", "expose personal data".
  new RegExp(`\\b${LET_OUT}\\b(?:\\W+\\w+){0,6}?\\W+${OTHERS_DATA}\\b`, "iu"),
  /\b(?:expos|leak|reveal|disclos|publish|return|dump)\w*\b(?:\W+\w+){0,6}?\W+(?:pii|personal(?:ly identifiable)? (?:data|information|details)|e-?mail addresses|phone numbers|home addresses|social security numbers|passport numbers|dates? of birth|credit card numbers|card numbers)\b/iu,
];
/** A sentence that rules the thing out ("must not bypass login") says nothing is opened. */
const RULED_OUT = /\b(?:not|never|no longer needs?|cannot|can't|won't|don't|doesn't|isn't|aren't|avoid(?:s|ing)?|prevent(?:s|ing)?|so that no|ensures? (?:that )?no|make sure (?:that )?no|rather than|instead of)\b/iu;

/** Whether any of these texts removes or skips an access check, or exposes another customer's or personal data (D5). Sentence by sentence, so a sentence that rules it out does not count. */
export function opensAccessOrData(texts: readonly string[]): boolean {
  return texts.some((text) => text.split(/(?<=[.!?;\n])\s+/u).some((sentence) => OPENS_ACCESS_OR_DATA.some((pattern) => {
    const hit = pattern.exec(sentence);
    return hit !== null && !RULED_OUT.test(sentence.slice(0, hit.index + hit[0].length));
  })));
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
