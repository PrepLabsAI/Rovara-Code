import { expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID } from "@agentx/contracts";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const B = "org_bbbbbbbbbbbbbbbbbbbb";
const NOW = "2026-11-14T12:00:00.000Z";
const setup = () => {
  const db = new FakeDynamoDb();
  const store = new GithubInstallationBindings(db, "state", () => Date.parse(NOW));
  return { db, store };
};
const refusal = async (work: Promise<unknown>) => work.catch((error: { code: string; message: string }) => ({ code: error.code, message: error.message }));
const binding = (installationId: number, companyId: string) => ({ pk: `GITHUB_INSTALLATION#${installationId}`, sk: "BINDING", entityType: "GITHUB_INSTALLATION_BINDING", installationId,
  accountLogin: "shared-account", companyId, boundAt: NOW, boundBy: "operator-lambda" });
it("#1650: an installation with no binding, or one bound to the built-in placeholder, is nobody's", async () => {
  const { db, store } = setup();
  db.set(binding(2, IMPLICIT_COMPANY_ID));
  db.set(binding(3, A));
  expect(await store.ownersOf([1, 2, 3])).toEqual([undefined, undefined, A]);
  for (const id of [1, 2]) expect(await store.ownerAndState(id)).toEqual({ owner: undefined, state: "active", bound: false });
  await expect(store.requireBound(IMPLICIT_COMPANY_ID, 2)).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
  expect(await store.markLifecycle(2, "suspend", "00000000-0000-4000-8000-000000000001")).toEqual({ outcome: "unbound" });
});
it("#1650: a placeholder-bound installation is claimable by the next company that connects it, and only once", async () => {
  const { db, store } = setup();
  db.set(binding(1, IMPLICIT_COMPANY_ID));
  db.set(binding(2, IMPLICIT_COMPANY_ID));
  expect(await store.claimPerson(A, { installationId: 1, accountLogin: "shared-account" }, "c".repeat(64))).toBe("bound");
  expect(db.get("GITHUB_INSTALLATION#1", "BINDING")).toMatchObject({ companyId: A, boundBy: "c".repeat(64) });
  expect(await store.claimPerson(B, { installationId: 1, accountLogin: "shared-account" }, "d".repeat(64))).toBe("taken");
  await store.claimOperator(B, { installationId: 2, accountLogin: "shared-account" });
  expect(db.get("GITHUB_INSTALLATION#2", "BINDING")).toMatchObject({ companyId: B, boundBy: "operator-lambda" });
  expect((await store.companyInstallations(B)).map((row) => row.installationId)).toEqual([2]);
  await expect(store.claimOperator(A, { installationId: 2, accountLogin: "shared-account" })).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
  expect(db.get("GITHUB_INSTALLATION#2", "BINDING")).toMatchObject({ companyId: B });
});
it("#1650: a repository event for an unbound installation writes nothing, never a row under the placeholder", async () => {
  const { db, store } = setup();
  db.set(binding(2, IMPLICIT_COMPANY_ID));
  const before = JSON.stringify([...db.items]);
  for (const id of [1, 2]) {
    expect(await store.markRepositories(id, [{ fullName: "acme/app", reason: "removed" }], "00000000-0000-4000-8000-000000000002")).toEqual({ outcome: "unbound" });
    expect(await store.clearRepositories(id, ["acme/app"], "00000000-0000-4000-8000-000000000003")).toEqual({ outcome: "unbound" });
  }
  expect(JSON.stringify([...db.items])).toBe(before);
  expect(db.find((row) => String(row.pk).startsWith(`ORG#${IMPLICIT_COMPANY_ID}#`))).toEqual([]);
});
it("has byte-identical fixed refusals for unknown, other company, unreadable and invalid inputs", async () => {
  const { db, store } = setup();
  await store.claimOperator(A, { installationId: 1, accountLogin: "shared-account" });
  db.set({ pk: "GITHUB_INSTALLATION#2", sk: "BINDING", entityType: "broken", companyId: A, installationId: 2 });
  const answers = await Promise.all([store.requireBound(B, 1), store.requireBound(A, 3), store.requireBound(A, 2), store.requireBound("bad", 1), store.claimOperator(B, { installationId: 1, accountLogin: "shared-account" })].map(refusal));
  for (const answer of answers) expect(answer).toEqual(answers[0]);
  expect(JSON.stringify(answers)).not.toMatch(/shared-account|org_|operator|installationId/);
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "77", null, undefined]) {
    expect(await refusal(store.requireBound(A, id as number))).toEqual(answers[0]);
    expect(await refusal(store.ownerAndState(id as number))).toEqual(answers[0]);
  }
});
it("atomically refuses concurrent other-company claims", async () => {
  const { store } = setup();
  const results = await Promise.allSettled([store.claimOperator(A, { installationId: 1, accountLogin: "shared-account" }), store.claimOperator(B, { installationId: 1, accountLogin: "shared-account" })]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
});
it("refuses malformed stored metadata and storage failures without leaking causes", async () => {
  for (const changes of [{ companyId: "bad" }, { installationId: 2 }, { entityType: "bad" }, { accountLogin: null }, { boundAt: "bad" }, { boundBy: "" }]) {
    const { db, store } = setup();
    await store.claimOperator(A, { installationId: 1, accountLogin: "shared-account" });
    db.set({ ...db.get("GITHUB_INSTALLATION#1", "BINDING")!, ...changes });
    await expect(store.ownerAndState(1)).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
  }
  const { db, store } = setup();
  db.injectFault({ command: "GetCommand", error: { name: "Failure", message: "private-canary" } });
  expect(JSON.stringify(await refusal(store.ownerAndState(1)))).not.toContain("private-canary");
});

import { generateKeyPairSync } from "node:crypto";
import { FakeHostModel } from "@agentx/broker/fakes";
import { GitHubAppCredentialProvider } from "../../packages/broker/src/plugins/code-host/github/client.js";
import { githubClientChecks, RecordingNetwork, TenantBinding, type GitHubClientWorld } from "../support/ports/github-client-conformance.js";
import { GITHUB_ORG_SCOPE, GITHUB_OTHER_URL, GITHUB_REPO_URL, GitHubFixtureApi } from "../support/ports/github-fixture-api.js";
const GITHUB_NOW = Date.parse(NOW);
const WORKING_BRANCH = (n: number) => `agentx/00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function githubModel() { return new FakeHostModel({ url: GITHUB_REPO_URL, id: "4242", fullName: "acme/app", webBase: "https://github.com" }); }
function conformanceWorld(): GitHubClientWorld {
  const db = new FakeDynamoDb();
  const store = new GithubInstallationBindings(db, "state");
  const model = githubModel();
  const api = new GitHubFixtureApi(model);
  const net = new RecordingNetwork(api.fetch);
  const binding = new class extends TenantBinding {
    override refuse(_orgId: string): void {
      void _orgId;
      db.set({ ...db.get("GITHUB_INSTALLATION#77", "BINDING")!, companyId: B });
    }
  }();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const client = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fetchImplementation: net.fetch,
    now: () => GITHUB_NOW, requireInstallationBound: async (org, id, repo) => { await binding.hook(org, id, repo); await store.requireBound(org, id, repo); },
  });
  return {
    client, net, binding, repositoryUrl: GITHUB_REPO_URL, strangerUrl: GITHUB_OTHER_URL, credentialRef: "github", scope: GITHUB_ORG_SCOPE, otherScope: { orgId: "org_bbbbbbbbbbbbbbbbbbbb" },
    installationId: 77, repositoryId: 4242,
    async prepare() {
      await store.claimOperator(GITHUB_ORG_SCOPE.orgId, { installationId: 77, accountLogin: "shared-account" });
      const headSha = model.commit(WORKING_BRANCH(1), { "src/a.ts": "export const a = 1;\n", "src/big.txt": "x".repeat(4_000) });
      model.setAccount("priya", "write");
      const { cr } = model.reconcile({ sourceBranch: WORKING_BRANCH(1), targetBranch: "main", title: "Add a", draft: true });
      const comment = model.addReviewComment(cr.id, "priya", "Please rename this.", "src/a.ts", 1);
      let fresh = 100;
      return {
        number: Number(cr.id), headSha, commentId: comment.id, largeFile: "src/big.txt",
        freshBranch: () => { fresh += 1; const branch = `agentx/00000000-0000-4000-8000-${String(fresh).padStart(12, "0")}`; model.commit(branch, { [`src/${String(fresh)}.ts`]: "export const b = 1;\n" }); return branch; },
      };
    },
  };
}

for (const prefix of ["tenant: every call", "tenant: a refused binding"]) {
  it(`real binding store conformance: ${prefix}`, async () => {
    await githubClientChecks.find(check => check.name.startsWith(prefix))!.run(conformanceWorld());
  });
}

it("the legacy installation seam uses the existing cache and uninstalled refusal", async () => {
  const { GitHubAppCredentialProvider: LegacyProvider } = await import("../../packages/broker/src/github-app.js");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let calls = 0;
  const provider = new LegacyProvider({ credentialRef: "github", appId: "1", getPrivateKey: async () => privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fetchImplementation: async (input) => { calls++; return (input instanceof Request ? input.url : input.toString()).includes("missing") ? new Response("", { status: 404 }) : Response.json({ id: 77, account: { login: "acme" } }); } });
  expect(await provider.installationIdFor("https://github.com/acme/app.git")).toBe(77);
  expect(await provider.installationIdFor("https://github.com/acme/app.git")).toBe(77);
  expect(calls).toBe(1);
  const unknown = await refusal(provider.installationIdFor("https://github.com/missing/app.git"));
  expect(unknown).toEqual(await refusal(provider.checkRepository({ credentialRef: "github", url: "https://github.com/missing/app.git" })));
});

it("filters whole runtime-validated lists within one total budget, preserving order", async () => {
  const module = await import("../../packages/broker/src/aws/github-credentials.js");
  const filter = (module as unknown as { filterInstallationsFor: (company: string, listed: unknown, bindings: unknown) => Promise<unknown> }).filterInstallationsFor;
  expect(filter).toBeTypeOf("function");
  const row = (id: number) => ({ installationId: id, accountLogin: "example", accountType: "Organization", repositorySelection: "all", status: "active", repositories: [{ fullName: "example/demo", githubRepositoryId: 42, private: true, defaultBranch: "main" }] });
  const db = new FakeDynamoDb(); const bindings = new module.GithubInstallationBindings(db, "state");
  const list = Array.from({ length: 100 }, (_, i) => ({ ...row(i + 1), repositories: Array.from({ length: 100 }, () => row(1).repositories[0]) }));
  for (const entry of list) db.set(binding(entry.installationId, A));
  expect(await filter(A, list, bindings)).toEqual(list);
  for (const bad of [null, {}, [row(1), { ...row(2), status: "private-canary" }], [row(1), { ...row(2), repositories: null }], [row(1), row(1)], [...list, row(101)], [{ ...row(1), repositories: Array.from({ length: 101 }, () => row(1).repositories[0]) }], [{ ...row(1), installationId: 0 }], [{ ...row(1), accountLogin: "x".repeat(8_000_001) }]]) {
    await expect(filter(A, bad, bindings)).rejects.toThrow(/^GITHUB_NOT_CONNECTED: the GitHub installation is not connected$/);
  }
  await expect(filter("private-canary", [row(1)], bindings)).rejects.toThrow(/^GITHUB_NOT_CONNECTED: the GitHub installation is not connected$/);
  // #1650: an unbound or placeholder-bound installation is nobody's, so no company (the placeholder included) sees it.
  db.set(binding(102, IMPLICIT_COMPANY_ID));
  for (const company of [A, IMPLICIT_COMPANY_ID]) expect(await filter(company, [row(101), row(102)], bindings)).toEqual([]);
});

it("applies a total deadline to list filtering", async () => {
  const { filterInstallationsFor } = await import("../../packages/broker/src/aws/github-credentials.js");
  const { boundedCompanyReads } = await import("../../packages/broker/src/aws/company-check.js");
  const db = new FakeDynamoDb(); let now = 0;
  const bindings = new GithubInstallationBindings({ send: async (command: unknown) => { now += 200; return db.send(command as never); } }, "state");
  const rows = Array.from({ length: 100 }, (_, index) => ({ installationId: index + 1, accountLogin: "example", accountType: "Organization" as const, repositorySelection: "all" as const, status: "active" as const, repositories: [] }));
  for (const row of rows) db.set(binding(row.installationId, A));
  expect(await filterInstallationsFor(A, rows, bindings)).toHaveLength(100);
  const budget = boundedCompanyReads(db, () => now);
  await expect(filterInstallationsFor(A, rows, bindings, budget)).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
});

it("operator store validates every claim field before its atomic write", async () => {
  for (const [companyId, installation] of [["private-canary", { installationId: 1, accountLogin: "example" }],
    [A, { installationId: 0, accountLogin: "example" }], [A, { installationId: 1, accountLogin: null }]] as const) {
    const { db, store } = setup();
    await expect(store.claimOperator(companyId, installation as never)).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(db.items.size).toBe(0);
  }
});
