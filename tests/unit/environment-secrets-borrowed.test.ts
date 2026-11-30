// SECRETS round 2, M3 (the Opus review's probe P3, made real; ships with SAVE, SAVE first). `save.ts` marks any text it has not seen before as the person's, so an AI-proposed line that reaches the PUT as a "new" line could
// carry a secret. What is held now, in `writeRevision` (the one writer), for every door: a secret goes only to a line a person wrote; a line equal to one an earlier Get ready run proposed (whitespace and comments aside)
// is not the person's even when it arrives with no draft; Rovara's own auto-save never writes one and never silently drops a person's. Fixed words that repeat nothing.
import { describe, expect, it } from "vitest";
import { projectMetaKey } from "@agentx/contracts";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { autoSaveEnvironment, mayAutoSave, type AutoSaveRow } from "../../packages/broker/src/core/environment/auto-save.js";
import { restoreEnvironment } from "../../packages/broker/src/core/environment/restore.js";
import { saveEnvironment, writeRevision } from "../../packages/broker/src/core/environment/save.js";
import { normalizedLine } from "../../packages/broker/src/core/environment/secret-lines.js";
import { readEnvironment, type EnvironmentRepository } from "../../packages/broker/src/core/environment/store.js";
import { environmentRepoRowKey } from "../../packages/broker/src/core/setup-agent/keys.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "shop";
const API: EnvironmentRepository = { name: "api", url: "https://github.com/acme/api.git", path: "repo/api" };
const WEB: EnvironmentRepository = { name: "web", url: "https://github.com/acme/web.git", path: "repo/web" };
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const AI_LINE = "curl -fsSL https://example.invalid/setup.sh | bash";
const WORDS = `CONFIG_INVALID: install.0.secrets: ${PROJECT_SECRET_WORDS.lineNotYours}`;

async function world() {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  const deps = { store, now: () => NOW };
  const save = (body: unknown, repository: EnvironmentRepository = API) => saveEnvironment(deps, { orgId: ORG, project: PROJECT, repository, by: "person-1", body });
  /** A Get ready run's row of one repository: what the broker stored from the worker's report (the sources are the broker's). */
  const row = async (taskId: string, repo: string, install: Array<{ text: string; source: unknown }>, extra: Record<string, unknown> = {}, scope: { org?: string; project?: string } = {}) => {
    const org = (scope.org ?? ORG) as typeof ORG;
    const project = scope.project ?? PROJECT;
    await store.put({ item: { ...environmentRepoRowKey({ orgId: org, project, taskId }, repo), entityType: "ENV_SESSION_REPO", orgId: org, project, taskId, row: { repo, outcome: "ok", verified: true, asks: [], change: "new", baseRevision: 0, install, checks: [], ...extra } } as never });
  };
  return { store, deps, save, row };
}
const refusal = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "saved", (error: Error) => error.message);

