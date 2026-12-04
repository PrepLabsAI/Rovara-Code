// PER-REPO RULES (the app keeps a hosted project's rules): what the rules item, the playbook service, the view, the pin and the dispatch do with a rule that names one repository of the project.
//   - scoping: a rule for repository A is not told to work in repository B; a rule of the whole project is told to both;
//   - the first read makes the item from the repository's file once and only once, and a hosted project ignores the file after that (a laptop reads the file exactly as before);
//   - a rule or a check that names a repository the project does not have is refused;
//   - the view says which repository each rule and each listed check is for; an older rule with no `repo` reads exactly as before.
 
import { describe, expect, it } from "vitest";
import {
  DeveloperTaskPolicySchema, HowWeWorkViewSchema, PLAYBOOK_FILE_PATH, ProjectDefinitionSchema, WORKER_INVOCATION_FEATURES, WorkflowCheckPolicySchema, change, queryAll,
  type AuditEvent, type AuditSink, type ProjectDefinition,
} from "@agentx/contracts";
import { PROJECT_RULE_LIMITS } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { ensureProjectRules, playbookFileOfRules, projectRulesKey, readProjectRules, rulesForRepos, rulesOfFile, saveProjectRules } from "../../packages/broker/src/core/playbook/app-rules.js";
import { parsePlaybookText } from "../../packages/broker/src/core/playbook/file.js";
import { createPlaybookService, type PlaybookService } from "../../packages/broker/src/core/playbook/service.js";
import { createCodeHostPlaybookSource, type PlaybookReading, type PlaybookSource } from "../../packages/broker/src/core/playbook/source.js";
import { computeHowWeWork } from "../../packages/broker/src/core/playbook/view.js";
import { createStandingInstructions } from "../../packages/broker/src/core/instructions/step-block.js";
import { readPinnedStanding } from "../../packages/broker/src/core/instructions/pinned.js";
import { deployedPlaybook } from "../../packages/broker/src/core-host/deployed-decisions.js";
import { hostedStandingInstructions } from "../../packages/broker/src/core-host/standing-instructions.js";
import { optionalChecksForRepos, taskWorkflowCheckPolicy } from "../../packages/broker/src/core/task-flow/check-policy.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { hostedDispatcherFlow } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { COMPANY, createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const FILE = "version: 1\nrules: WHOLE-FILE-RULE\nstages:\n  plan:\n    instructions: PLAN-FILE-RULE\n";
const repo = (name: string) => ({ name, url: `https://examplehost.test/acme/${name}`, path: `repo/${name}`, defaultBranch: "main", credentialRef: "host-app" });
const PROJECT: ProjectDefinition = { ...definition, name: "payments", repositories: [repo("api"), repo("web")] };

function world(options: { file?: string; reading?: PlaybookReading; appRules?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const audited: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { audited.push(event); return []; }, record: async (event) => { audited.push(event); } };
  const reads: string[] = [];
  const text = options.file;
  const parsed = text === undefined ? undefined : parsePlaybookText(text);
  let reading: PlaybookReading = options.reading ?? (parsed?.ok === true ? { status: "ok", file: parsed.file, digest: "d".repeat(64), commit: "a".repeat(40), repository: "api", text: text! } : { status: "none" });
  const source: PlaybookSource = { read: async (project) => { reads.push(project); return reading; } };
  const service: PlaybookService = createPlaybookService({
    companyId: COMPANY, store, audit, now: () => new Date(T0), source, codeSettings: fixedCodeSettings(),
    projects: { latest: async (name: string) => (name === "payments" ? { definition: PROJECT } : undefined), revision: async () => undefined } as never,
    ...(options.appRules === false ? {} : { appRules: true }),
  });
  return { store, audited, reads, service, setReading: (next: PlaybookReading) => { reading = next; } };
}
const migrations = (w: { audited: AuditEvent[] }) => w.audited.filter((event) => event.action === "project.rules_migrated");

const RULES = [
  { id: "all", text: "WHOLE-PROJECT-RULE" },
  { id: "a", text: "API-ONLY-RULE", repo: "api" },
  { id: "w", text: "WEB-ONLY-RULE", repo: "web" },
  { id: "ab", text: "API-BUILD-RULE", repo: "api", stage: "build" as const },
  { id: "wb", text: "WEB-BUILD-RULE", repo: "web", stage: "build" as const },
];

