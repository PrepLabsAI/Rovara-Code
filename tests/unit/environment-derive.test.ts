// ENVREC: what a task runs, from the Environment alone. The project's old setup and readiness lists are not read: a project that still carries them runs nothing from them. What a person relies on: a task pins the revision
// it started with (a later save changes the NEXT task); each repository's lines run in the project's repository order, in that repository's folder; a repository with no record, a damaged record or a record made for
// another address installs nothing and is named, and the others are not held back; the checks a task is held to are the record's.
import { describe, expect, it } from "vitest";
import { projectMetaKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { environmentCurrentKey, environmentDigest, environmentRepositoriesOf, environmentRevisionKey, type EnvironmentRepository } from "../../packages/broker/src/core/environment/store.js";
import { environmentAtStart, environmentGapLines, environmentOfPins, noAutomatedTestsOfRecords, withEnvironmentCommands } from "../../packages/broker/src/core/environment/derive.js";
import { taskWorkflowCheckPolicy } from "../../packages/broker/src/core/task-flow/check-policy.js";
import { environmentFor } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "shop";
const API: EnvironmentRepository = { name: "api", url: "https://github.com/acme/api.git", path: "repo/api" };
const WEB: EnvironmentRepository = { name: "web", url: "https://github.com/acme/web.git", path: "repo/web" };
const REPOS = [API, WEB];

async function world() {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  const save = (repository: EnvironmentRepository, expectedRevision: number, install: string[], checks: Array<Record<string, unknown>> = [], extra: Record<string, unknown> = {}) =>
    saveEnvironment({ store, now: () => Date.UTC(2026, 10, 29) }, { orgId: ORG, project: PROJECT, repository, by: "person-1", body: { expectedRevision, install: install.map((text) => ({ text })), checks, ...extra } });
  return { store, save };
}
const lines = (commands: ReadonlyArray<{ cwd: string; executable: string; args: string[] }>) => commands.map((command) => `${command.cwd}: ${[command.executable, ...command.args].join(" ")}`);

describe("what a task runs from the Environment", () => {
  it("each repository's install lines and checks run in that repository's folder, in the project's repository order, and the old lists a project still carries are not read", async () => {
    const w = await world();
    await w.save(WEB, 0, ["npm ci"], [{ id: "unit", label: "Web tests", text: "npm test", kind: "test", reportPath: "reports/junit.xml" }]);
    await w.save(API, 0, ["pip install -r requirements.txt", "make seed"], [{ id: "lint", label: "Lint", text: "ruff check", kind: "lint" }, { id: "unit", label: "API tests", text: "pytest -q", kind: "test", selectArgs: ["{tests}"] }]);
    const use = await environmentAtStart(w.store, ORG, PROJECT, REPOS);
    expect(lines(use.setup)).toEqual(["repo/api: pip install -r requirements.txt", "repo/api: make seed", "repo/web: npm ci"]);
    expect(lines(use.readiness)).toEqual(["repo/api: ruff check", "repo/api: pytest -q", "repo/web: npm test"]);
    expect(use.checks.map((check) => [check.id, check.kind, check.label])).toEqual([["lint", "lint", "Lint"], ["unit", "test", "API tests"], ["unit", "test", "Web tests"]]);
    expect(use.checks[2]).toMatchObject({ reportPath: "reports/junit.xml" });
    const old = { name: PROJECT, setup: [{ cwd: "repo/api", executable: "old", args: ["install"], timeoutSeconds: 5 }], readiness: [{ cwd: "repo/api", executable: "old", args: ["test"], timeoutSeconds: 5 }], keep: 1 };
    expect(use.setup.concat(use.readiness).every((command) => !("env" in command)), "a line's own variables stay in its text: no command carries an env").toBe(true);
    const derived = withEnvironmentCommands(old, use);
    expect(derived.keep).toBe(1);
    expect(lines(derived.setup)).not.toContain("repo/api: old install");
    expect(lines(derived.readiness)).toHaveLength(3);
  });

  it("a project whose saved Environments together hold more than a task can run still starts: the repositories that do not fit are left out whole and named", async () => {
    const w = await world();
    const rows = async (repository: EnvironmentRepository, installCount: number, checkCount: number) => {
      // Written directly: a save refuses what would go over, so this is a project saved before a limit, or by a later release.
      const body = { repo: repository.name, repoUrl: repository.url, install: Array.from({ length: installCount }, (_, index) => ({ text: `make i${index}`, source: { kind: "person" as const } })), checks: Array.from({ length: checkCount }, (_, index) => ({ id: `c${index}`, label: `C${index}`, text: `make c${index}`, source: { kind: "person" as const } })) };
      const digest = environmentDigest(body);
      await w.store.put({ item: { ...environmentRevisionKey(ORG, PROJECT, repository.name, 1), entityType: "ENV_REVISION", ...body, revision: 1, parent: 0, digest, savedAt: "2026-11-29T00:00:00.000Z", savedBy: { kind: "person", id: "p" }, via: "person" } });
      await w.store.put({ item: { ...environmentCurrentKey(ORG, PROJECT, repository.name), entityType: "ENV_CURRENT", repo: repository.name, revision: 1, digest } });
    };
    const docs: EnvironmentRepository = { name: "docs", url: "https://github.com/acme/docs.git", path: "repo/docs" };
    await rows(API, 40, 20);
    await rows(WEB, 30, 5);
    await rows(docs, 10, 12);
    const use = await environmentAtStart(w.store, ORG, PROJECT, [API, WEB, docs]);
    expect(use.pins.map((pin) => [pin.repo, pin.state])).toEqual([["api", "set_up"], ["web", "too_large"], ["docs", "set_up"]]);
    expect([use.setup.length, use.readiness.length]).toEqual([50, 32]);
    expect(environmentGapLines(use.pins)).toEqual(["The saved setup for web was left out because the project's saved setups together hold more than a task can run, so nothing was installed there before this work started."]);
    expect(() => taskWorkflowCheckPolicy({ readiness: [] } as never, use.checks)).not.toThrow();
  });

  it("a revision a task pinned that cannot be read now is a retryable fault, never an empty install; a damaged one only names its repository", async () => {
    const w = await world();
    await w.save(API, 0, ["make api"]);
    const { pins } = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    await w.store.delete({ key: environmentRevisionKey(ORG, PROJECT, "api", 1) });
    await expect(environmentOfPins(w.store, ORG, PROJECT, pins, [API])).rejects.toThrow(/^RUNTIME_UNAVAILABLE: /u);
    const flaky = { get: async () => { throw new Error("store down"); } };
    await expect(environmentOfPins(flaky as never, ORG, PROJECT, pins, [API])).rejects.toThrow();
    const again = await world();
    await again.save(API, 0, ["make api"]);
    const damaged = await environmentAtStart(again.store, ORG, PROJECT, [API]);
    const row = (await again.store.get(environmentRevisionKey(ORG, PROJECT, "api", 1)))!;
    await again.store.put({ item: { ...row, install: "not a list" } });
    expect((await environmentOfPins(again.store, ORG, PROJECT, damaged.pins, [API])).pins.map((pin) => pin.state)).toEqual(["unreadable"]);
  });

  it("a workspace that was pinned first keeps that pin: a step that finds none of its own reads the stored one, not the current record", async () => {
    const w = await world();
    await w.save(API, 0, ["make one"]);
    const first = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    await w.save(API, 1, ["make two"]);
    await w.store.put({ item: { ...workspaceKey(ORG, "ws-1"), sk: "META", entityType: "WORKSPACE", id: "ws-1", companyId: ORG, orgId: ORG, projectName: PROJECT, environmentPin: first.pins as never } });
    const definition = { repositories: [{ name: "api", url: API.url, path: API.path }] };
    // The record this step was handed has no pin (it read before the other step wrote one).
    const used = await environmentFor({ store: w.store, companyId: ORG } as never, { id: "ws-1", projectName: PROJECT } as never, definition as never);
    expect(lines(used.setup)).toEqual(["repo/api: make one"]);
  });

  it("a pure meta repository has no setup: it is not code a worker clones", () => {
    expect(environmentRepositoriesOf([{ name: "api", url: "u", path: "repo/api" }, { name: "rules", url: "u", path: "repo/rules", role: "meta" }, { name: "both", url: "u", path: "repo/both", role: "meta", alsoCode: true }]).map((repository) => repository.name)).toEqual(["api", "both"]);
  });

  it("a task keeps the revision it started with: a save after the start changes the next task, not this one", async () => {
    const w = await world();
    await w.save(API, 0, ["make one"]);
    const first = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    await w.save(API, 1, ["make two"]);
    const second = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    expect(first.pins).toMatchObject([{ repo: "api", state: "set_up", revision: 1 }]);
    expect(first.pins[0]?.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(lines((await environmentOfPins(w.store, ORG, PROJECT, first.pins, [API])).setup)).toEqual(["repo/api: make one"]);
    expect(lines((await environmentOfPins(w.store, ORG, PROJECT, second.pins, [API])).setup)).toEqual(["repo/api: make two"]);
  });

  it("a repository with no record, a damaged one and one made for another address install nothing and are named; the repository that is fine still runs", async () => {
    const w = await world();
    await w.save(API, 0, ["make api"]);
    const sibling: EnvironmentRepository = { name: "docs", url: "https://github.com/acme/docs.git", path: "repo/docs" };
    const moved: EnvironmentRepository = { name: "moved", url: "https://github.com/acme/moved.git", path: "repo/moved" };
    await w.save(sibling, 0, ["make docs"]);
    await w.save(moved, 0, ["make moved"]);
    // `docs` is damaged: its pointer names a revision that is not there. `moved` is now another repository at the same name.
    await w.store.put({ item: { ...environmentCurrentKey(ORG, PROJECT, "docs"), repo: "docs", revision: 9, digest: "a".repeat(64) } });
    const use = await environmentAtStart(w.store, ORG, PROJECT, [API, WEB, sibling, { ...moved, url: "https://github.com/acme/other.git" }]);
    expect(lines(use.setup)).toEqual(["repo/api: make api"]);
    expect(use.pins.map((pin) => [pin.repo, pin.state])).toEqual([["api", "set_up"], ["web", "not_set_up"], ["docs", "unreadable"], ["moved", "address_changed"]]);
    expect(environmentGapLines(use.pins)).toEqual([
      "No setup is saved for web, so nothing was installed there before this work started.",
      "The saved setup for docs could not be read, so nothing was installed there before this work started.",
      "The saved setup for moved was made for another repository address, so nothing was installed there before this work started.",
    ]);
  });

  it("a saved line that no longer reads as a command (an older rule set) makes only its repository unreadable", async () => {
    const w = await world();
    await w.save(API, 0, ["make api"]);
    await w.save(WEB, 0, ["make web"]);
    const row = (await w.store.get(environmentRevisionKey(ORG, PROJECT, "web", 1)))!;
    await w.store.put({ item: { ...row, install: [{ text: "echo 'unclosed", source: { kind: "person" as const } }] } });
    const pinned = await environmentAtStart(w.store, ORG, PROJECT, REPOS);
    expect(pinned.pins.map((pin) => pin.state), "what the task could not use is not pinned as used").toEqual(["set_up", "unreadable"]);
    expect(lines(pinned.setup)).toEqual(["repo/api: make api"]);
    expect(environmentGapLines(pinned.pins).join(" ")).toMatch(/could not be read/u);
  });

  it("the checks a task is held to are the Environment's, in order, each with its kind, and nothing else", async () => {
    const w = await world();
    await w.save(API, 0, [], [{ id: "unit", label: "Unit tests", text: "pytest -q", kind: "test" }, { id: "gen", label: "Generated files are current", text: "make check-generated" }]);
    const use = await environmentAtStart(w.store, ORG, PROJECT, REPOS);
    const policy = taskWorkflowCheckPolicy({ readiness: [{ cwd: "repo/api", executable: "old", args: [], timeoutSeconds: 5 }] } as never, use.checks);
    expect(policy.required.map((check) => [check.id, check.label, check.command.executable, check.kind])).toEqual([["required-1", "Unit tests", "pytest", "test"], ["required-2", "Generated files are current", "make", undefined]]);
  });
});

describe("a project with no automated tests", () => {
  it("is only the project every repository of which says so and has no check; one repository with tests, or one that has not said, turns the rule back on", async () => {
    const w = await world();
    const looked = ["tests_folder", "package_scripts"];
    const fact = { at: "2026-11-29T00:00:00.000Z", looked };
    await w.save(API, 0, ["npm ci"], [], { noAutomatedTests: { looked } });
    expect(await noAutomatedTestsOfRecords(w.store, ORG, PROJECT, [API])).toEqual(fact);
    expect(await noAutomatedTestsOfRecords(w.store, ORG, PROJECT, REPOS), "web has no record").toBeUndefined();
    await w.save(WEB, 0, [], [], { noAutomatedTests: { looked: ["makefile"] } });
    expect(await noAutomatedTestsOfRecords(w.store, ORG, PROJECT, REPOS)).toEqual({ at: "2026-11-29T00:00:00.000Z", looked: ["tests_folder", "package_scripts", "makefile"] });
    await w.save(API, 1, ["npm ci"], [{ id: "unit", label: "Unit", text: "npm test", kind: "test" }], { noAutomatedTests: { looked } });
    expect(await noAutomatedTestsOfRecords(w.store, ORG, PROJECT, REPOS), "a check turns the rule back on whatever the fact says").toBeUndefined();
  });
});
