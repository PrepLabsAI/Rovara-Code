// "How we work" (H5): what a project's process looks like as a person reads it. `GET /v1/app/projects/{p}/how-we-work` answers one stage at a time, with six rows each (who does it, what it
// knows, what it may do, what it checks, what it keeps as evidence, who approves) and every value marked with where it comes from: Rovara's built-in process, the company's guardrails, or the
// project. A value can also be locked: the project cannot change it (the company's rule, or a Rovara safety fact). Browser-safe: nothing here imports a Node module. Every string and list is
// bounded, and the UI renders every text as plain text.
import { z } from "zod";
import { AGENT_STEP_KINDS, CODING_STEP_KINDS, INSTRUCTIONS_MAX_BYTES, MAX_RECIPE_STEPS } from "./agent-recipe.js";
import { forwardReader } from "./forward-reader.js";
import { HowWeWorkTrackRecordsSchema } from "./how-we-work-track-record.js";

/** Where a value comes from. */
export const HowWeWorkSourceSchema = z.enum(["rovara", "company", "project"]);
export type HowWeWorkSource = z.infer<typeof HowWeWorkSourceSchema>;

/** Who locked a value: the company's guardrails, or a fact Rovara keeps for safety. */
export const HowWeWorkLockerSchema = z.enum(["company", "rovara"]);

/** The most characters one instruction layer can have (the layer's own limit is in bytes, which is never fewer). */
export const HOW_WE_WORK_INSTRUCTION_MAX = INSTRUCTIONS_MAX_BYTES;
/** The most characters of any other line, model name or tool name. */
export const HOW_WE_WORK_LINE_MAX = 400;
export const HOW_WE_WORK_TOOL_MAX = 64;
export const HOW_WE_WORK_TOOLS_MAX = 40;
export const HOW_WE_WORK_STAGES_MAX = MAX_RECIPE_STEPS;
export const HOW_WE_WORK_LAYERS_MAX = 16;
export const HOW_WE_WORK_ITEMS_MAX = 80;
export const HOW_WE_WORK_NOTE_MAX = 200;
/** The most unread CI steps the check stage lists. */
export const HOW_WE_WORK_UNREAD_MAX = 20;

/** What the start box and the check stage say when no check is set up for a project: results are not verified automatically, and during the task Rovara looks for the repo's tests, runs them, and adds tests for the change if there are none. */
export const HOW_WE_WORK_NO_CHECKS_WORDS = "No checks are set up for this project, so Rovara can't verify results automatically. During the task it will look for the repo's tests and run them, and add tests for the change if there are none.";

/** What a reviewing stage (plan check, code and security review) says about the project's rules, word for word. */
export const HOW_WE_WORK_REVIEWER_NOTE = "Project rules apply to Understand, Plan and Build. Reviewers only follow rules written for them.";

/** What the pull request stage says about rules written for it (nothing reads them yet); also the words a process layer's write of them is refused with. */
export const HOW_WE_WORK_UNUSED_STAGE_NOTE = "Rules for this stage aren't used yet.";

/** A project repository's name, and a project rule's id, as the view says them. */
const HOW_WE_WORK_REPO = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const HOW_WE_WORK_RULE_ID = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/u);
/** Where a project rule is from on a hosted project: the repository's own file ("repo") or a rule saved in the app ("app"). Absent where the project's rules are only the file's (as before). */
export const HowWeWorkRuleOriginSchema = z.enum(["repo", "app"]);
export type HowWeWorkRuleOrigin = z.infer<typeof HowWeWorkRuleOriginSchema>;
/** What the page says where the repository's file and the app both give instructions in the same place: both are told to the agent, so a person should check they agree. */
export const HOW_WE_WORK_OVERLAP_NOTE = "The repository's file and Rovara both give instructions here. The agent is told both; check they agree.";

/** A value and where it comes from. `lockedBy` is there exactly when `locked` is true. */
function marked<T extends z.ZodType>(value: T) {
  return z
    .object({ value, source: HowWeWorkSourceSchema, locked: z.boolean(), lockedBy: HowWeWorkLockerSchema.optional() })
    .strict()
    .refine((entry) => entry.locked === (entry.lockedBy !== undefined), { message: "lockedBy is there exactly when locked is true", path: ["lockedBy"] });
}

