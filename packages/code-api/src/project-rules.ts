// A project's own rules, kept in the app (per-repository scoping of project rules). On a hosted install a project's rules live in Rovara's own store and are changed here, on the website; nothing is ever read from or written to
// the project's repositories once the rules are in the app (the first read copies what a repository's `.rovara/playbook.yaml` said, once, and the app's copy is the only one from then on).
//
// A rule is `{ id, text, stage?, repo? }`. Without a `stage` it is told to every stage that takes the project's rules (not the stages that check work: the plan check, the review); with one it is told to that stage only.
// Without a `repo` it is the whole project's, exactly as before; with one it applies only to work in that repository, which must be one of the project's own repositories (by name). Every save carries `requestId` (a replay
// returns the first answer and writes nothing twice) and the version the person opened (`expectedVersion`; 0 when nothing is saved yet): a different current version refuses the save as `CHANGE_STALE`.
//
// The reader is tolerant (unknown members pass through); the save request is strict. This package imports nothing of Code's: the limits and words below are the ones Code and a client both say.
import { z } from "zod";

/** At most 12 rules a project, 4,000 characters each (the file's own limit for one text), and the rules of one stage together at most 8,192 bytes as a step is told them (a step reads them as one text). */
export const PROJECT_RULE_LIMITS = { maxRules: 12, maxRuleCharacters: 4_000, maxScopeBytes: 8_192 } as const;
/** The stages a rule may be written for; the other stages of Rovara Code read no project rules. */
export const PROJECT_RULE_STAGES = ["plan", "plan_critic", "build", "review"] as const;
export type ProjectRuleStage = (typeof PROJECT_RULE_STAGES)[number];
/** A repository's name in the project (the name every repository of a project goes by, as the Environment's `{repo}`). */
export const PROJECT_RULE_REPO = /^[a-z][a-z0-9-]{0,62}$/u;

const RequestId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/u);
const RuleId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/u);

/** One rule as a client reads it. */
export const ProjectRuleSchema = z.object({
  id: RuleId,
  text: z.string(),
  stage: z.enum(PROJECT_RULE_STAGES).optional(),
  /** The project repository (by name) the rule is for; absent: the whole project. */
  repo: z.string().regex(PROJECT_RULE_REPO).optional(),
}).passthrough();
export type ProjectRule = z.infer<typeof ProjectRuleSchema>;

/** `GET` and an applied `PUT` of a project's rules. `version` 0: nothing is saved yet. `migrated`: the rules began as a copy of the repository file's, made once on the first read. */
export const ProjectRulesViewSchema = z.object({
  version: z.number().int().min(0),
  rules: z.array(ProjectRuleSchema),
  migrated: z.boolean().optional(),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
}).passthrough();
export type ProjectRulesView = z.infer<typeof ProjectRulesViewSchema>;

/** The rules to save, whole (the save replaces the list). A rule with no `id` is given one; a rule with one keeps it. */
export const ProjectRulesSaveRequestSchema = z.object({
  requestId: RequestId,
  expectedVersion: z.number().int().min(0),
  rules: z.array(z.object({
    id: RuleId.optional(),
    text: z.string().min(1).max(PROJECT_RULE_LIMITS.maxRuleCharacters * 4),
    stage: z.enum(PROJECT_RULE_STAGES).optional(),
    repo: z.string().regex(PROJECT_RULE_REPO).optional(),
  }).strict()).max(PROJECT_RULE_LIMITS.maxRules),
}).strict();
export type ProjectRulesSaveRequest = z.infer<typeof ProjectRulesSaveRequestSchema>;

export const PROJECT_RULES_WORDS = {
  stale: "These rules changed since you opened them. Reload them and try again.",
  notAllowed: "Only the project's administrator or a company owner or admin can change the project's rules.",
  notFound: "Project not found.",
  unknownRepo: "A rule names a repository that is not one of this project's repositories.",
  duplicateId: "Two rules have the same id.",
  tooLong: "A rule is over the size limit.",
  scopeTooLong: "The rules for one stage are over the size limit together.",
  empty: "A rule has no text.",
  unavailable: "The project's rules could not be reached just now; nothing was changed. Try again in a moment.",
  webOnly: "The project's rules are changed on the Rovara website, not from a tool.",
} as const;

export const PROJECT_RULES_EXAMPLE: ProjectRulesView = {
  version: 1,
  rules: [
    { id: "r1", text: "Every change adds or updates a test." },
    { id: "r2", text: "Use the repository's own formatter before you finish.", stage: "build", repo: "api" },
  ],
};
