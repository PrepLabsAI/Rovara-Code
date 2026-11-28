// Spec 053 FR-003 (Ruling 5): saving a project's models refuses an approved thinking level the model
// does not support, listing the supported levels. A model the catalog does not know is accepted and checked at first use.
// #1650: a project is always registered in a company, so this drives the company's own registration.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createBroker, issuer, loadSlackBroker } from "../support/slack-broker.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const IDENTITY = { issuer, subject: "admin-subject", ownerKey: "a".repeat(64), isAdministrator: true, claims: {} };
type Module = { registerProjectForTests: (input: unknown, identity: unknown, value: unknown, companyId: string) => Promise<unknown> };
let module: Module;
beforeAll(async () => { module = await loadSlackBroker() as unknown as Module; });

beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());

const sonnet = { provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-4-6", thinkingLevel: "medium", label: "Sonnet" };
const glm = (thinkingLevel: string) => ({ provider: "openrouter", modelId: "z-ai/glm-5.3", thinkingLevel, label: "GLM 5.3" });

function definition(models: unknown, revision = 1): Record<string, unknown> {
  return {
    name: "payments", revision,
    repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }],
    setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
    models,
  };
}

const runtimeBinding = {
  deploymentMode: "ec2-ebs" as const,
  launchTemplateId: "lt-0123456789abcdef0",
  subnets: [{ availabilityZone: "us-east-1a", subnetId: "subnet-0123456789abcdef0" }],
  volumeSizeGiB: 20,
  volumeType: "gp3" as const,
};

function register(brokerInput: unknown, models: unknown) {
  return module.registerProjectForTests(brokerInput, IDENTITY, { definition: definition(models), runtimeBinding }, COMPANY);
}

describe("registering a project's models", () => {
  it("refuses a level the model does not support, names the supported levels, and stores nothing", async () => {
    const { brokerInput, db } = createBroker({ slack: false });
    await expect(register(brokerInput, { default: sonnet, approved: [sonnet, glm("medium")] })).rejects.toMatchObject({
      code: "CONFIG_INVALID", statusCode: 400,
      message: 'CONFIG_INVALID: GLM 5.3 (z-ai/glm-5.3) does not support thinking level "medium"; supported: low, high',
    });
    expect(db.find((row) => row.entityType === "PROJECT")).toEqual([]);
  });

});

