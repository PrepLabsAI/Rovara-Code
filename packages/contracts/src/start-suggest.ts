// The web start box's path suggestion (lead 4 J3; DEC 173, smart Just answer plan 1.3): the SAME first look the Slack intake takes at a plain request, for the "What do you need?" box.
//
//   POST /v1/app/projects/{project}/code/suggest     { requestId, text }  ->  { kind, classifier, pick, smallTalk? }
//
// The suggestion only suggests: it starts nothing, stores nothing and spends nothing on small talk. The person's own press of a button starts a task (`POST .../code`) or asks a question (`POST .../answers`).
// The text is untrusted: it reaches the classifier model inside the same fenced prompt Slack uses (requestRouterPrompt), and the model's own reason is never returned. Nothing the caller sent is echoed back.
import { z } from "zod";
import { REQUEST_ROUTE_KINDS } from "./slack-routing.js";
import type { RequestRouteKind } from "./slack-routing.js";

/** The route the web door calls (hosted core and `rovara up`): POST, body `StartSuggestRequest`, answer `StartSuggestResponse`. `{project}` is the project's name. */
export const START_SUGGEST_ROUTE_PATH = "/v1/app/projects/{project}/code/suggest";

/** The longest text the start box sends (the same limit as starting work). */
export const START_SUGGEST_TEXT_MAX = 4_000;
/** Suggestions allowed per person per project per hour (the counter is stored for each project and person; each may cost one small classifier call). PLACEHOLDER: named so the owner can tune it. */
export const START_SUGGESTS_PER_PERSON_PER_HOUR = 60;
/** Typing hints (a request that says `hint: true`) are asked for as a person types, so they do not take places from the 60 above (G1206-278: they used them up and the press of Start then found none). They have an allowance of their own, also per person per project per hour, because each hint is a paid model call (the box already waits for a pause and skips small edits); a hint over it is answered "unavailable", never refused. */
export const START_HINTS_PER_PERSON_PER_HOUR = 60;
/** The classifier is waited for at most this long; then the suggestion says the classifier failed. A reasoning model thinks before it answers, so this is longer than the Slack router's own 4 seconds (G1206-278). */
export const START_SUGGEST_TIMEOUT_MS = 8_000;

const NO_CONTROL_BUT_NEWLINES = /^(?:[^\p{Cc}\p{Cf}]|\n)*$/u;

export const StartSuggestRequestSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  text: z.string().trim().min(1).max(START_SUGGEST_TEXT_MAX).regex(NO_CONTROL_BUT_NEWLINES),
  /** The box asks while the person is still typing: the call does not take one of the person's suggestion places (`START_HINTS_PER_PERSON_PER_HOUR`). Absent: the press of Start, as it always was. */
  hint: z.boolean().optional(),
}).strict();
export type StartSuggestRequest = z.infer<typeof StartSuggestRequestSchema>;

/** What the first look found: small talk (no model), one of the classifier's four kinds, or `unknown` (no usable classification). */
export const START_SUGGEST_KINDS = ["small_talk", "unknown", ...REQUEST_ROUTE_KINDS] as const;
export type StartSuggestKind = (typeof START_SUGGEST_KINDS)[number];
/** How the classification went: `ok` (or small talk, which needs none), `unavailable` (no classifier is set up here: nothing was asked), `failed` (it was asked and timed out or answered something unusable). */
export const START_SUGGEST_CLASSIFIERS = ["ok", "unavailable", "failed"] as const;
export type StartSuggestClassifier = (typeof START_SUGGEST_CLASSIFIERS)[number];
/** The path the box preselects: answer the question, start Quick, or start Full. */
export const START_SUGGEST_PICKS = ["answer", "quick", "full"] as const;
export type StartSuggestPick = (typeof START_SUGGEST_PICKS)[number];
export const START_SMALL_TALK_KINDS = ["greeting", "thanks", "help", "ack"] as const;

export const StartSuggestResponseSchema = z.object({
  kind: z.enum(START_SUGGEST_KINDS),
  classifier: z.enum(START_SUGGEST_CLASSIFIERS),
  pick: z.enum(START_SUGGEST_PICKS),
  /** Only for small talk: which kind, so the page can say its own fixed words. No model was asked. */
  smallTalk: z.enum(START_SMALL_TALK_KINDS).optional(),
}).strict().superRefine((value, context) => {
  // The shape the website's strict reader accepts (Cloud `suggestObject`), kept here so Code can never send one it would refuse (INTAKE-ANSWER-1207: `unknown` with pick `quick` made every failed
  // classification a "Couldn't suggest a path" error, and the box then offered Just answer for a plain edit). `unknown` means no usable classification: never `ok`, and the stand-in pick is `answer`.
  // Every other kind is a real classification (`ok`) that suggests exactly the path its kind names.
  // The reader also pins small talk (ok, answer, a known `smallTalk`) and refuses a `smallTalk` on any other kind.
  if (value.kind === "small_talk") {
    if (value.classifier !== "ok" || value.pick !== "answer" || value.smallTalk === undefined) context.addIssue({ code: "custom", message: "small talk is ok, answers, and says which kind" });
    return;
  }
  if (value.smallTalk !== undefined) context.addIssue({ code: "custom", message: "only small talk says which kind" });
  if (value.kind === "unknown") {
    if (value.classifier === "ok" || value.pick !== "answer") context.addIssue({ code: "custom", message: "an unusable classification is never ok and its stand-in pick is answer" });
    return;
  }
  if (value.classifier !== "ok" || pickOfKind(value.kind) !== value.pick) context.addIssue({ code: "custom", message: "a classification suggests exactly the path its kind names" });
});
export type StartSuggestResponse = z.infer<typeof StartSuggestResponseSchema>;

