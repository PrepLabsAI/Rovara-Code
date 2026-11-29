// ENVREC: what the Environment routes answer. The caller's access (the project is theirs to use, and whether they may save) is the developer API's; what this holds is what the routes then say: every repository of the
// project with its state in fixed words, the saved revision without its storage keys, a save only for a caller who may, and a repository that is not the project's is not found.
import { describe, expect, it } from "vitest";
import { projectMetaKey, type AuditSink } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { environmentRoute, type EnvironmentRouteInput } from "../../packages/broker/src/aws/environment-routes.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const REPOSITORIES = [{ name: "api", url: "https://github.com/acme/api.git", path: "repo/api" }, { name: "web", url: "https://github.com/acme/web.git", path: "repo/web" }];

async function world(maySave = true) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(TEST_COMPANY, "shop"), entityType: "PROJECT_META", companyId: TEST_COMPANY, project: "shop", incarnationRevision: 1, status: "active" } });
  const audit: AuditSink = { stage: () => [], record: async () => undefined };
  const call = (input: Partial<EnvironmentRouteInput> & Pick<EnvironmentRouteInput, "method">) =>
    environmentRoute({ store, audit, now: () => Date.UTC(2026, 10, 29), orgId: TEST_COMPANY, project: "shop", repositories: REPOSITORIES, personId: "person-1", maySave: async () => maySave, ...input });
  return { store, call };
}
const save = { expectedRevision: 0, install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test" }] };

describe("the Environment routes", () => {
  it("lists every repository of the project: a saved one with its revision (no storage keys), the others as not set up in fixed words", async () => {
    const w = await world();
    await w.call({ method: "PUT", repo: "api", body: save });
    const view = await w.call({ method: "GET" }) as { repos: Array<Record<string, unknown>> };
    expect(view.repos.map((repo) => [repo["repo"], repo["state"]])).toEqual([["api", "set_up"], ["web", "not_set_up"]]);
    expect(view.repos[1]!["words"]).toBe("No setup is saved for this repository yet. Run Get ready to save one.");
    const current = view.repos[0]!["current"] as Record<string, unknown>;
    expect(current).toMatchObject({ repo: "api", revision: 1, via: "person", savedBy: { kind: "person", id: "person-1" }, install: [{ text: "npm ci", source: { kind: "person" } }] });
    for (const key of ["pk", "sk", "entityType", "orgId", "project"]) expect(current, key).not.toHaveProperty(key);
  });

  it("a caller who may not save is refused and nothing is saved; a repository that is not the project's is not found; a stale save is refused", async () => {
    const refused = await world(false);
    await expect(refused.call({ method: "PUT", repo: "api", body: save })).rejects.toThrow(/^FORBIDDEN: Only a company owner or admin, or this project's administrator, may save an Environment/u);
    expect(((await refused.call({ method: "GET" })) as { repos: Array<{ state: string }> }).repos.map((repo) => repo.state)).toEqual(["not_set_up", "not_set_up"]);
    const w = await world();
    await expect(w.call({ method: "PUT", repo: "other", body: save })).rejects.toThrow(/^NOT_FOUND: repository not found/u);
    await w.call({ method: "PUT", repo: "api", body: save });
    await expect(w.call({ method: "PUT", repo: "api", body: save })).rejects.toThrow(/^CHANGE_STALE: /u);
  });
});
