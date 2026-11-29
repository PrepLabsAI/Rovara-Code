// #1649: `rovara project add` registers its project as the person signed in with `rovara login` (the CLI's own token, never the install admin's), in the
// company they are a live owner or admin of. The hosted broker's shape, as tests/contract/client-github-bindings-hosted.test.ts builds it: one installation
// bound to the person's company, another bound to a second company, no top-level `githubBindings` or `companies`.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ProjectDefinitionSchema } from "@agentx/contracts";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { PERSON_PROJECT_ADD_REFUSED } from "../../packages/broker/src/aws/developer-routes.js";
import { SERVER_GITHUB_CREDENTIAL_REF } from "../../packages/cli/src/setup/project-add.js";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";
import { createBroker, loadSlackBroker } from "../support/slack-broker.js";

const COMPANY = "org_personprojectadd0000";
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb";
const INSTALLATION = 700001;
const OTHER_INSTALLATION = 88;
const INSTALLATION_OF: Record<string, number> = { acme: INSTALLATION, "other-co": OTHER_INSTALLATION };
const ownerOf = (url: string) => /^https:\/\/github\.com\/([^/]+)\//.exec(url)![1]!;
const BINDING = { deploymentMode: "ec2-ebs", launchTemplateId: "lt-0123456789abcdef0", subnets: [{ availabilityZone: "us-east-1a", subnetId: "subnet-0123456789abcdef0" }], volumeSizeGiB: 20, volumeType: "gp3" };

beforeAll(loadSlackBroker);

/** The definition `project add` builds: the CLI's own commands, timeouts and instructions, and the placeholder credential the server replaces. */
const definition = (repository = "acme/web", extra: Record<string, unknown> = {}) => ProjectDefinitionSchema.parse({
  name: "web", revision: 1,
  repositories: [{ name: "web", url: `https://github.com/${repository}.git`, path: "repo/web", defaultBranch: "main", credentialRef: SERVER_GITHUB_CREDENTIAL_REF }],
  setup: [{ cwd: "repo/web", executable: "npm", args: ["ci"], timeoutSeconds: 900 }], readiness: [{ cwd: "repo/web", executable: "npm", args: ["test"], timeoutSeconds: 1_200 }],
  orchestratorInstructions: "Work in the repository.", ...extra,
});