/** The repository file a rule was read from (its path, as the repository names it), and when a check runs (one fixed phrase). */
const HOW_WE_WORK_FILE = z.string().min(1).max(200);
export const HOW_WE_WORK_WHEN_MAX = 80;
/** What a rule that was made from a lesson says of it: the lesson's title and the day the rule was made (UTC, YYYY-MM-DD). A rule that was not made from a lesson has none. */
export const HowWeWorkFromLessonSchema = z.object({ title: z.string().min(1).max(80), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) }).strict();
export type HowWeWorkFromLesson = z.infer<typeof HowWeWorkFromLessonSchema>;
/** The words a check's `when` says: a required check (saved in the project's Environment) runs on every task; an optional one runs when a person picks it for a task. */
export const HOW_WE_WORK_WHEN_WORDS = { every: "Every task", picked: "When picked for a task" } as const;

/**
 * A value that may be for one repository of the project (per-repository scoping): `repo` is the project repository's name, absent for the whole project. `id` is a project rule's own id (the rule the app keeps), absent
 * for everything else. `from` says where a project rule is from, on a hosted project (see `HowWeWorkRuleOriginSchema`). `file` is the repository file a rule was read from (the playbook file); `fromLesson` is the lesson a rule was made from;
 * `when` is when a saved check runs (`HOW_WE_WORK_WHEN_WORDS`). A reader that does not know them ignores them: absent reads as before, and a value Code does not hold is never filled in.
 */
function markedScoped<T extends z.ZodType>(value: T) {
  return z
    .object({
      value, source: HowWeWorkSourceSchema, locked: z.boolean(), lockedBy: HowWeWorkLockerSchema.optional(), repo: HOW_WE_WORK_REPO.optional(), id: HOW_WE_WORK_RULE_ID.optional(), from: HowWeWorkRuleOriginSchema.optional(),
      file: HOW_WE_WORK_FILE.optional(), fromLesson: HowWeWorkFromLessonSchema.optional(), when: z.string().min(1).max(HOW_WE_WORK_WHEN_MAX).optional(),
    })
    .strict()
    .refine((entry) => entry.locked === (entry.lockedBy !== undefined), { message: "lockedBy is there exactly when locked is true", path: ["lockedBy"] });
}

const LineSchema = z.string().max(HOW_WE_WORK_LINE_MAX);
const InstructionSchema = z.string().max(HOW_WE_WORK_INSTRUCTION_MAX);
const StepIdSchema = z.string().min(1).max(24);
const markedLines = z.array(marked(LineSchema)).max(HOW_WE_WORK_ITEMS_MAX);
/** The lines of the check stage: a check the project's rules list may be for one repository. */
const markedScopedLines = z.array(markedScoped(LineSchema)).max(HOW_WE_WORK_ITEMS_MAX);

export const HowWeWorkStageSchema = z
  .object({
    id: StepIdSchema,
    name: z.string().min(1).max(HOW_WE_WORK_LINE_MAX),
    kind: z.enum([...CODING_STEP_KINDS, ...AGENT_STEP_KINDS]),
    who: z
      .object({
        model: marked(LineSchema.nullable()),
        thinking: marked(LineSchema.nullable()),
        differentCompanyFrom: marked(z.array(StepIdSchema).max(HOW_WE_WORK_STAGES_MAX)),
        /** SH34, a review stage only and only where the install switch `cr` is on: the project's `review.otherCompany` (off, shadow or on; the same three words as `SECOND_REVIEW_MODES` in second-review.ts, which is not part of the browser entry, so they are written out here), a company lock marked locked. Absent otherwise. */
        secondOpinion: marked(z.enum(["off", "shadow", "on"])).optional(),
      })
      .strict(),
    knows: z
      .object({
        /** The instruction layers this stage is given, in order. */
        instructions: z.array(markedScoped(InstructionSchema)).max(HOW_WE_WORK_LAYERS_MAX),
        /** Set on a stage that checks work: what the project's rules do not reach. */
        note: z.string().max(HOW_WE_WORK_NOTE_MAX).optional(),
      })
      .strict(),
    may: z
      .object({
        tools: marked(z.array(z.string().min(1).max(HOW_WE_WORK_TOOL_MAX)).max(HOW_WE_WORK_TOOLS_MAX).nullable()),
        readOnly: z.boolean(),
      })
      .strict(),
    checked: z.object({ items: markedScopedLines }).strict(),
    evidence: z.object({ items: markedLines }).strict(),
    approves: z.object({ items: markedLines }).strict(),
    /**
     * What the stage has earned in the last 30 days (v1.2 track record): the plan check, the review (one record for code review, one for security review) and the tests carry it. Left out when it
     * could not be read: the card then shows no record, never a zero. The PR risk claim is never part of it.
     */
    trackRecord: HowWeWorkTrackRecordsSchema.optional(),
    /**
     * The check stage only (never quietly unverified): whether Rovara has any test or check it can run for this project (from the saved setups and the free scan's detectors; absent: it could not tell), and the CI steps it could not
     * read (shell-syntax steps, non-GitHub CI), each on one line. Left out when it could not tell (the code host could not be read): the page then says nothing, never a zero.
     */
    checkCoverage: z.object({ runnable: z.boolean().optional(), unread: z.array(z.string().min(1).max(HOW_WE_WORK_LINE_MAX)).max(HOW_WE_WORK_UNREAD_MAX) }).strict().optional(),
  })
  .strict();
