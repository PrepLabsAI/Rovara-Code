// DEC 254zzz495 (N3): hosted project registration never takes the no-automated-tests fact from its body. The fact is not a definition field, so the strict definition refuses it and nothing is stored; the same
// request without it registers as usual and stores none. #1650: a project is always registered in a company, so this drives the company's own registration.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { createBroker, issuer, loadSlackBroker } from "../support/slack-broker.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const REVISION = { pk: `ORG#${COMPANY}#PROJECT#payments`, sk: "REV#000000000001" };
const IDENTITY = { issuer, subject: "admin-subject", ownerKey: "a".repeat(64), isAdministrator: true, claims: {} };
const runtimeBinding = {
  deploymentMode: "ec2-ebs" as const, launchTemplateId: "lt-0123456789abcdef0",
  subnets: [{ availabilityZone: "us-east-1a", subnetId: "subnet-0123456789abcdef0" }], volumeSizeGiB: 20, volumeType: "gp3" as const,
};
const definition = (extra: Record<string, unknown> = {}) => ({
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work (revision 1).",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }], ...extra,
});

type Module = { registerProjectForTests: (input: unknown, identity: unknown, value: unknown, companyId: string) => Promise<Record<string, unknown>> };
let module: Module;
beforeAll(async () => { module = await loadSlackBroker() as unknown as Module; });

/** One table with the company's GitHub App installation bound to it, and the company's registration over it. */
async function companyBroker() {
  const db = new FakeDynamoDb();
  const githubBindings = new GithubInstallationBindings(db, "state");
  await githubBindings.backfill(async () => []);
  await githubBindings.claim(COMPANY, 77, "example", "operator");
  const { brokerInput } = createBroker({ slack: false, extra: {
    documentClient: db, githubBindings,
    githubPullRequests: { reconcilePullRequest: vi.fn(), getPullRequest: vi.fn(), updatePullRequest: vi.fn(), installationIdFor: vi.fn(async () => 77) },
  } });
  return { db, register: (value: unknown) => module.registerProjectForTests(brokerInput, IDENTITY, value, COMPANY) };
}

describe("hosted project registration and the no-automated-tests fact", () => {
  it("refuses a definition that names the fact and stores no revision", async () => {
    const { register, db } = await companyBroker();
    const fact = { at: "2026-11-24T00:00:00.000Z", looked: ["makefile"] };
    await expect(register({ definition: definition({ noAutomatedTests: fact }), runtimeBinding })).rejects.toThrow();
    expect(db.get(REVISION.pk, REVISION.sk)).toBeUndefined();
  });
  it("registers a request that carries the fact beside the definition, and stores none on the row or in the definition", async () => {
    const { register, db } = await companyBroker();
    const fact = { at: "2026-11-24T00:00:00.000Z", looked: ["makefile"] };
    expect(await register({ definition: definition(), runtimeBinding, noAutomatedTests: fact })).toMatchObject({ duplicate: false });
    const row = db.get(REVISION.pk, REVISION.sk) as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("noAutomatedTests");
    expect(row["definition"]).not.toHaveProperty("noAutomatedTests");
    expect(JSON.stringify(row)).not.toContain("makefile");
  });
});