async function hosted(options: { role?: "owner" | "admin" | "member"; member?: boolean } = {}) {
  const h = companyRouteHarness();
  const bindings = new GithubInstallationBindings(h.db, "State");
  await bindings.claimOperator(COMPANY, { installationId: INSTALLATION, accountLogin: "acme" });
  await bindings.claimOperator(OTHER, { installationId: OTHER_INSTALLATION, accountLogin: "other-co" });
  // The CLI's own sign-in: a session of no registered client, signed in with Slack.
  h.db.set({ ...h.db.get("SESSION#session", "META")!, amr: "slack", endsAt: 4_000_000_000 });
  if (options.member !== false) {
    h.db.set({ pk: `COMPANY_MEMBER#${PERSON}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: PERSON, joinedAt: TIME, joinedVia: "install", companyId: COMPANY, role: options.role ?? "owner" });
  }
  const reader = companyMembershipFromDynamo(h.db, "SignIn");
  h.deps.developer.companies = { companyOf: (personId: string) => reader.companyOf(personId), membershipOf: (personId: string) => reader.membershipOf!(personId) };
  const clientProjects = {
    credentialRef: "github-app",
    repositories: vi.fn(async () => []),
    repositoryDefaults: vi.fn(async () => ({ owner: "acme", name: "web", defaultBranch: "main" })),
    repositoryInstallation: vi.fn(async (url: string) => ({ installationId: INSTALLATION_OF[ownerOf(url)]!, suspended: false })),
    workerBinding: async () => BINDING,
    bindings,
  };
  const extra = { documentClient: h.db, developer: h.deps.developer, clientProjects,
    githubPullRequests: { installationIdFor: vi.fn(async (url: string) => INSTALLATION_OF[ownerOf(url)]!) },
    githubBindingInstallations: { get: async () => undefined, page: async () => ({ installations: [], more: false }) },
  };
  const broker = createBroker({ extra });
  // No `azp`: the Rovara CLI's own token, which the broker verifies as the person's developer sign-in.
  const token = `Bearer ${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({})).toString("base64url")}.test`;
  const register = (body: unknown) => broker.handler({ rawPath: "/v1/dev/projects", rawQueryString: "", headers: { authorization: token }, body: JSON.stringify(body),
    requestContext: { requestId: "person-project-add", http: { method: "POST" } } });
  const written = () => h.db.find((item) => typeof item.pk === "string" && /(^|#)PROJECT#/.test(item.pk) && item.sk === "REV#000000000001");
  return { ...h, register, written, clientProjects };
}
const json = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

describe("#1649: POST /v1/dev/projects, rovara project add as the signed-in person", () => {

  it("a company owner's project is saved in their company, with the install's GitHub credential, and they administer it", async () => {
    const h = await hosted({ role: "owner" });
    const response = await h.register({ definition: definition(), runtimeBinding: BINDING, preflight: true });
    expect(response.statusCode).toBe(200);
    const rows = h.written();
    expect(rows.map((row) => row.pk)).toEqual([`ORG#${COMPANY}#PROJECT#web`]);
    const saved = rows[0]!.definition as { repositories: Array<{ credentialRef: string }>; setup: unknown[]; readiness: unknown[]; orchestratorInstructions: string };
    expect(saved.repositories[0]!.credentialRef).toBe("github-app");
    // Everything else is the CLI's own definition, unchanged.
    expect({ setup: saved.setup, readiness: saved.readiness, orchestratorInstructions: saved.orchestratorInstructions })
      .toEqual({ setup: definition().setup, readiness: definition().readiness, orchestratorInstructions: definition().orchestratorInstructions });
    expect(h.db.get(`ORG#${COMPANY}#MEMBER#${PERSON}`, "PROJECT#web")).toMatchObject({ role: "administrator" });
    // Nothing in the old no-company layout.
    expect(h.db.get("PROJECT#web", "REV#000000000001")).toBeUndefined();
    expect(h.db.get(`MEMBER#${PERSON}`, "PROJECT#web")).toBeUndefined();
    // The answer carries the saved project, so the CLI's file keeps the credential the server set.
    expect((json(response).project as { definition: { repositories: Array<{ credentialRef: string }> } }).definition.repositories[0]!.credentialRef).toBe("github-app");
  });

  it("a company admin may add a project too", async () => {
    const h = await hosted({ role: "admin" });
    expect((await h.register({ definition: definition(), runtimeBinding: BINDING })).statusCode).toBe(200);
    expect(h.written().map((row) => row.pk)).toEqual([`ORG#${COMPANY}#PROJECT#web`]);
  });

  it.each([["a company member", { role: "member" as const }], ["a person in no company", { member: false }]])("%s is refused before anything is read about the project", async (_label, options) => {
    const h = await hosted(options);
    const response = await h.register({ definition: definition(), runtimeBinding: BINDING });
    expect(response.statusCode).toBe(403);
    expect(json(response).error).toEqual({ code: "FORBIDDEN", message: PERSON_PROJECT_ADD_REFUSED });
    expect(h.written()).toEqual([]);
    expect(h.clientProjects.repositoryInstallation).not.toHaveBeenCalled();
  });

  it("refuses a repository on another company's GitHub installation, and writes nothing", async () => {
    const h = await hosted({ role: "owner" });
    const response = await h.register({ definition: definition("other-co/payroll"), runtimeBinding: BINDING });
    expect(json(response).error).toMatchObject({ code: "CONFIG_INVALID" });
    expect(String((json(response).error as { message: string }).message)).toContain("the GitHub App cannot access other-co/payroll");
    expect(h.written()).toEqual([]);
  });

  it("takes no setup approval or takeover from the request", async () => {
    const h = await hosted({ role: "owner" });
    const response = await h.register({ definition: definition(), runtimeBinding: BINDING, takeOwnership: true, takeOwnershipReason: "because",
      setupApproval: { proposalRef: "project-setup-proposals/x.json", proposalSha256: "a".repeat(64), decision: "approve" } });
    expect(response.statusCode).toBe(200);
    expect(h.written()[0]).not.toHaveProperty("setupApproval");
  });

  it("runs the project on the install's own workers, never on a launch template or subnets the request names", async () => {
    const h = await hosted({ role: "owner" });
    const named = { ...BINDING, launchTemplateId: "lt-0fffffffffffffff0", subnets: [{ availabilityZone: "us-east-1b", subnetId: "subnet-0fffffffffffffff0" }] };
    expect((await h.register({ definition: definition(), runtimeBinding: named })).statusCode).toBe(200);
    expect(h.written()[0]!.runtimeBinding).toMatchObject({ launchTemplateId: BINDING.launchTemplateId, subnets: BINDING.subnets });
  });

  it("refuses a definition that does not read, saying what is wrong", async () => {
    const h = await hosted({ role: "owner" });
    const response = await h.register({ definition: { name: "web" }, runtimeBinding: BINDING });
    expect(json(response).error).toMatchObject({ code: "CONFIG_INVALID" });
    expect(String((json(response).error as { message: string }).message)).toMatch(/^the project definition is invalid: /);
    expect(h.written()).toEqual([]);
  });
});