export type HowWeWorkStage = z.infer<typeof HowWeWorkStageSchema>;

export const HowWeWorkViewSchema = z
  .object({
    project: z.string().min(1).max(HOW_WE_WORK_LINE_MAX),
    playbookRevision: z.number().int().min(0),
    process: z
      .object({
        kind: z.enum(["builtin", "project_process"]),
        agentId: z.string().min(1).max(HOW_WE_WORK_LINE_MAX),
        version: z.number().int().min(1).optional(),
        draftRevision: z.number().int().min(0).optional(),
        /**
         * Set while the playbook still runs the built-in and the project already has a process layer: where its draft is, and its current version when it has published one (the
         * project was set back to the built-in, or the first version's playbook write was lost). The project does not run that version.
         */
        draftLayer: z.object({ agentId: z.string().min(1).max(HOW_WE_WORK_LINE_MAX), draftRevision: z.number().int().min(0), currentVersion: z.number().int().min(1).optional() }).strict().optional(),
        /**
         * Set when the project runs a process layer built on an older Rovara Code than the one the company has adopted (R2): the version the layer's running version builds on, and the one
         * the company adopted. Moving to it is an ordinary reviewed change to the layer's draft; running tasks keep their version.
         */
        update: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).strict().optional(),
      })
      .strict(),
    stages: z.array(HowWeWorkStageSchema).max(HOW_WE_WORK_STAGES_MAX),
    /** The project-wide rules (instruction layers that apply to the whole process), if any. */
    rules: z.array(markedScoped(InstructionSchema)).max(HOW_WE_WORK_LAYERS_MAX),
    /** Choosing a model for one stage waits for the company's model settings. */
    modelsEditable: z.literal(false),
    /**
     * What Rovara found in the project's repositories, from its free scan: each language it found, with the version the repository names when that is one plain number ("Python 3.12", "Node 20", "Go"), a repository's languages first.
     * Absent when no scan could be read or found none; never a guess.
     */
    languagesFound: z.array(z.string().min(1).max(60)).max(12).optional(),
    /** How many rules the page's `rules` left out (it holds at most `HOW_WE_WORK_LAYERS_MAX`): the file's and the app's rules first, then the rules made from lessons. Absent: none left out. */
    moreRules: z.number().int().min(1).optional(),
    /** Hosted: the places (the whole project, or a stage) where the repository's file and the rules saved in the app both give instructions. Both are told to the agent; neither is dropped. Absent: none. */
    overlaps: z.array(z.object({ scope: z.string().min(1).max(24), note: z.string().max(HOW_WE_WORK_NOTE_MAX) }).strict()).max(HOW_WE_WORK_STAGES_MAX + 1).optional(),
  })
  .strict();
export type HowWeWorkView = z.infer<typeof HowWeWorkViewSchema>;
/** A value of the view with its source: what a row shows. */
export type Marked<T> = { value: T; source: HowWeWorkSource; locked: boolean; lockedBy?: "company" | "rovara"; repo?: string; id?: string; from?: HowWeWorkRuleOrigin; file?: string; fromLesson?: HowWeWorkFromLesson; when?: string };

/** How a client reads that answer: the gateway's `requestId` beside the fields is kept, not refused (as `ProjectPlaybookResponseReaderSchema`). */
export const HowWeWorkViewReaderSchema = forwardReader(HowWeWorkViewSchema);
export type HowWeWorkViewRead = z.output<typeof HowWeWorkViewReaderSchema>;