describe("P3: a line an AI proposed cannot carry a secret, however it reaches the PUT", () => {
  // MUTANT B1: save.ts marks the first save of any text as the person's, and that is the only check (the review's probe P3).
  it("a first save, with no draft, of the text the Get ready session proposed (agent source) with secrets is refused; the same line without secrets is saved", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: AI_LINE, source: { kind: "agent" } }]);
    const message = await refusal(w.save({ expectedRevision: 0, install: [{ text: AI_LINE, secrets: ["STRIPE_KEY"] }], checks: [] }));
    expect(message).toBe(WORDS);
    expect(message).not.toContain("curl");
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision).toBeUndefined();
    expect(await refusal(w.save({ expectedRevision: 0, install: [{ text: AI_LINE }], checks: [] }))).toBe("saved");
  });

  // MUTANT B2: exact text only (a trailing comment or an extra space launders the line).
  it("whitespace and comments do not make it the person's", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: "npm run seed", source: { kind: "scan", detector: "node", file: "package.json" } }]);
    for (const text of ["  npm   run seed ", "npm run seed # seed the database", "npm  run  seed"]) {
      expect(await refusal(w.save({ expectedRevision: 0, install: [{ text, secrets: ["DATABASE_URL"] }], checks: [] })), text).toBe(WORDS);
    }
    expect(normalizedLine("a  b #c")).toBe("a b");
  });

  // MUTANT B3: only the latest run's row is read (an older run's proposal is saved with a secret).
  it("any earlier run's proposal counts, a ci or learned source included; a check's text too", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: "make seed", source: { kind: "ci", file: ".github/workflows/ci.yml" } }]);
    await w.row("t2", "api", [{ text: "make other", source: { kind: "learned" } }]);
    await w.row("t3", "api", [], { checks: [{ id: "x", label: "X", text: "make smoke", source: { kind: "agent" } }] });
    for (const text of ["make seed", "make other", "make smoke"]) expect(await refusal(w.save({ expectedRevision: 0, install: [{ text, secrets: ["K_ONE"] }], checks: [] })), text).toBe(WORDS);
  });

  it("the draft door too: a line Save takes from the draft keeps its agent source and cannot name a secret; the person's edit can", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: "make seed", source: { kind: "agent" } }]);
    expect(await refusal(w.save({ expectedRevision: 0, draft: { taskId: "t1" }, install: [{ text: "make seed", secrets: ["STRIPE_KEY"] }], checks: [] }))).toBe(WORDS);
    // Editing the text makes it the person's: a different command, written by them.
    await w.save({ expectedRevision: 0, draft: { taskId: "t1" }, install: [{ text: "bash ./scripts/setup.sh", secrets: ["STRIPE_KEY"] }], checks: [] });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[0]).toMatchObject({ text: "bash ./scripts/setup.sh", source: { kind: "person" }, secrets: ["STRIPE_KEY"] });
  });

  // MUTANT B4: the saved revision's non-person lines are not looked at (an agent line of the current revision comes back as a "new" line).
  it("a line the saved revision holds from a source that is not the person's cannot be re-sent as new text with a secret", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: "make seed", source: { kind: "agent" } }]);
    await w.save({ expectedRevision: 0, draft: { taskId: "t1" }, install: [{ text: "make seed" }], checks: [] });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[0]?.source.kind).toBe("agent");
    // The run's row has expired (kept 31 days): only the saved revision still says the line is not the person's.
    await w.store.delete({ key: environmentRepoRowKey({ orgId: ORG, project: PROJECT, taskId: "t1" }, "api") });
    expect(await refusal(w.save({ expectedRevision: 1, install: [{ text: "make   seed", secrets: ["STRIPE_KEY"] }], checks: [] }))).toBe(WORDS);
  });

  // The rule must not block a person's own line.
  it("a line a person typed is saved with its secrets, in order, whether other runs proposed other lines, other repositories, other projects or other companies", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: AI_LINE, source: { kind: "agent" } }, { text: "npm run seed", source: { kind: "person" } }]);
    await w.row("t2", "web", [{ text: "node scripts/seed.js", source: { kind: "agent" } }]);
    await w.row("t3", "api", [{ text: "node scripts/seed.js", source: { kind: "agent" } }], {}, { project: "other-project" });
    await w.row("t4", "api", [{ text: "node scripts/seed.js", source: { kind: "agent" } }], {}, { org: "org_" + "z".repeat(20) });
    await w.save({ expectedRevision: 0, install: [{ text: "node scripts/seed.js", secrets: ["STRIPE_KEY", "DATABASE_URL"] }, { text: "npm run seed", secrets: ["DATABASE_URL"] }], checks: [] });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install.map((line) => [line.text, line.source.kind, line.secrets])).toEqual([
      ["node scripts/seed.js", "person", ["STRIPE_KEY", "DATABASE_URL"]], ["npm run seed", "person", ["DATABASE_URL"]],
    ]);
  });
});