/** The words the route says, fixed in code. */
export const START_SUGGEST_WORDS = {
  projectNotFound: "project not found",
  rate: "You've asked for a lot of suggestions lately. Try again a little later.",
  unavailable: "Couldn't suggest a path just now.",
  badRequest: "A suggestion needs a request ID and 1 to 4,000 characters of text.",
} as const;

/**
 * Whether the words ask for a change: they name a file (a path, or a name with an extension) or begin with an action. A question is never one. The web start box uses this reading itself when a classification failed, so that a clear
 * change request is never offered "Just answer" (G1206-278); Code's own first look at a plain edit is `obviousSmallChange`.
 */
export function namesAChange(text: string): boolean {
  const words = text.trim();
  if (words === "" || /\?\s*$/u.test(words)) return false;
  if (/(?:^|[\s"'`(])(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7}(?=$|[\s"'`),.:;])/u.test(words) && /[A-Za-z]/u.test(words)) return true;
  return /^(?:please\s+)?(?:add|fix|update|change|rename|remove|delete|create|write|implement|refactor|replace|move|bump|document|edit|make|set|upgrade|migrate|extract|convert|drop|append|insert)\b/iu.test(words);
}

/** Words that say a request is broad, so it is never read as one obvious small edit. */
const BROAD_WORDS = /\b(?:all|every|everything|each|entire|whole|across|everywhere|throughout|feature|features|system|architecture|redesign|rewrite|refactor|migrate|migration|overhaul|new\s+(?:page|service|module|api|endpoint|component|screen|library|framework))\b/iu;
const EDIT_VERBS = /^(?:please\s+)?(?:add|append|insert|fix|update|change|rename|remove|replace|bump|edit|correct|set)\b/iu;
/**
 * Words that make a plain edit worth the classifier's (or a person's) second look, so the rule never settles them as "small": security and access (auth, secrets, keys, permissions), CI, deploy and infrastructure,
 * money, data and schema changes, deletions, a request that carries on ("then", "also"), and a question that happens to start with an edit verb ("Set me straight on how ...").
 */
const NEEDS_A_CLOSER_LOOK = /\b(?:auth\w*|login|logout|sign[\s-]?in|sessions?|cookies?|jwt|admin\w*|saml|mfa|2fa|permissions?|iam|roles?|polic(?:y|ies)|secrets?|passwords?|passwd|credentials?|tokens?|api[\s_-]?keys?|access[\s_-]?keys?|private[\s_-]?keys?|encrypt\w*|decrypt\w*|secur\w*|vulnerab\w*|bypass\w*|csrf|cors|oauth|sso|ssh|certs?|certificates?|tls|ssl|ci|cd|pipelines?|workflows?|deploy\w*|releas\w*|infra\w*|terraform|docker\w*|kubernetes|k8s|helm|cdk|production|billing|payments?|charg\w+|refunds?|invoices?|migrations?|schema|databases?|db|sql|delete|drop|purge|wipe|destroy|truncate|rate[\s_-]?limits?|then|also|afterwards?|explain\w*|how|why|whether|describe|tell|show)\b/iu;
/** Files whose change is never "plain": CI, container and infrastructure files, environment and credential files, key material, SQL. */
const SENSITIVE_FILES = /(?:^|[\s"'`(/])(?:\.github|\.gitlab-ci\S*|\.circleci|\.env\S*|\.npmrc|\.pypirc|\.netrc|dockerfile\S*|docker-compose\S*|jenkinsfile|codeowners|[\w.-]+\.(?:tf|tfvars|pem|key|p12|pfx|crt|cer|sql)|id_rsa\S*|secrets?\S*|credentials?\S*)(?=$|[\s"'`),.:;/])/iu;
/** "Remove README.md": taking a whole file away is not a small edit. */
const WHOLE_FILE_REMOVAL = /^(?:please\s+)?remove\s+(?:the\s+)?(?:(?:file|files|folder|directory|dir)\s+)?["'`(]?(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z]\w{0,7}["'`)]?\s*[.,]?$/iu;
const FILE_NAME = /(?:^|[\s"'`(])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s"'`),.:;])/gu;

/**
 * A rule-based first look for the plainest requests (no model): short, begins with a small edit verb, names one or two files, asks no question and says nothing broad ("Add one line to the end of README.md").
 * It is the same kind of free first look as small talk: it costs nothing, works when the classifier cannot be reached, and only SUGGESTS Quick (the person's press still starts the task). Anything less plain
 * goes to the classifier as before.
 */
export function obviousSmallChange(text: string): boolean {
  const words = text.trim();
  if (words === "" || words.length > 400 || words.includes("?") || !EDIT_VERBS.test(words) || BROAD_WORDS.test(words)
    || NEEDS_A_CLOSER_LOOK.test(words) || SENSITIVE_FILES.test(words) || WHOLE_FILE_REMOVAL.test(words)) return false;
  const files = new Set([...words.matchAll(FILE_NAME)].map((match) => match[1]!.toLowerCase()).filter((name) => /[A-Za-z]/u.test(name)));
  return files.size >= 1 && files.size <= 2;
}

/**
 * The path a classification suggests (the same sorting Slack's card uses): a question is answered; a small change suggests Quick; a large change suggests Full; unclear is answered first (the answer ends in one "Start a
 * Quick task" button). When the classifier is not usable the suggestion is `unknown` with the stand-in pick `answer`, and the page (which reads `classifier`, not `pick`, then) leaves the choice to the person; words that name a change (`namesAChange`) are offered as the change there.
 */
export function pickOfKind(kind: RequestRouteKind): StartSuggestPick {
  switch (kind) {
    case "small_change": return "quick";
    case "large_change": return "full";
    case "question":
    case "unclear": return "answer";
  }
}
