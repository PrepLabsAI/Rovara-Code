// MB-FIELDS (mocks 12-11, Cloud's Home, How we work and Lessons screens): the fields Code names where it really holds the data, and ABSENT where it does not. What each is made from is said in its test.
import { describe, expect, it } from "vitest";
import {
  HOW_WE_WORK_WHEN_WORDS, HowWeWorkViewSchema, LessonViewSchema, PLAYBOOK_FILE_PATH, TaskViewNeedsSchema, lessonKey, type AuditEvent, type AuditSink, type OrgId, type ProjectDefinition, type TaskViewCore,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { languagesFoundOf } from "../../packages/broker/src/core/playbook/languages-found.js";
import { computeHowWeWork } from "../../packages/broker/src/core/playbook/view.js";
import { parsePlaybookText } from "../../packages/broker/src/core/playbook/file.js";
import { createPlaybookService } from "../../packages/broker/src/core/playbook/service.js";
import type { PlaybookReading, PlaybookSource } from "../../packages/broker/src/core/playbook/source.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { addTeamRule } from "../../packages/broker/src/lessons/team-rules.js";
import { seenTimesOf } from "../../packages/broker/src/lessons/view.js";
import { needsOf, taskPagePath } from "../../packages/broker/src/core/task-view/view-more.js";
import { COMPANY, definition } from "../support/task-flow-harness.js";

const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const FILE = "version: 1\nrules: WHOLE-FILE-RULE\nstages:\n  plan:\n    instructions: PLAN-FILE-RULE\n";
const repo = (name: string) => ({ name, url: `https://examplehost.test/acme/${name}`, path: `repo/${name}`, defaultBranch: "main", credentialRef: "host-app" });
const PROJECT: ProjectDefinition = { ...definition, name: "payments", repositories: [repo("api"), repo("web")] };
const settings = { revision: 0, allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [] } as never;
const fileOf = () => { const parsed = parsePlaybookText(FILE); if (!parsed.ok) throw new Error("fixture"); return parsed.file; };
const scan = (repoName: string, ecosystems: Array<[string, string]>, versions: Array<[string, string]> = [], state = "read") => ({
  repo: repoName, commit: "a".repeat(40), state, scannerVersion: "1", digest: "b".repeat(64), install: [], checks: [], browserDownloads: [], registries: [], notes: [],
  ecosystems: ecosystems.map(([id, folder]) => ({ id, folder })), versions: versions.map(([tool, spec]) => ({ tool, spec, folder: ".", source: { kind: "scan" } })),
}) as never;

describe("languagesFound: what the free scan found, and nothing it did not", () => {
  it("names each language once, with the version only when the files pin one plain number", () => {
    expect(languagesFoundOf([
      scan("api", [["python", "."], ["node", "web"]], [["python", "3.12"], ["node", ">=18"]]),
      scan("web", [["node", "."], ["go", "svc"]], [["go", "1.22"]]),
    ])).toEqual(["Python 3.12", "Node", "Go 1.22"]);
    expect(languagesFoundOf([scan("api", [["python", "."]], [["python", "3.12"]]), scan("tools", [["python", "."]], [["python", "3.11"]])])).toEqual(["Python 3.12", "Python 3.11"]);
  });
  it("a repository the scan could not read names no language; an ecosystem that is not a language is left out", () => {
    expect(languagesFoundOf(undefined)).toEqual([]);
    expect(languagesFoundOf([scan("api", [], [], "unavailable")])).toEqual([]);
    expect(languagesFoundOf([scan("api", [["docker", "."], ["make", "."]])])).toEqual([]);
  });
  it("the view carries languagesFound only when some were found, and the page parses with the view's schema", () => {
    const base = { project: "payments", playbookRevision: 0, file: undefined, definition: PROJECT, codeSettings: settings };
    expect(computeHowWeWork({ ...base, languages: ["Python 3.12"] }).languagesFound).toEqual(["Python 3.12"]);
    for (const languages of [undefined, []] as const) expect(computeHowWeWork({ ...base, ...(languages === undefined ? {} : { languages }) })).not.toHaveProperty("languagesFound");
    expect(HowWeWorkViewSchema.safeParse(computeHowWeWork({ ...base, languages: ["Node 20", "Go"] })).success).toBe(true);
  });
});

describe("rule file and check when", () => {
  it("a rule the repository's playbook file wrote says which file; Rovara's own rows and a rule kept in the app do not", () => {
    const view = computeHowWeWork({ project: "payments", playbookRevision: 0, file: fileOf(), definition: PROJECT, codeSettings: settings, appRules: [{ id: "a1", text: "APP-RULE" }] });
    expect(view.rules.find((row) => row.value === "WHOLE-FILE-RULE")).toMatchObject({ source: "project", from: "repo", file: PLAYBOOK_FILE_PATH });
    expect(view.rules.find((row) => row.value === "APP-RULE")).not.toHaveProperty("file");
    const plan = view.stages.find((stage) => stage.id === "plan")!;
    expect(plan.knows.instructions.find((row) => row.value === "PLAN-FILE-RULE")).toMatchObject({ file: PLAYBOOK_FILE_PATH });
    for (const row of [...view.rules, ...view.stages.flatMap((stage) => stage.knows.instructions)]) if (row.source !== "project") expect(row).not.toHaveProperty("file");
    expect(HowWeWorkViewSchema.safeParse(view).success).toBe(true);
  });
  it("a required check runs on every task and an optional one when it is picked; the mutation row, which is neither, says nothing", () => {
    const optional = { id: "e2e", label: "Whole project e2e", command: { cwd: "repo/api", executable: "npm", args: ["test"], timeoutSeconds: 60 } };
    const view = computeHowWeWork({ project: "payments", playbookRevision: 0, file: undefined, definition: { ...PROJECT, developerTasks: { optionalWorkflowChecks: [optional] } } as ProjectDefinition, environmentChecks: [{ label: "Unit tests" }], codeSettings: settings });
    const items = view.stages.find((stage) => stage.kind === "check")!.checked.items;
    expect(items.find((row) => row.value === "Required: Unit tests")?.when).toBe(HOW_WE_WORK_WHEN_WORDS.every);
    expect(items.find((row) => row.value === "Optional: Whole project e2e")?.when).toBe(HOW_WE_WORK_WHEN_WORDS.picked);
    expect(items.filter((row) => row.when === undefined).length).toBe(items.length - 2);
    expect(HowWeWorkViewSchema.safeParse(view).success).toBe(true);
  });
});

function world(options: { teamRules?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const audit: AuditSink = { stage: () => [], record: async () => undefined };
  const reading: PlaybookReading = { status: "none" };
  const source: PlaybookSource = { read: async () => reading };
  const scans = [scan("api", [["python", "."]], [["python", "3.12"]])];
  const service = createPlaybookService({
    companyId: COMPANY, store, audit, now: () => new Date(T0), source, codeSettings: fixedCodeSettings(), scans: async () => scans,
    projects: { latest: async (name: string) => (name === "payments" ? { definition: PROJECT } : undefined), revision: async () => undefined } as never,
    ...(options.teamRules === false ? {} : { appRules: true }),
  });
  return { store, service };
}
const LESSON = "les_team0001";
const putLesson = (store: MemoryDocumentStore, title: string, company: OrgId = COMPANY) => store.put({ item: { ...lessonKey(company, "payments", LESSON), entityType: "LESSON", id: LESSON, title, version: 1 } });

describe("rules made from lessons, and the languages, on the service's page", () => {
  it("a team rule is a row of the project-wide rules with the lesson it came from (title and the day the rule was made), and says it is kept in the app", async () => {
    const w = world();
    await putLesson(w.store, "Use integer cents");
    expect(await addTeamRule(w.store, COMPANY, "payments", { lessonId: LESSON, paragraph: "Use integer cents for money.", stages: ["PLAN", "IMPLEMENT"] }, () => T0)).toMatchObject({ ok: true });
    const { view } = await w.service.state("payments");
    const row = view.rules.find((entry) => entry.fromLesson !== undefined)!;
    expect(row).toMatchObject({ source: "project", from: "app", fromLesson: { title: "Use integer cents", day: "2026-12-03" } });
    expect(row.value).toContain("Use integer cents for money.");
    expect(row.id).toMatch(/^rule_[0-9a-f]{16}$/u);
    expect(view.languagesFound).toEqual(["Python 3.12"]);
    expect(HowWeWorkViewSchema.safeParse(view).success).toBe(true);
  });
  it("a rule whose lesson cannot be read is still listed, without the lesson; a retired rule is not listed; a rule that is for one repository names it", async () => {
    const w = world();
    await addTeamRule(w.store, COMPANY, "payments", { lessonId: LESSON, paragraph: "Lesson unreadable rule.", repos: ["api"] }, () => T0);
    const { view } = await w.service.state("payments");
    const row = view.rules.find((entry) => entry.value.includes("Lesson unreadable rule."))!;
    expect(row).not.toHaveProperty("fromLesson");
    expect(row.repo).toBe("api");
  });
  it("another company's lesson with the same id names nothing here (the lesson is read from this company's own partition)", async () => {
    const w = world();
    await putLesson(w.store, "OTHER-COMPANY-TITLE", "org_bbbbbbbbbbbbbbbbbbbb" as OrgId);
    await addTeamRule(w.store, COMPANY, "payments", { lessonId: LESSON, paragraph: "Mine.", stages: ["PLAN"] }, () => T0);
    const { view } = await w.service.state("payments");
    expect(JSON.stringify(view)).not.toContain("OTHER-COMPANY-TITLE");
  });
  it("without the hosted switch (a laptop) no team rule is listed; no scan, no languages", async () => {
    const w = world({ teamRules: false });
    await putLesson(w.store, "Use integer cents");
    await addTeamRule(w.store, COMPANY, "payments", { lessonId: LESSON, paragraph: "Use integer cents for money." }, () => T0);
    expect((await w.service.state("payments")).view.rules.filter((row) => row.fromLesson !== undefined)).toEqual([]);
  });
  it("when the rules would pass the page's limit, the page says how many it left out instead of dropping them silently", () => {
    const rules = Array.from({ length: 14 }, (_, index) => ({ id: `r${String(index)}`, text: `APP-${String(index)}` }));
    const team = Array.from({ length: 5 }, (_, index) => ({ id: `rule_${String(index).padStart(16, "0")}`, text: `TEAM-${String(index)}`, fromLesson: { title: `L${String(index)}`, day: "2026-12-03" } }));
    const view = computeHowWeWork({ project: "payments", playbookRevision: 0, file: fileOf(), definition: PROJECT, codeSettings: settings, appRules: rules, teamRules: team });
    expect(view.rules).toHaveLength(16);
    expect(view.moreRules).toBe(4);
    expect(computeHowWeWork({ project: "payments", playbookRevision: 0, file: undefined, definition: PROJECT, codeSettings: settings })).not.toHaveProperty("moreRules");
  });
});

describe("seenTimes on a lesson", () => {
  const lessonWith = (sourceEvents: string[]) => ({ provenance: { sourceEvents } }) as never;
  it("is the number of distinct records the lesson was learned from; none for no record, and none at the most a lesson keeps", () => {
    expect(seenTimesOf(lessonWith(["e1", "e2", "e2", "e3"]))).toEqual({ seenTimes: 3 });
    expect(seenTimesOf(lessonWith([]))).toEqual({});
    expect(seenTimesOf(lessonWith(Array.from({ length: 50 }, (_, index) => `e${String(index)}`)))).toEqual({});
    expect(seenTimesOf(lessonWith(Array.from({ length: 49 }, (_, index) => `e${String(index)}`)))).toEqual({ seenTimes: 49 });
  });
  it("the lesson view's schema takes it, only as a whole number from 1 to 49, and does not need it", () => {
    const field = LessonViewSchema.shape.seenTimes;
    for (const good of [undefined, 1, 4, 49]) expect(field.safeParse(good).success).toBe(true);
    for (const bad of [0, -1, 1.5, 50, "4"]) expect(field.safeParse(bad).success).toBe(false);
  });
});

describe("Home's needs: the answers of a question row", () => {
  const ask = (questions: unknown): Pick<TaskViewCore, "status" | "wait" | "stop" | "action"> => ({ status: "needs_you", wait: { code: "QUESTION", questions } }) as never;
  const choices = (n: number) => Array.from({ length: n }, (_, index) => ({ id: `o${String(index + 1)}`, label: `Choice ${String(index + 1)}` }));
  it("one question with two to four fixed choices: the choices and the question they answer, beside the link that opens the task", () => {
    for (const n of [2, 3, 4]) {
      expect(needsOf(ask([{ id: "q1", text: "Which database?", options: choices(n) }]), { taskId: "t1", offers: [] })).toEqual({ reason: "Rovara has questions only you can answer.", href: taskPagePath("t1"), questionId: "q1", options: choices(n) });
    }
  });
  it("no options for a free-text question, one choice, five choices, or several questions at once: Home then only opens the task", () => {
    for (const questions of [[{ id: "q1", text: "Why?" }], [{ id: "q1", text: "x", options: choices(1) }], [{ id: "q1", text: "x", options: choices(5) }], [{ id: "q1", text: "a", options: choices(2) }, { id: "q2", text: "b", options: choices(2) }], undefined]) {
      const found = needsOf(ask(questions), { taskId: "t1", offers: [] })!;
      expect(found).toEqual({ reason: "Rovara has questions only you can answer.", href: "/app/tasks/t1" });
    }
  });
  it("other gates never carry options, even when the wait holds a question list", () => {
    const merge = { status: "needs_you", wait: { code: "READY_TO_MERGE", questions: [{ id: "q1", text: "x", options: choices(2) }] } } as never;
    expect(needsOf(merge, { taskId: "t1", offers: [] })).not.toHaveProperty("options");
  });
  it("the item's schema keeps the choices, and reads an item with none", () => {
    expect(TaskViewNeedsSchema.parse({ reason: "r", href: "/app/tasks/t", questionId: "q1", options: choices(2) })).toMatchObject({ questionId: "q1", options: choices(2) });
    expect(TaskViewNeedsSchema.parse({ reason: "r", href: "/app/tasks/t" })).not.toHaveProperty("options", expect.anything());
  });
});
