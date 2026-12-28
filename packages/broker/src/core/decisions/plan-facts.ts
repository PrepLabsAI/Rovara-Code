// What a plan document names, read from the document itself: the files it cites and the claims nothing proves. Copied from the hosted product's one-screen plan module (only the three readers the decision tiers need; the rest of that module belongs to the task-flow lanes).
import type { PlanClaim, PlanDocument, PlanOneScreenProofKind } from "@agentx/contracts";

const flat = (value: string): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();


/** A path as a plan names it: something with a slash or a known code extension, never a sentence's "e.g.". */
const PATH_TOKEN = /(?:[\w@.-]+\/)+[\w@.-]+\.[A-Za-z0-9]{1,6}|[\w@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|rb|cs|cpp|c|h|sql|tf|yaml|yml|json|toml|md|sh|html|css|scss|vue|svelte|swift)\b/gu;

function claimPaths(claims: readonly PlanClaim[]): string[] {
  return claims.flatMap((claim) => [
    ...(claim.evidence ?? []).flatMap((item) => (item.kind === "code" ? [item.path] : [])),
    ...claimPaths(claim.children ?? []),
  ]);
}

const cleaned = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of values.map((value) => flat(value).replace(/^\.\//u, ""))) {
    if (path === "" || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
};

/** The code a plan cites on its claims (every cited place, whether the plan changes the file or only reads it as proof). Deduplicated in first-seen order. */
export const planCitedPaths = (plan: PlanDocument): string[] => cleaned(claimPaths(plan.claims));

const workItemPaths = (plan: PlanDocument): string[] => (plan.workBreakdown?.items ?? []).flatMap((item) => `${item.title} ${item.description}`.match(PATH_TOKEN) ?? []);

/** The paths its ordered work items mention. Deduplicated in first-seen order. */
export const planWorkPaths = (plan: PlanDocument): string[] => cleaned(workItemPaths(plan));

/** The files the plan names: code it cites on a claim, then paths its ordered work items mention. Deduplicated in first-seen order. */
export function planFiles(plan: PlanDocument): string[] {
  return cleaned([...claimPaths(plan.claims), ...workItemPaths(plan)]);
}

// ---- the files a plan changes (what the approval card lists as "Files that change")
//
// A plan names the files it changes in `filesChanged` (coding plans, written by the planner). Without it the plan document carries only: `code` evidence (a file the planner READ, which may be changed or only cited as proof), the paths its ordered work items
// and its claims name, and `notChanging` (what stays as it is). The card lists and counts, and the tier reads, the narrow reading: the same places, minus anything the
// plan says stays as it is, minus folders nobody edits by hand, one path form, once each.

/** Folders that are installed, built or generated: a plan cites them as proof, never as a change. */
const NOT_EDITED = /(?:^|\/)(?:node_modules|\.git|\.venv|__pycache__|dist|coverage)(?:\/|$)/u;
/** The address of a website the plan quotes (`docs.aws.amazon.com/iam/...html`), which the path reader takes for a file. */
const WEB_ADDRESS = /^(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|aws|gov|edu)(?:\/|$)/iu;
/** A sentence (or half of one, split at "but") that says a place stays as it is. Words only: a sentence that both changes one file and keeps another is read whole, and `notChanging` is what names the kept file then. */
const STAYS = /\b(?:unchanged|not\s+(?:be\s+)?(?:change[ds]?|touch(?:ed)?|modif(?:y|ied)|edit(?:ed)?)|no\s+change|(?:without|never|\w*n['’]t|avoid(?:s|ing)?)\s+(?:chang|touch|modif|edit)\w*|untouched|leaves?\s+\S+\s+(?:as\s+is|alone)|as\s+is|stays?\s+(?:the\s+same|as)|read[- ]only|only\s+reads?)\b/iu;
/** The workspace folder of a repository: `repo/<name>/`. */
const REPO_FOLDER = /^repo\/([^/]+)\/(.+)$/u;

const sentences = (text: string): string[] => text.split(/(?<=[.!?;])\s+|\n+|,?\s+but\s+/u);
/** A word that says a place is changed: the clause that carries it names a file the plan changes. */
const CHANGES = /\b(?:append|add|insert|creat|writ|edit|updat|chang|modif|replac|renam|delet|remov|extend|rewrit|fix)\w*/iu;
/** A notChanging entry that keeps only part of a file: the rest of it, everything else in it. */
const PARTLY = /\b(?:rest\s+of|remainder\s+of|everything\s+else\s+in|otherwise|apart\s+from|other\s+than|except)\b/iu;
/** The parts of one sentence that can say different things about different files ("append X to README.md and leave package.json unchanged"). */
const clauses = (sentence: string): string[] => sentence.split(/,\s+|\s+(?:and|while|whereas|then)\s+|:\s+/u);
/** A clause that turns its change word down ("don't edit package.json", "never modify X", "avoid changing Y"): it changes nothing. */
const NEGATED = /\b(?:not|never|no|nor|without|avoid\w*)\b|n['’]t\b/iu;
/**
 * The paths in the clauses that say a file IS changed: a change word, nothing that turns it down, and no "stays as it is" in the same clause. A "stays as it is" clause that names no file of its own ("..., which stays
 * unchanged") speaks of the file just before it, so that file is not counted from the clause before.
 */
const changingPathsIn = (text: string): string[] => sentences(text).flatMap((sentence) => {
  const parts = clauses(sentence);
  return parts.flatMap((clause, index) => {
    if (!CHANGES.test(clause) || STAYS.test(clause) || NEGATED.test(clause)) return [];
    const paths = clause.match(PATH_TOKEN) ?? [];
    const next = parts[index + 1];
    return next !== undefined && STAYS.test(next) && next.match(PATH_TOKEN) === null ? paths.slice(0, -1) : paths;
  });
});
/**
 * The paths a piece of the plan's text names in the sentences that do not say the place stays as it is. A sentence that does say so still counts the files its other clauses change ("append the line to README.md and
 * leave package.json unchanged" counts README.md): a file a plan changes is never dropped because the same sentence keeps another file as it is.
 */
const changedPathsIn = (text: string): string[] => sentences(text).flatMap((sentence) => (STAYS.test(sentence) ? changingPathsIn(sentence) : sentence.match(PATH_TOKEN) ?? []));

/**
 * One path form, once each: no `./`, no folders nobody edits, no website addresses; one repository's `repo/<name>/` folder dropped when it is the only one named; a path another one ends with (the same file named without its folders) dropped.
 * `keepRepository`: the `repo/<name>/` folder is kept on every path that has one (the comparison of a finished change with the plan reads each file in its own repository; the card shows the tidied form).
 */
export function tidyFilePaths(values: readonly string[], keepRepository = false): string[] {
  const clean = cleaned(values).filter((path) => !NOT_EDITED.test(path) && !WEB_ADDRESS.test(path));
  const names = new Set(clean.flatMap((path) => REPO_FOLDER.exec(path)?.[1] ?? []));
  const plain = clean.map((path) => (names.size === 1 && !keepRepository ? REPO_FOLDER.exec(path)?.[2] ?? path : path));
  const unique = [...new Set(plain)];
  return unique.filter((path) => !unique.some((other) => other !== path && other.endsWith(`/${path}`)));
}

/**
 * The files a plan changes, for the card to list and the tier to count. When the planner named them (`filesChanged`) those are the list, tidied. A plan with none (written before the member, or that left it empty) is read:
 * where the plan says it works (claims, work items, the code it cites on a claim), without what its `notChanging` list names and without anything a sentence says stays as it is.
 */
export function planChangedFiles(plan: PlanDocument, keepRepository = false): string[] {
  const named = tidyFilePaths(plan.filesChanged ?? [], keepRepository);
  if (named.length > 0) return named;
  return derivedChangedFiles(plan, keepRepository);
}

function derivedChangedFiles(plan: PlanDocument, keepRepository: boolean): string[] {
  // A notChanging entry that keeps only PART of a file ("the rest of README.md stays as is") gives way to a clause that changes it; any other entry keeps its file off the list whatever a clause says.
  const partly = (entry: string): boolean => PARTLY.test(entry);
  const staying = cleaned(plan.notChanging.filter((entry) => !partly(entry)).flatMap((entry) => entry.match(PATH_TOKEN) ?? []));
  const stayingRest = cleaned(plan.notChanging.filter(partly).flatMap((entry) => entry.match(PATH_TOKEN) ?? []));
  const claimTexts = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.text, ...claimTexts(claim.children ?? [])]);
  const named = [
    ...claimPaths(plan.claims),
    ...claimTexts(plan.claims).flatMap(changedPathsIn),
    ...(plan.workBreakdown?.items ?? []).flatMap((item) => changedPathsIn(`${item.title}. ${item.description}`)),
  ];
  const same = (path: string, other: string): boolean => path === other || path.endsWith(`/${other}`) || other.endsWith(`/${path}`);
  // A file a clause of the plan says it changes stays on the list when `notChanging` keeps only the rest of it ("the rest of README.md stays as is" beside "append the line to README.md").
  const changing = cleaned([...claimTexts(plan.claims), ...(plan.workBreakdown?.items ?? []).map((item) => `${item.title}. ${item.description}`)].flatMap(changingPathsIn));
  const stays = (path: string): boolean => staying.some((kept) => same(path, kept)) || (stayingRest.some((kept) => same(path, kept)) && !changing.some((now) => same(path, now)));
  return tidyFilePaths(cleaned(named).filter((path) => !stays(path)), keepRepository);
}

/** Every bit of a plan's own text that may name a path: claims (and their children), risks, decisions and their options, and work items. */
export function planText(plan: PlanDocument): string {
  const claims = (list: PlanDocument["claims"]): string[] => list.flatMap((claim) => [claim.text, ...(claim.children === undefined ? [] : claims(claim.children))]);
  return [
    ...claims(plan.claims), ...plan.risks, ...plan.notChanging,
    ...plan.decisions.flatMap((decision) => [decision.question, ...decision.options.flatMap((option) => [option.label, option.consequence])]),
    ...(plan.workBreakdown?.items ?? []).flatMap((item) => [item.title, item.description]),
  ].join("\n");
}

/** The paths a plan's text names (a Markdown plan has no structure to read them from). */
export function pathsIn(text: string): string[] {
  return [...new Set((text.match(PATH_TOKEN) ?? []).map((value) => flat(value).replace(/^\.\//u, "")).filter((path) => path !== ""))];
}
/** How many top-level claims no check or scenario proves ("not planned"): the same reading as the one-screen plan's proof line. */
export function planUntestedClaims(plan: PlanDocument): number {
  return plan.claims.filter((claim) => proofKind(plan, claim) === "not_planned").length;
}
function descendantIds(claim: PlanClaim): string[] {
  return [claim.id, ...(claim.children ?? []).flatMap(descendantIds)];
}

/** How a top-level claim is proved: the strongest kind any check or scenario that names the claim (or a child of it) gives. API and browser scenarios beat a test; none is "not planned". */
function proofKind(plan: PlanDocument, claim: PlanClaim): PlanOneScreenProofKind {
  const ids = new Set(descendantIds(claim));
  const scenarios = plan.e2e?.scenarios ?? [];
  const kinds = new Set<PlanOneScreenProofKind>();
  for (const [scenarioId, proves] of Object.entries(plan.scenarioProves ?? {})) {
    if (!proves.some((id) => ids.has(id))) continue;
    const scenario = scenarios.find((item) => item.scenarioId === scenarioId);
    if (scenario === undefined) continue;
    const steps = (scenario.steps as ReadonlyArray<{ kind: string }>).map((step) => step.kind);
    const browser = steps.some((kind) => kind === "navigate" || kind === "click" || kind === "fill" || kind === "agent");
    kinds.add(browser ? "browser" : "api");
  }
  for (const check of plan.checks?.proposed ?? []) {
    if (!(plan.checks?.proves[check.id] ?? []).some((id) => ids.has(id))) continue;
    const text = `${check.label} ${check.command.executable} ${check.command.args.join(" ")}`;
    kinds.add(/\b(test|tests|pytest|vitest|jest|mocha|unittest|spec)\b/iu.test(text) ? "test" : "check");
  }
  for (const kind of ["browser", "api", "test", "check"] as const) if (kinds.has(kind)) return kind;
  return "not_planned";
}