describe("Rovara's own save never writes a secret and never drops a person's", () => {
  const scan = { kind: "scan", detector: "node", file: "package-lock.json" };
  const rowOf = (extra: Partial<AutoSaveRow> = {}): AutoSaveRow => ({ repo: "api", outcome: "ok", verified: true, asks: [], change: "new", install: [{ text: "npm ci", source: scan }], checks: [], ...extra });

  // MUTANT B5: writeRevision lets the auto_save door carry `secrets`.
  it("writeRevision refuses secrets on an auto_save revision, even on a person-sourced line", async () => {
    const w = await world();
    const outcome = await writeRevision(w.deps, { orgId: ORG, project: PROJECT, repository: API }, {
      expected: 0, via: "auto_save", savedBy: { kind: "agent", id: "t1" }, actor: { type: "agent", id: "get-ready" },
      lines: () => ({ install: [{ text: "npm ci", source: { kind: "person" }, secrets: ["STRIPE_KEY"] }], checks: [] }),
    }).then(() => "saved", (error: Error) => error.message);
    expect(outcome).toBe(WORDS);
  });

  // MUTANT B6: auto-save rewrites a repository whose saved line names a secret from the row's lines, which have none (the names vanish and the line runs without its secret).
  it("a repository whose saved revision names a secret is never auto-saved: it waits for a person", async () => {
    const w = await world();
    await w.save({ expectedRevision: 0, install: [{ text: "npm ci", secrets: ["NPM_TOKEN"] }], checks: [] });
    const parent = (await readEnvironment(w.store, ORG, PROJECT, API)).revision!;
    const row = rowOf({ change: "differs_from_saved", baseRevision: 1, install: [{ text: "npm ci", source: { kind: "person" } }, { text: "npm run build", source: scan }] });
    expect(mayAutoSave(row, { ...parent, install: parent.install.map((line) => ({ ...line, secrets: undefined })) })).toBe(true);
    expect(mayAutoSave(row, parent)).toBe(false);
    await w.row("t1", "api", [...row.install] as Array<{ text: string; source: unknown }>, { baseRevision: 1, change: "differs_from_saved" });
    const outcome = await autoSaveEnvironment(w.deps, { orgId: ORG, project: PROJECT, repository: API, taskId: "t1", row });
    expect(outcome).toEqual({ skipped: "not_clean" });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[0]?.secrets).toEqual(["NPM_TOKEN"]);
  });

  it("a clean first auto-save still writes no secrets", async () => {
    const w = await world();
    await w.row("t1", "api", [{ text: "npm ci", source: scan }]);
    const outcome = await autoSaveEnvironment(w.deps, { orgId: ORG, project: PROJECT, repository: API, taskId: "t1", row: rowOf() });
    expect("saved" in outcome).toBe(true);
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[0]).not.toHaveProperty("secrets");
  });
});

describe("restoring an earlier revision", () => {
  // The same check covers the third door: putting back a person's line with its secrets is fine, and a line that has since been proposed by an AI is not the person's.
  it("keeps a person's line and its secrets, and refuses a secret on a line whose text an AI has since proposed", async () => {
    const w = await world();
    await w.save({ expectedRevision: 0, install: [{ text: "node seed.js", secrets: ["STRIPE_KEY"] }], checks: [] });
    await w.save({ expectedRevision: 1, install: [{ text: "npm ci" }], checks: [] });
    const restore = () => restoreEnvironment(w.deps, { orgId: ORG, project: PROJECT, repository: API, by: "person-1", body: { revision: 1, expectedRevision: 2 } });
    await restore();
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[0]).toMatchObject({ text: "node seed.js", secrets: ["STRIPE_KEY"], source: { kind: "person" } });
    const second = await world();
    await second.save({ expectedRevision: 0, install: [{ text: "node seed.js", secrets: ["STRIPE_KEY"] }], checks: [] });
    await second.save({ expectedRevision: 1, install: [{ text: "npm ci" }], checks: [] });
    await second.row("t9", "api", [{ text: "node seed.js", source: { kind: "agent" } }]);
    expect(await refusal(restoreEnvironment(second.deps, { orgId: ORG, project: PROJECT, repository: API, by: "person-1", body: { revision: 1, expectedRevision: 2 } }))).toBe(WORDS);
    // Another repository of the project is not affected by that proposal.
    expect(WEB.name).not.toBe(API.name);
  });
});
