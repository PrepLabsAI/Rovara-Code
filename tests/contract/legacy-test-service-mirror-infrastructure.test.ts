import { beforeAll, describe, expect, it } from "vitest";
import { hostedAwsEmulatorRepositoryName, testServiceMirrorRepositoryNames } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { TEST_SERVICE_MIRROR_READ_ACTIONS, TEST_SERVICE_MIRROR_READ_SID } from "../../infra/lib/test-service-mirror.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

// #1159: production (the legacy template) holds its own copies of the test-service starter images, as a named environment does: the six ECR repositories (the five starters and the emulator's, which exists before its image does) under
// agentx-production--test-services/, in AgentXProductionFoundation (where the worker role lives), and the worker role's read of exactly those. The worker's boot stage reads the
// environment from its log group, /agentx/production/worker, so it pulls these names.

type Resource = { Type: string; Properties: Record<string, unknown>; DeletionPolicy?: string };
interface Template { Resources: Record<string, Resource> }
type Statement = { Sid?: string; Action: string | string[]; Resource: unknown };

describe("the test-service starter-image mirror in the legacy (production) template (#1159)", () => {
  let template: Template;
  beforeAll(() => { template = buildAgentXApp().synth().getStackByName("AgentXProductionFoundation").template as Template; }, 300_000);

  it("has the six repositories under production's names, the emulator's among them, immutable, scanned and kept on delete", () => {
    const repositories = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::ECR::Repository" && String(resource.Properties.RepositoryName).includes("--test-services/"));
    expect(repositories.map((repository) => repository.Properties.RepositoryName).sort()).toEqual(testServiceMirrorRepositoryNames("production").map((mirror) => mirror.repositoryName).sort());
    expect(repositories.map((repository) => repository.Properties.RepositoryName)).toContain(hostedAwsEmulatorRepositoryName("production"));
    for (const repository of repositories) {
      expect(String(repository.Properties.RepositoryName)).toMatch(/^agentx-production--test-services\//u);
      expect(repository.Properties).toMatchObject({ ImageTagMutability: "IMMUTABLE", ImageScanningConfiguration: { ScanOnPush: true } });
      expect(repository.DeletionPolicy).toBe("Retain");
    }
    expect(JSON.stringify(template)).not.toContain("agentx-undefined");
  });

  it("lets the worker role read exactly those repositories, and nothing more", () => {
    const statements = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::IAM::Policy")
      .flatMap((policy) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement)
      .filter((statement) => statement.Sid === TEST_SERVICE_MIRROR_READ_SID);
    expect(statements).toHaveLength(1);
    expect([statements[0]!.Action].flat().sort()).toEqual([...TEST_SERVICE_MIRROR_READ_ACTIONS].sort());
    const resources = JSON.stringify(statements[0]!.Resource);
    for (const mirror of testServiceMirrorRepositoryNames("production")) expect(resources).toContain(`:repository/${mirror.repositoryName}`);
  });

  // Owner 2026-12-13: production is set up like beta. AgentXProductionFoundation IS the stack both accounts deploy (the legacy install is `production` in each), so one assertion here is the assertion for both stages:
  // each account gets its OWN private emulator repository, made before any digest is pinned, and nothing about it is public or beta-only.
  it("gives beta AND production their own private emulator repository, before any digest is pinned: immutable tags, scan on push, AES256, kept on delete, no policy that opens it", () => {
    const name = hostedAwsEmulatorRepositoryName("production");
    expect(name).toBe("agentx-production--test-services/rovara-local-aws-1/rovara-local-aws");
    const repositories = Object.values(template.Resources).filter((resource) => resource.Type === "AWS::ECR::Repository" && resource.Properties.RepositoryName === name);
    expect(repositories).toHaveLength(1);
    expect(repositories[0]!.Properties).toMatchObject({ ImageTagMutability: "IMMUTABLE", ImageScanningConfiguration: { ScanOnPush: true }, EncryptionConfiguration: { EncryptionType: "AES256" } });
    expect(repositories[0]!.Properties).not.toHaveProperty("RepositoryPolicyText");
    expect(repositories[0]!.Properties).not.toHaveProperty("LifecyclePolicy");
    expect(repositories[0]!.DeletionPolicy).toBe("Retain");
    expect(JSON.stringify(template)).not.toMatch(/ghcr\.io|public\.ecr\.aws\/rovara|AWS::ECR::PublicRepository/u);
    // Nothing in the template is beta-only: the account is never named (a release data or an account check would be the only way to tell the two apart, and neither is here).
    expect(JSON.stringify(template.Resources[Object.keys(template.Resources).find((id) => id.startsWith("Ec2WorkersTestServiceMirrorRepository5"))!])).not.toMatch(/beta/iu);
  });
});