const WITHOUT_IDS = RULES.map((rule) => ({ text: rule.text, ...(rule.repo === undefined ? {} : { repo: rule.repo }), ...("stage" in rule ? { stage: rule.stage } : {}) }));

describe("scoping: a rule for one repository is not told to work in another; a rule of the whole project is told to both", () => {
  it("rulesForRepos leaves out a rule for a repository the work is not in, keeps the whole project's and the repository's own, and leaves none out when the work's repositories are not known", () => {
    expect(rulesForRepos(RULES, ["api"]).map((rule) => rule.id)).toEqual(["all", "a", "ab"]);
    expect(rulesForRepos(RULES, ["web"]).map((rule) => rule.id)).toEqual(["all", "w", "wb"]);
    expect(rulesForRepos(RULES, ["api", "web"]).map((rule) => rule.id)).toEqual(["all", "a", "w", "ab", "wb"]);
    expect(rulesForRepos(RULES, []).map((rule) => rule.id)).toEqual(["all"]);
    expect(rulesForRepos(RULES, undefined).map((rule) => rule.id)).toEqual(["all", "a", "w", "ab", "wb"]);
  });

  it("the block a step reads: a task in api is told the whole project's rule and api's, never web's; a task in web the reverse; a task in both is told every rule, each for a repository saying which", async () => {
    const standing = createStandingInstructions({ companyId: COMPANY, pinsContent: true });
    const pinned = { projectRules: { version: 3, rules: RULES } };
    const block = async (repos: string[] | undefined, mode: "PLAN" | "IMPLEMENT") => (await standing.forOperation({ project: "payments", mode, pinned, ...(repos === undefined ? {} : { repos }) }))?.text ?? "";
    const inApi = await block(["api"], "IMPLEMENT");
    expect(inApi).toContain("WHOLE-PROJECT-RULE");
    expect(inApi).toContain("In repository api: API-ONLY-RULE");
    expect(inApi).toContain("In repository api: API-BUILD-RULE");
    expect(inApi).not.toContain("WEB-ONLY-RULE");
    expect(inApi).not.toContain("WEB-BUILD-RULE");
    const inWeb = await block(["web"], "IMPLEMENT");
    expect(inWeb).toContain("WHOLE-PROJECT-RULE");
    expect(inWeb).toContain("In repository web: WEB-ONLY-RULE");
    expect(inWeb).not.toContain("API-ONLY-RULE");
    expect(inWeb).not.toContain("API-BUILD-RULE");
    const inBoth = await block(["api", "web"], "IMPLEMENT");
    for (const text of ["WHOLE-PROJECT-RULE", "API-ONLY-RULE", "WEB-ONLY-RULE", "API-BUILD-RULE", "WEB-BUILD-RULE"]) expect(inBoth).toContain(text);
    // A rule written for the build stage is not told to the plan stage, and the whole-project one is.
    const planInApi = await block(["api"], "PLAN");
    expect(planInApi).toContain("WHOLE-PROJECT-RULE");
    expect(planInApi).not.toContain("API-BUILD-RULE");
    // Not known where the work is: nothing is left out (a rule is never silently dropped).
    const unknown = await block(undefined, "IMPLEMENT");
    for (const text of ["API-ONLY-RULE", "WEB-ONLY-RULE"]) expect(unknown).toContain(text);
    // A task with only a rule of the other repository gets no block at all (not an empty one).
    const onlyWeb = createStandingInstructions({ companyId: COMPANY, pinsContent: true });
    expect(await onlyWeb.forOperation({ project: "payments", mode: "IMPLEMENT", repos: ["api"], pinned: { projectRules: { version: 1, rules: [{ id: "w", text: "WEB-ONLY-RULE", repo: "web" }] } } })).toBeUndefined();
  });

  it("the layers a live (unpinned) step reads from the service are scoped the same way", async () => {
    const w = world();
    await saveProjectRules({ store: w.store, now: () => T0 }, { companyId: COMPANY, project: "payments", repositories: ["api", "web"], by: "p", basis: "company-owner", body: { requestId: "request-0001", expectedVersion: 0, rules: WITHOUT_IDS } });
    const text = async (repos: string[]) => (await w.service.layersFor("payments", "IMPLEMENT", undefined, repos)).map((layer) => layer.text).join("\n");
    expect(await text(["api"])).toContain("API-ONLY-RULE");
    expect(await text(["api"])).not.toContain("WEB-ONLY-RULE");
    expect(await text(["web"])).not.toContain("API-ONLY-RULE");
    expect(await text(["web"])).toContain("WHOLE-PROJECT-RULE");
  });

  it("the dispatch tells a workspace only the rules of the repositories it pinned (end to end through a started task and the dispatcher's own seam)", async () => {
    const h = createHarness({ understandFirst: true, machines: { features: [...WORKER_INVOCATION_FEATURES] } });
    await h.registerProject({ ...PROJECT, repositories: PROJECT.repositories.map((entry) => ({ ...entry, host: { kind: "fake" } })) });
    const registry = createAdapterRegistry();
    registry.register("storage", "memory", h.store);
    registry.register("audit-sink", "test", h.deps.audit);
    registry.register("code-host", "fake", new FakeCodeHost(new FakeHostModel({ url: "https://examplehost.test/acme/api", id: "1", fullName: "acme/api", initialFiles: { "README.md": "x" } })));
    const broker = hostedStandingInstructions({ registry, companyId: COMPANY, now: () => new Date(h.clock.now) });
    const dispatcher = hostedDispatcherFlow({}, { companyId: COMPANY, documentClient: { send: async () => ({}) } as never, tableName: "state", store: h.store, people: {} as never, now: () => T0 })!.standingInstructions!;
    await saveProjectRules({ store: h.store, now: () => T0 }, { companyId: COMPANY, project: "payments", repositories: ["api", "web"], by: "p", basis: "company-owner", body: { requestId: "request-0001", expectedVersion: 0, rules: WITHOUT_IDS } });
    h.deps.standingInstructions = broker;
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a /health endpoint", workflow: true });
    const key = workspaceKey(COMPANY, started.task.workspaceId);
    // A task pins every repository of its project, so it is told every rule, each for a repository saying which.
    expect(((await h.store.get(key)) as unknown as WorkspaceRecord).environmentPin?.map((pin) => pin.repo)).toEqual(["api", "web"]);
    // This workspace is made to work in api only: its dispatch hands the standing seam the repositories it pinned, so web's rules are not in its block.
    await h.store.update({ key, ops: [change.set("environmentPin", [{ repo: "api", state: "none" }])] });
    h.deps.standingInstructions = dispatcher;
    for (let round = 0; round < 12; round += 1) { const report = await h.flow.dispatchOnce({ maxMessages: 10 }); if (report.received === 0) break; h.clock.advance(70); }
    const workspace = (await h.store.get(key)) as unknown as WorkspaceRecord;
    const machineId = workspace.machine!.machineId;
    const prepare = h.machines.delivered(machineId).at(-1)!;
    h.machines.finish(machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    for (let round = 0; round < 12; round += 1) { const report = await h.flow.dispatchOnce({ maxMessages: 10 }); if (report.received === 0) break; h.clock.advance(70); }
    const task = h.machines.delivered(machineId).filter((entry) => entry.kind === "task").at(-1) as { payload?: { standingInstructions?: { text: string } } } | undefined;
    const text = task?.payload?.standingInstructions?.text ?? "";
    expect(text).toContain("WHOLE-PROJECT-RULE");
    expect(text).toContain("In repository api: API-ONLY-RULE");
    expect(text).not.toContain("WEB-ONLY-RULE");
  });
});

describe("the first read makes the item from the file, once and only once; a hosted project then ignores the file", () => {
  it("copies the file's rules (its project-wide rules and each stage's) into the item at version 1, marked migrated, with one audit record that names ids and counts only", async () => {
    const w = world({ file: FILE });
    const item = await w.service.projectRules!("payments");
    expect(item).toMatchObject({ version: 1, migrated: true, rules: [{ id: "file-rules", text: "WHOLE-FILE-RULE" }, { id: "file-plan", text: "PLAN-FILE-RULE", stage: "plan" }] });
    expect(w.reads).toEqual(["payments"]);
    expect(migrations(w)).toHaveLength(1);
    expect(migrations(w)[0]).toMatchObject({ action: "project.rules_migrated", details: { from: "ok", rules: 2, ids: ["file-rules", "file-plan"] } });
    expect(JSON.stringify(migrations(w)[0])).not.toContain("WHOLE-FILE-RULE");
    // Nothing is written back: the source has no write at all, and the stored row is the only copy.
    expect(await readProjectRules(w.store, COMPANY, "payments")).toMatchObject({ version: 1, migrated: true });
  });

  it("a second and a third read, a pin, the view and a step never read the file again and never write; a file that changed afterwards is ignored", async () => {
    const w = world({ file: FILE });
    await w.service.projectRules!("payments");
    const readsAfterFirst = w.reads.length;
    const changed = parsePlaybookText("version: 1\nrules: CHANGED-FILE-RULE");
    if (!changed.ok) throw new Error("fixture");
    w.setReading({ status: "ok", file: changed.file, digest: "e".repeat(64), commit: "b".repeat(40), repository: "api", text: "x" });
    await w.service.projectRules!("payments");
    await w.service.pin("payments");
    const state = await w.service.state("payments");
    const layers = (await w.service.layersFor("payments", "PLAN")).map((layer) => layer.text).join("\n");
    expect(layers).toContain("WHOLE-FILE-RULE");
    expect(layers).not.toContain("CHANGED-FILE-RULE");
    expect(JSON.stringify(state.view)).not.toContain("CHANGED-FILE-RULE");
    expect(state.file).toEqual({ status: "none" });
    expect(w.reads).toHaveLength(readsAfterFirst);
    expect(migrations(w)).toHaveLength(1);
    expect(await readProjectRules(w.store, COMPANY, "payments")).toMatchObject({ version: 1 });
  });

  it("two first readers at once make one row (the loser reads the winner's), and a project with no file gets an empty item so the file is never read for it later", async () => {
    const w = world({ file: FILE });
    const both = await Promise.all([w.service.projectRules!("payments"), w.service.projectRules!("payments")]);
    expect(both[0]).toEqual(both[1]);
    const rows = await queryAll(w.store, { pk: projectRulesKey(COMPANY, "payments").pk, sk: { op: "beginsWith", prefix: "set" } });
    expect(rows).toHaveLength(1);
    const none = world({});
    expect(await none.service.projectRules!("payments")).toMatchObject({ version: 1, rules: [], migrated: true });
    expect(migrations(none)[0]).toMatchObject({ details: { from: "none", rules: 0 } });
    const reads = none.reads.length;
    const later = parsePlaybookText(FILE);
    if (!later.ok) throw new Error("fixture");
    none.setReading({ status: "ok", file: later.file, digest: "f".repeat(64), commit: "c".repeat(40), repository: "api", text: FILE });
    expect((await none.service.projectRules!("payments")).rules).toEqual([]);
    expect(none.reads).toHaveLength(reads);
  });

  it("a code host that did not answer makes no item (nothing is made from a guess); a file that cannot be used or is too big for one step makes an empty one, saying so", async () => {
    const down = world({ reading: { status: "unreadable", reason: "the code host could not be reached just now" } });
    await expect(down.service.projectRules!("payments")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await readProjectRules(down.store, COMPANY, "payments")).toBeUndefined();
    expect(migrations(down)).toHaveLength(0);
    const invalid = world({ reading: { status: "invalid", problems: [{ path: "rules", message: "x" }], commit: "a".repeat(40), repository: "api" } });
    expect(await invalid.service.projectRules!("payments")).toMatchObject({ version: 1, rules: [] });
    expect(migrations(invalid)[0]).toMatchObject({ details: { from: "invalid", rules: 0 } });
    const huge = world({ file: `version: 1\nrules: "${"😀".repeat(3_900)}"` });
    expect(await huge.service.projectRules!("payments")).toMatchObject({ version: 1, rules: [] });
    expect(migrations(huge)[0]).toMatchObject({ details: { from: "invalid" } });
  });

  it("the item's own words never name the file: a step's block says 'the project's rules', and an unreadable item is refused without the file's name", async () => {
    const w = world({ file: FILE });
    const layers = await w.service.layersFor("payments", "PLAN");
    expect(layers.map((layer) => layer.agentName)).toEqual(["the project's rules", "the project's rules"]);
    const seam = createStandingInstructions({ companyId: COMPANY, playbook: w.service, pinsContent: true });
    const pin = await seam.pinContent!("payments", await seam.pin("payments"));
    expect(pin?.playbook).toBeUndefined();
    expect(pin?.projectRules?.rules.map((rule) => rule.id)).toEqual(["file-rules", "file-plan"]);
    const block = (await seam.forOperation({ project: "payments", mode: "PLAN", pinned: pin }))!.text;
    expect(block).toContain("From the project's rules:");
    expect(block).not.toContain("playbook.yaml");
    expect(block).not.toContain(PLAYBOOK_FILE_PATH);
    // A row that does not read is never "no rules": the reader throws and the start is refused.
    await w.store.put({ item: { ...projectRulesKey(COMPANY, "payments"), entityType: "PROJECT_RULES", orgId: COMPANY, project: "payments", version: 2, rules: [{ nonsense: true }] } });
    await expect(w.service.pin("payments")).rejects.toMatchObject({ code: "CONFIG_INVALID", message: expect.not.stringContaining("playbook") as string });
  });
});

describe("a laptop (no app item) reads the file exactly as before", () => {
  it("the service without the hosted flag has no `projectRules`, pins the file's commit, reads the file at every step, and never writes a rules row", async () => {
    const w = world({ file: FILE, appRules: false });
    expect("projectRules" in w.service).toBe(false);
    expect(await w.service.pin("payments")).toBe("a".repeat(40));
    const layers = (await w.service.layersFor("payments", "PLAN")).map((layer) => `${layer.agentName}|${layer.text}`);
    expect(layers).toEqual([".rovara/playbook.yaml|WHOLE-FILE-RULE", ".rovara/playbook.yaml|PLAN-FILE-RULE"]);
    expect((await w.service.state("payments")).file).toMatchObject({ status: "ok" });
    expect(await readProjectRules(w.store, COMPANY, "payments")).toBeUndefined();
    expect(migrations(w)).toHaveLength(0);
    // A change to the file reaches the next read (nothing is kept apart from the file).
    const changed = parsePlaybookText("version: 1\nrules: CHANGED-FILE-RULE");
    if (!changed.ok) throw new Error("fixture");
    w.setReading({ status: "ok", file: changed.file, digest: "e".repeat(64), commit: "b".repeat(40), repository: "api", text: "x" });
    expect((await w.service.layersFor("payments", "PLAN")).map((layer) => layer.text).join("\n")).toContain("CHANGED-FILE-RULE");
    // The seam keeps no copy of rules apart from the file's: the pin is the file's, the same shape as always.
    const seam = createStandingInstructions({ companyId: COMPANY, playbook: w.service, pinsContent: true });
    const pin = await seam.pinContent!("payments", await seam.pin("payments"));
    expect(pin?.projectRules).toBeUndefined();
    expect(pin?.playbook).toMatchObject({ commit: "b".repeat(40), file: { rules: "CHANGED-FILE-RULE" } });
  });

  it("a pin made before the item existed (the file's shape) is still read, and the repository filter never touches it", async () => {
    const standing = createStandingInstructions({ companyId: COMPANY, pinsContent: true });
    const pinned = { playbook: { commit: "a".repeat(40), file: { version: 1, rules: "OLD-PIN-RULE" } } };
    const text = (await standing.forOperation({ project: "payments", mode: "PLAN", pinned, repos: ["web"] }))!.text;
    expect(text).toContain("OLD-PIN-RULE");
    expect(readPinnedStanding(pinned)?.projectRules).toBeUndefined();
  });
});

describe("a rule or a check that names a repository the project does not have is refused", () => {
  const save = (body: unknown, repositories = ["api", "web"]) => saveProjectRules({ store: new MemoryDocumentStore(), now: () => T0 }, { companyId: COMPANY, project: "payments", repositories, by: "p", basis: "company-owner", body });
  const request = (rules: unknown[]) => ({ requestId: "request-0001", expectedVersion: 0, rules });

  it("a save naming an unknown repository is refused whole and writes nothing, whichever rule carries it", async () => {
    const store = new MemoryDocumentStore();
    const deps = { store, now: () => T0 };
    const input = { companyId: COMPANY, project: "payments", repositories: ["api", "web"], by: "p", basis: "company-owner" };
    await expect(saveProjectRules(deps, { ...input, body: request([{ text: "ok" }, { text: "no", repo: "mobile" }]) })).rejects.toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("repository") as string });
    expect(await readProjectRules(store, COMPANY, "payments")).toBeUndefined();
    await expect(save(request([{ text: "no", repo: "Not A Repo" }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "ok", repo: "api" }]), ["web"])).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect((await save(request([{ text: "ok", repo: "api" }]))).rules).toMatchObject([{ text: "ok", repo: "api" }]);
  });

  it("the other limits: no text, hidden-only text, duplicate ids, too many rules, a stage's rules too big together, an unknown member", async () => {
    await expect(save(request([{ text: "   " }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "​‮" }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ id: "x", text: "a" }, { id: "x", text: "b" }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request(Array.from({ length: PROJECT_RULE_LIMITS.maxRules + 1 }, (_, i) => ({ text: `rule ${String(i)}` }))))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "y".repeat(4_000) }, { text: "z".repeat(4_000) }, { text: "w".repeat(4_000) }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "a".repeat(4_001) }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "a", stage: "check" }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save(request([{ text: "a", extra: 1 }]))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(save({ ...request([]), extra: 1 })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("a project whose optional check names a repository it does not have is refused when the project is saved; one that names its own, or none, is accepted", () => {
    const check = { id: "lint", label: "Lint", command: { cwd: "repo/api", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 } };
    const parse = (repoName: string | undefined) => ProjectDefinitionSchema.safeParse({ ...PROJECT, developerTasks: { optionalWorkflowChecks: [{ ...check, ...(repoName === undefined ? {} : { repo: repoName }) }] } });
    expect(parse(undefined).success).toBe(true);
    expect(parse("api").success).toBe(true);
    const bad = parse("mobile");
    expect(bad.success).toBe(false);
    expect(JSON.stringify((bad as { error: unknown }).error)).toContain("developerTasks");
    expect(DeveloperTaskPolicySchema.safeParse({ optionalWorkflowChecks: [{ ...check, repo: "Not A Repo" }] }).success).toBe(false);
  });
});

describe("the view says which repository each rule and each listed check is for; an older rule with no repository reads as before", () => {
  const optional = (id: string, label: string, repoName?: string) => ({ id, label, command: { cwd: `repo/${repoName ?? "api"}`, executable: "npm", args: ["test"], timeoutSeconds: 60 }, ...(repoName === undefined ? {} : { repo: repoName }) });
  const definitionWithChecks = { ...PROJECT, developerTasks: { optionalWorkflowChecks: [optional("lint-api", "Lint api", "api"), optional("e2e", "Whole project e2e")] } } as ProjectDefinition;
  const input = { project: "payments", playbookRevision: 0, file: undefined, definition: definitionWithChecks, codeSettings: { revision: 0, allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [] } as never };

  it("rules: one row each with its id and repository, in the order kept; stages: the whole-project rules and the stage's own, each row with its repository; the page parses with the view's schema", () => {
    const view = computeHowWeWork({ ...input, appRules: RULES });
    expect(HowWeWorkViewSchema.safeParse(view).success).toBe(true);
    const own = view.rules.filter((row) => row.source === "project");
    expect(own).toEqual([
      { value: "WHOLE-PROJECT-RULE", source: "project", locked: false, id: "all" },
      { value: "API-ONLY-RULE", source: "project", locked: false, id: "a", repo: "api" },
      { value: "WEB-ONLY-RULE", source: "project", locked: false, id: "w", repo: "web" },
    ]);
    const build = view.stages.find((stage) => stage.id === "build")!;
    expect(build.knows.instructions.filter((row) => row.source === "project").map((row) => [row.id, row.repo])).toEqual([["all", undefined], ["a", "api"], ["w", "web"], ["ab", "api"], ["wb", "web"]]);
    // A reviewing stage is not given the project-wide rules, as before; the plan stage is given the whole-project rules but not the build stage's.
    expect(view.stages.find((stage) => stage.kind === "review")!.knows.instructions.filter((row) => row.source === "project")).toEqual([]);
    expect(view.stages.find((stage) => stage.id === "plan")!.knows.instructions.filter((row) => row.source === "project").map((row) => row.id)).toEqual(["all", "a", "w"]);
    expect(view.rules.length).toBeLessThanOrEqual(16);
  });

  it("checks: a listed check says its repository, a whole-project one says none; the Environment's required lines are unchanged", () => {
    const view = computeHowWeWork({ ...input, appRules: [], environmentChecks: [{ label: "unit" }] });
    expect(HowWeWorkViewSchema.safeParse(view).success).toBe(true);
    const items = view.stages.find((stage) => stage.kind === "check")!.checked.items;
    expect(items).toContainEqual({ value: "Optional: Lint api", source: "project", locked: false, repo: "api" });
    expect(items).toContainEqual({ value: "Optional: Whole project e2e", source: "project", locked: false });
    expect(items).toContainEqual({ value: "Required: unit", source: "project", locked: false });
  });

  it("an older project (a file's rules, or rules with no repository): every row is as before, and no row carries `repo` or `id` it did not have", () => {
    const parsed = parsePlaybookText(FILE);
    if (!parsed.ok) throw new Error("fixture");
    const fromFile = computeHowWeWork({ ...input, definition: PROJECT, file: parsed.file });
    expect(HowWeWorkViewSchema.safeParse(fromFile).success).toBe(true);
    for (const row of [...fromFile.rules, ...fromFile.stages.flatMap((stage) => [...stage.knows.instructions, ...stage.checked.items])]) { expect(row).not.toHaveProperty("repo"); expect(row).not.toHaveProperty("id"); }
    const unscoped = computeHowWeWork({ ...input, definition: PROJECT, appRules: [{ id: "old", text: "OLD-RULE" }] });
    expect(unscoped.rules.filter((row) => row.source === "project")).toEqual([{ value: "OLD-RULE", source: "project", locked: false, id: "old" }]);
    // The view of an older Code (no repo, no id) still parses and a reader that ignores them reads the same value.
    expect(HowWeWorkViewSchema.safeParse({ ...fromFile, rules: fromFile.rules.map(({ value, source, locked }) => ({ value, source, locked })) }).success).toBe(true);
  });

  it("a view made by the service for a hosted project reads the item, not the file; a rule for a repository the project no longer has is still shown (never hidden) and no task is told it", async () => {
    const w = world({ file: FILE });
    await w.service.projectRules!("payments");
    await saveProjectRules({ store: w.store, now: () => T0 }, { companyId: COMPANY, project: "payments", repositories: ["api", "web"], by: "p", basis: "company-owner", body: { requestId: "request-0001", expectedVersion: 1, rules: [{ id: "ra", text: "API-RULE", repo: "api" }] } });
    const state = await w.service.state("payments");
    expect(HowWeWorkViewSchema.safeParse(state.view).success).toBe(true);
    expect(state.view.rules.filter((row) => row.source === "project")).toEqual([{ value: "API-RULE", source: "project", locked: false, id: "ra", repo: "api" }]);
    expect(JSON.stringify(state.view)).not.toContain("WHOLE-FILE-RULE");
    const stored = await readProjectRules(w.store, COMPANY, "payments");
    await w.store.put({ item: { ...projectRulesKey(COMPANY, "payments"), entityType: "PROJECT_RULES", orgId: COMPANY, project: "payments", version: 3, rules: [{ id: "gone", text: "GONE-REPO-RULE", repo: "mobile" }] } });
    expect(stored?.version).toBe(2);
    expect((await w.service.state("payments")).view.rules.find((row) => row.id === "gone")).toMatchObject({ repo: "mobile" });
    expect((await w.service.layersFor("payments", "PLAN", undefined, ["api", "web"])).map((layer) => layer.text).join("")).not.toContain("GONE-REPO-RULE");
  });
});

describe("a task's optional checks follow the repositories it works in", () => {
  const check = (id: string, repoName?: string) => ({ id, label: id, command: { cwd: "repo/api", executable: "npm", args: ["test"], timeoutSeconds: 60 }, ...(repoName === undefined ? {} : { repo: repoName }) });
  const project = { ...PROJECT, developerTasks: { optionalWorkflowChecks: [check("api-check", "api"), check("web-check", "web"), check("all-check")] } } as ProjectDefinition;

  it("a check for a repository reaches only a task in it; a whole-project check reaches every task; where the task works is not known: none is left out", () => {
    const ids = (repos: string[] | undefined) => optionalChecksForRepos(project, repos).map((entry) => entry.id);
    expect(ids(["api"])).toEqual(["api-check", "all-check"]);
    expect(ids(["web"])).toEqual(["web-check", "all-check"]);
    expect(ids(["api", "web"])).toEqual(["api-check", "web-check", "all-check"]);
    expect(ids([])).toEqual(["all-check"]);
    expect(ids(undefined)).toEqual(["api-check", "web-check", "all-check"]);
  });

  it("the policy a task keeps names only what a check is (no `repo`), parses with the workflow's own schema, and an old project's checks (no repo) are all kept", () => {
    const policy = taskWorkflowCheckPolicy(project, [], ["api"]);
    expect(policy.optional.map((entry) => entry.id)).toEqual(["api-check", "all-check"]);
    for (const entry of policy.optional) expect(entry).not.toHaveProperty("repo");
    expect(WorkflowCheckPolicySchema.safeParse(policy).success).toBe(true);
    const old = { ...PROJECT, developerTasks: { optionalWorkflowChecks: [check("one"), check("two")] } } as ProjectDefinition;
    expect(taskWorkflowCheckPolicy(old, [], ["web"]).optional.map((entry) => entry.id)).toEqual(["one", "two"]);
    expect(taskWorkflowCheckPolicy(old, []).optional.map((entry) => entry.id)).toEqual(["one", "two"]);
  });
});

describe("the file shape of the rules", () => {
  it("rulesOfFile gives a rule for the project-wide text and one for each stage's, ids by place; nothing for no file; playbookFileOfRules is its inverse for rules with no repository", () => {
    expect(rulesOfFile(undefined)).toEqual([]);
    const parsed = parsePlaybookText(FILE);
    if (!parsed.ok) throw new Error("fixture");
    const rules = rulesOfFile(parsed.file);
    expect(rules.map((rule) => rule.id)).toEqual(["file-rules", "file-plan"]);
    expect(playbookFileOfRules(rules)).toEqual({ version: 1, rules: "WHOLE-FILE-RULE", stages: { plan: { instructions: "PLAN-FILE-RULE" } } });
    expect(playbookFileOfRules([])).toBeUndefined();
    expect(playbookFileOfRules([{ id: "w", text: "WEB", repo: "web" }], ["api"])).toBeUndefined();
  });

  it("ensureProjectRules never calls the file reader once a row exists", async () => {
    const store = new MemoryDocumentStore();
    let calls = 0;
    const fileRules = async () => { calls += 1; return { file: undefined, state: "none" as const }; };
    await ensureProjectRules({ store, now: () => T0 }, { companyId: COMPANY, project: "payments", fileRules });
    await ensureProjectRules({ store, now: () => T0 }, { companyId: COMPANY, project: "payments", fileRules });
    expect(calls).toBe(1);
  });
});

// The migration reads through the real code-host source; the repository itself is never written (the fake host's repository is the same after as before).
describe("the repository is only read", () => {
  it("the first read through the real code-host source copies the file's rules and leaves the repository's head and file exactly as they were", async () => {
    const h = createHarness({ understandFirst: true });
    await h.registerProject({ ...PROJECT, repositories: PROJECT.repositories.map((entry) => ({ ...entry, host: { kind: "fake" } })) });
    const model = new FakeHostModel({ url: "https://examplehost.test/acme/api", id: "1", fullName: "acme/api", initialFiles: { "README.md": "x", [PLAYBOOK_FILE_PATH]: FILE } });
    const registry = createAdapterRegistry();
    registry.register("code-host", "fake", new FakeCodeHost(model));
    const headBefore = model.headOf("main");
    const service = createPlaybookService({
      companyId: COMPANY, store: h.store, audit: h.deps.audit, projects: h.deps.projects, now: () => new Date(h.clock.now), appRules: true, codeSettings: fixedCodeSettings(),
      source: createCodeHostPlaybookSource({ companyId: COMPANY, projects: h.deps.projects, codeHosts: registry, now: () => h.clock.now }),
    });
    expect((await service.projectRules!("payments")).rules.map((rule) => rule.text)).toEqual(["WHOLE-FILE-RULE", "PLAN-FILE-RULE"]);
    await service.state("payments");
    await service.layersFor("payments", "PLAN");
    expect(model.headOf("main")).toBe(headBefore);
  });
});

describe("the hosted wiring makes the rules the app's, on both the web view and the step pin", () => {
  it("the service the website's How we work page and rules route read (deployedPlaybook) keeps the rules in the app; with no code host or settings it is not served", async () => {
    const h = createHarness({ understandFirst: true });
    const runtime = { companyId: COMPANY, flow: { deps: h.deps } } as never;
    const registry = createAdapterRegistry();
    expect(deployedPlaybook({ runtime, registry, codeSettings: fixedCodeSettings() })).toBeUndefined();
    registry.register("code-host", "fake", new FakeCodeHost(new FakeHostModel({ url: "https://examplehost.test/acme/api", id: "1", fullName: "acme/api", initialFiles: { "README.md": "x" } })));
    expect(deployedPlaybook({ runtime, registry, codeSettings: undefined })).toBeUndefined();
    const service = deployedPlaybook({ runtime, registry, codeSettings: fixedCodeSettings() })!;
    expect(typeof service.projectRules).toBe("function");
    expect((await service.state("payments").catch(() => undefined))?.file ?? { status: "none" }).toEqual({ status: "none" });
  });
});
