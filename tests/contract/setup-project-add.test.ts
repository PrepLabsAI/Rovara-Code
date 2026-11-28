import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentXError, type E2EPolicy } from "@agentx/contracts";
import { NO_FIRST_PROJECT_NOTE, firstProjectStep } from "../../packages/cli/src/init/finish-steps.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { realSetupContext, type SetupCommandContext, type SetupRun } from "../../packages/cli/src/setup/command-context.js";
import { unattendedPrompter } from "../../packages/cli/src/init/prompts.js";
import { SERVER_GITHUB_CREDENTIAL_REF, addProject, ec2Binding, reapproveProjectSetup } from "../../packages/cli/src/setup/project-add.js";
import { addConnectorRevision } from "../../packages/cli/src/setup/connectors/revision.js";
import { initContext, memoryInitSecrets, progressHandle, scriptedPrompter, TEST_PRIVATE_KEY, type TestInitContext } from "../support/init-fakes.js";
import { MemoryParameterStore } from "../support/memory-parameter-store.js";
import { CONTROL_PLANE, STAGING_SETTINGS, accessToken, bindSetupSourceProvider, fakeControlPlane, fakeRepositories, fakeSlackChannels, memoryTokenStore, setupServices } from "../support/setup-fakes.js";

const FOUNDATION = { Ec2WorkerLaunchTemplateId: "lt-0123456789abcdef0", Ec2WorkerSubnets: "us-east-1a=subnet-0aaa1111bbbb2222c,us-east-1b=subnet-0ddd3333eeee4444f" };
let configDir: string;
beforeEach(async () => { configDir = await mkdtemp(join(tmpdir(), "agentx-projects-")); });
afterEach(async () => { await rm(configDir, { recursive: true, force: true }); });

const repositoriesFake = () => fakeRepositories({
  "acme/payments-api": { files: { "package.json": JSON.stringify({ name: "payments-api", scripts: { test: "vitest run" } }), "package-lock.json": "{}" } },
  "acme/docs": { files: {} },
});
const services = (plane = fakeControlPlane(), repositories = repositoriesFake()) => {
  bindSetupSourceProvider(plane, repositories);
  return { fetch: plane.fetch, repositories, configDir, stackOutputs: async (name: string) => (name === "agentx-staging-foundation" ? FOUNDATION : undefined) };
};
const session = { controlPlaneUrl: CONTROL_PLANE, accessToken: "admin-token" };

describe("the ec2-ebs binding from the foundation's outputs", () => {

  it("says which output is missing and what to do", () => {
    expect(() => ec2Binding({}, "agentx-staging-foundation")).toThrow("stack agentx-staging-foundation has no Ec2WorkerLaunchTemplateId output; upgrade the environment to a release with EC2 workers, then run this again");
    expect(() => ec2Binding({ Ec2WorkerLaunchTemplateId: FOUNDATION.Ec2WorkerLaunchTemplateId }, "agentx-staging-foundation")).toThrow("stack agentx-staging-foundation has no Ec2WorkerSubnets output");
  });

  it("says when the foundation stack does not exist at all, rather than blaming a missing output", () => {
    expect(() => ec2Binding(undefined, "agentx-staging-foundation")).toThrow("stack agentx-staging-foundation does not exist in this account and region; check --env and --region, or finish agentx init first");
  });
});

describe("agentx project add (FR-040)", () => {

  it("a later connector revision of a project added with project add carries no setup decision", async () => {
    const plane = fakeControlPlane();
    await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter(["acme/payments-api", "", true]), write: () => undefined, services: services(plane), flags: {} });
    const result = await addConnectorRevision({
      env: "staging", session, projectName: "payments-api", services: { fetch: plane.fetch, configDir, stackOutputs: async () => FOUNDATION },
      write: () => undefined, rerun: "agentx --env staging connector add linear --project payments-api",
      connector: { name: "linear", type: "linear", credentialRef: "linear", scopes: [{ alias: "pay", teamId: "c408e946-78aa-4db8-923e-f78053dd954f" }], tools: [{ name: "list_issues", access: "read" }] },
    });
    expect(result).toEqual({ revision: 2 });
    expect(plane.registered.at(-1)).toMatchObject({ definition: { revision: 2 } });
    expect((plane.registered.at(-1) as { definition: { e2e?: unknown } }).definition.e2e).toBeUndefined();
    expect((plane.registered.at(-1) as { setupApproval?: unknown }).setupApproval).toBeUndefined();
  });

  it("refuses a repository the app cannot see, naming the ones it can", async () => {
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(), flags: { repository: "acme/secret" } }))
      .rejects.toThrow("the GitHub App cannot see acme/secret; it sees acme/payments-api, acme/docs. Add the repository to the app's installation, or choose one of those");
  });

  describe("#1645: a repository the app cannot see yet", () => {
    const SETTINGS = "https://github.com/organizations/acme/settings/installations/777";
    /** The fake GitHub: acme/secret shows up in the installation after `after` looks, and a look in `failing` fails. */
    function growing(after: number, failing: number[] = []) {
      const base = fakeRepositories({
        "acme/payments-api": { files: {} }, "acme/docs": { files: {} },
        "acme/secret": { files: { "package.json": JSON.stringify({ name: "secret", scripts: { test: "vitest run" } }), "package-lock.json": "{}" } },
      });
      let looks = 0;
      const repositories = { ...base, list: async (token: string) => {
        looks += 1;
        if (failing.includes(looks)) throw new AgentXError("RUNTIME_UNAVAILABLE", "GitHub repository list failed with HTTP 502", 503);
        const all = await base.list(token);
        return looks > after ? all : all.filter((repo) => repo.fullName !== "acme/secret");
      } };
      return { repositories, looks: () => looks };
    }
    const clock = () => {
      let now = Date.parse("2026-11-28T12:00:00.000Z");
      const slept: number[] = [];
      return { slept, now: () => now, sleep: async (ms: number) => { slept.push(ms); now += ms; } };
    };

    it("opens the installation's page, waits until the app sees the repository, then registers it", async () => {
      const plane = fakeControlPlane();
      const github = growing(3);
      const time = clock();
      const opened: string[] = [];
      const lines: string[] = [];
      const result = await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: (line) => lines.push(line), services: services(plane, github.repositories),
        flags: { repository: "acme/secret", projectName: "secret", setupCommand: "npm ci", testCommand: "npm test" },
        repositoryAccess: { settingsUrl: SETTINGS, wait: { ...time, openBrowser: async (url) => { opened.push(url); } } } });
      expect(opened).toEqual([SETTINGS]);
      expect(lines.slice(0, 3)).toEqual(["The GitHub App can't see acme/secret yet.", `Opening GitHub so you can add it: ${SETTINGS}`, "Waiting for access… (Ctrl-C to stop)"]);
      expect(lines).toContain("The app can see acme/secret now.");
      expect(github.looks()).toBe(4);
      expect(time.slept).toEqual([5_000, 5_000, 5_000]);
      expect(result.name).toBe("secret");
      expect(plane.registered).toHaveLength(1);
    });

    it("keeps waiting through a GitHub answer that fails, and prints the page instead of opening it with --no-browser", async () => {
      const github = growing(3, [2]);
      const lines: string[] = [];
      await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: (line) => lines.push(line), services: services(fakeControlPlane(), github.repositories),
        flags: { repository: "acme/secret", projectName: "secret", setupCommand: "", testCommand: "" }, repositoryAccess: { settingsUrl: SETTINGS, wait: clock() } });
      expect(lines[1]).toBe(`Add it to the app's installation on GitHub: ${SETTINGS}`);
      expect(lines).toContain("The app can see acme/secret now.");
    });

    it("gives up after ten minutes with the error and the page", async () => {
      const plane = fakeControlPlane();
      const time = clock();
      await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(plane, growing(Number.MAX_SAFE_INTEGER).repositories),
        flags: { repository: "acme/secret" }, repositoryAccess: { settingsUrl: SETTINGS, wait: time } }))
        .rejects.toThrow(`the GitHub App cannot see acme/secret after 10 minutes of waiting; it sees acme/payments-api, acme/docs. Add the repository to the app's installation at ${SETTINGS}, or choose one of those`);
      expect(time.slept).toHaveLength(120);
      expect(plane.registered).toEqual([]);
    });

    it("without a person to wait for (--json, no terminal), refuses at once with the page", async () => {
      const github = growing(0);
      await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(fakeControlPlane(), github.repositories),
        flags: { repository: "acme/missing" }, repositoryAccess: { settingsUrl: SETTINGS } }))
        .rejects.toThrow(`the GitHub App cannot see acme/missing; it sees acme/payments-api, acme/docs, acme/secret. Add the repository to the app's installation at ${SETTINGS}, or choose one of those`);
      expect(github.looks()).toBe(1);
      await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(fakeControlPlane(), fakeRepositories({})), flags: {}, repositoryAccess: { settingsUrl: SETTINGS } }))
        .rejects.toThrow(`the GitHub App sees no repositories; choose at least one in the app's installation settings at ${SETTINGS}, then run this again`);
    });
  });

  it("refuses a --project-name that is not a project name, before anything is registered or written", async () => {
    const plane = fakeControlPlane();
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(plane), flags: { repository: "acme/docs", projectName: "../escape", setupCommand: "", testCommand: "" } }))
      .rejects.toThrow('--project-name "../escape" is not valid; a project name is 1 to 63 lowercase letters, digits and hyphens, starting with a letter');
    expect(plane.registered).toEqual([]);
  });

  it("refuses when the app sees no repository, saying where to choose some", async () => {
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(fakeControlPlane(), fakeRepositories({})), flags: {} }))
      .rejects.toThrow("the GitHub App sees no repositories; choose at least one in the app's installation settings, then run this again");
  });

  it("#1649: registers on the person route with the person's own sign-in; the control plane sets the GitHub credential and the file keeps it", async () => {
    const plane = fakeControlPlane();
    const person = { controlPlaneUrl: CONTROL_PLANE, accessToken: "person-token" };
    const result = await addProject({ env: "staging", session: person, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: () => undefined, services: services(plane),
      flags: { repository: "acme/payments-api", projectName: "payments-api", setupCommand: "npm ci", testCommand: "npm test" } });
    const registration = plane.requests.find((request) => request.path === "/v1/dev/projects");
    expect(registration).toMatchObject({ method: "POST", token: "person-token", body: { definition: { name: "payments-api", repositories: [{ credentialRef: SERVER_GITHUB_CREDENTIAL_REF }] } } });
    expect((registration?.body as { definition: { e2e?: unknown }; setupApproval?: unknown }).definition.e2e).toBeUndefined();
    expect((registration?.body as { setupApproval?: unknown }).setupApproval).toBeUndefined();
    // Nothing on an install admin route: no credential list, no setup proposal or approval, no admin registration.
    expect(plane.requests.filter((request) => request.path.startsWith("/v1/admin/"))).toEqual([]);
    const file = YAML.parse(await readFile(result.file, "utf8")) as { repositories: Array<{ credentialRef: string }> };
    expect(file.repositories[0]?.credentialRef).toBe("github-agentx-sdlc");
  });

  it("registers no second revision when run again with the same answers, and asks GitHub and the control plane nothing (fix round 1)", async () => {
    const plane = fakeControlPlane();
    const flags = { repository: "acme/payments-api", projectName: "payments-api", setupCommand: "npm ci", testCommand: "npm test" };
    const first = await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: () => undefined, services: services(plane), flags });
    const requestsBefore = plane.requests.length;
    const repositories = repositoriesFake();
    let listed = 0;
    const counting = { ...repositories, list: async (token: string) => { listed += 1; return repositories.list(token); } };
    const lines: string[] = [];
    const again = await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: (line) => lines.push(line), services: services(plane, counting), flags });
    expect(again).toEqual(first);
    expect(plane.registered).toHaveLength(1);
    expect(plane.requests.length).toBe(requestsBefore);
    expect(listed).toBe(0);
    expect(repositories.reads).toEqual([]);
    expect(lines.join("\n")).toContain("Project payments-api is already registered (revision 1) with these settings; nothing to change.");
  });

  it("an interactive rerun names the same repository and project, and registers nothing", async () => {
    const plane = fakeControlPlane();
    await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter(["acme/payments-api", "", true]), write: () => undefined, services: services(plane), flags: {} });
    const again = await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter(["acme/payments-api", ""]), write: () => undefined, services: services(plane), flags: {} });
    expect(again.revision).toBe(1);
    expect(plane.registered).toHaveLength(1);
  });

  it("refuses when a file at the project's path is not an AgentX project file (fix round 1)", async () => {
    const plane = fakeControlPlane();
    await writeFile(join(configDir, "docs.yaml"), "just: some notes\n");
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(plane), flags: { repository: "acme/docs", projectName: "docs", setupCommand: "", testCommand: "" } }))
      .rejects.toThrow(`a file already exists at ${join(configDir, "docs.yaml")} that is not an AgentX project file; move it or choose another --project-name`);
    expect(plane.registered).toEqual([]);
  });

  it("with --yes, refuses to guess among several repositories, naming --repository and some of them (fix round 1)", async () => {
    const many = fakeRepositories(Object.fromEntries(["acme/a1", "acme/a2", "acme/a3", "acme/a4", "acme/a5", "acme/a6", "acme/a7"].map((name) => [name, { files: {} }])));
    const plane = fakeControlPlane();
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: unattendedPrompter(), write: () => undefined, services: services(plane, many), flags: {} }))
      .rejects.toThrow("the GitHub App sees 7 repositories (for example acme/a1, acme/a2, acme/a3, acme/a4, acme/a5, and 2 more); pass --repository <owner/name> to choose the first project's");
    expect(plane.registered).toEqual([]);
  });

  it("refuses to overwrite an existing project with different answers, saying how to change it", async () => {
    const plane = fakeControlPlane();
    await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter(["", true]), write: () => undefined, services: services(plane), flags: { repository: "acme/payments-api", setupCommand: "npm ci", testCommand: "npm test" } });
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([""]), write: () => undefined, services: services(plane), flags: { repository: "acme/payments-api", setupCommand: "npm install", testCommand: "npm test" } }))
      .rejects.toThrow(`project payments-api already exists (${join(configDir, "payments-api.yaml")}) with a different setup command; to change it, edit that file, raise its revision, and register it as its header says, or choose another --project-name`);
    expect(plane.registered).toHaveLength(1);
  });

  it("refuses a rerun that names a different repository for an existing project", async () => {
    const plane = fakeControlPlane();
    await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: () => undefined, services: services(plane), flags: { repository: "acme/payments-api", projectName: "payments-api", setupCommand: "", testCommand: "" } });
    await expect(addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([]), write: () => undefined, services: services(plane), flags: { repository: "acme/docs", projectName: "payments-api", setupCommand: "", testCommand: "" } }))
      .rejects.toThrow("project payments-api already exists");
    expect(plane.registered).toHaveLength(1);
  });

  /** #1649: a project whose browser and API test plan was approved: `project add` (revision 1), then `project setup-approve` (revision 2, with the policy and its decision). */
  async function approvedSetupProject(plane: ReturnType<typeof fakeControlPlane>) {
    const base = services(plane);
    await addProject({ env: "staging", session, githubToken: "ghs_x", prompter: scriptedPrompter([true]), write: () => undefined, services: base,
      flags: { repository: "acme/payments-api", projectName: "payments-api", setupCommand: "npm ci", testCommand: "npm test" } });
    const approved = await reapproveProjectSetup({ env: "staging", session, prompter: scriptedPrompter([true]), write: () => undefined, services: base, projectName: "payments-api" });
    expect(approved).toMatchObject({ revision: 2, decision: "approve" });
    const policy = (plane.registered.at(-1) as { definition: { e2e: E2EPolicy } }).definition.e2e;
    return { policy, file: approved.file };
  }

  it("carries the exact stored source decision through an unchanged E2E connector revision", async () => {
    const plane = fakeControlPlane();
    const { policy } = await approvedSetupProject(plane);
    const approvalRequest = plane.requests.find((request) => request.path === "/v1/admin/projects/setup-approvals")?.body as { projectName: string; proposalRef: string; proposalSha256: string; decision: "approve" };
    expect(approvalRequest).toMatchObject({ projectName: "payments-api", decision: "approve" });
    expect(typeof approvalRequest.proposalSha256).toBe("string");
    const originalDecision = { proposalRef: approvalRequest.proposalRef, proposalSha256: approvalRequest.proposalSha256, decision: approvalRequest.decision };
    const sidecar = JSON.parse(await readFile(join(configDir, "payments-api.yaml.setup-approval.json"), "utf8")) as Record<string, unknown>;
    expect(sidecar).toMatchObject({ schemaVersion: 1, env: "staging", controlPlaneUrl: CONTROL_PLANE, projectName: "payments-api", repositoryUrl: "https://github.com/acme/payments-api.git", setupApproval: originalDecision });
    const before = plane.requests.length;
    const result = await addConnectorRevision({
      env: "staging", session, projectName: "payments-api", services: { fetch: plane.fetch, configDir, stackOutputs: async () => FOUNDATION },
      write: () => undefined, rerun: "agentx --env staging connector add linear --project payments-api",
      connector: { name: "linear", type: "linear", credentialRef: "linear", scopes: [{ alias: "pay", teamId: "c408e946-78aa-4db8-923e-f78053dd954f" }], tools: [{ name: "list_issues", access: "read" }] },
    });
    expect(result).toEqual({ revision: 3 });
    const registration = plane.requests.slice(before).find((request) => request.path === "/v1/admin/projects")?.body as { setupApproval?: unknown; definition?: { e2e?: E2EPolicy } };
    expect(registration.setupApproval).toEqual(originalDecision);
    expect(registration.definition?.e2e).toEqual(policy);
    expect(plane.requests.slice(before).some((request) => request.path === "/v1/admin/projects/setup-approvals")).toBe(false);
    expect(plane.registered.at(-1)).toMatchObject({ definition: { revision: 3, e2e: policy } });
  });

  it("holds connector registration when the local decision no longer matches the E2E policy", async () => {
    const plane = fakeControlPlane();
    const { policy, file } = await approvedSetupProject(plane);
    const fileText = await readFile(file, "utf8");
    await writeFile(file, fileText.replace("policyRevision: 1", "policyRevision: 2"));
    const requestCount = plane.requests.length;
    await expect(addConnectorRevision({
      env: "staging", session, projectName: "payments-api", services: { fetch: plane.fetch, configDir, stackOutputs: async () => FOUNDATION },
      write: () => undefined, rerun: "agentx --env staging connector add linear --project payments-api",
      connector: { name: "linear", type: "linear", credentialRef: "linear", scopes: [{ alias: "pay", teamId: "c408e946-78aa-4db8-923e-f78053dd954f" }], tools: [{ name: "list_issues", access: "read" }] },
    })).rejects.toThrow("no longer matches its project, environment, control plane, repository, or E2E policy");
    expect(plane.requests).toHaveLength(requestCount);
    expect(plane.registered).toHaveLength(2);
    expect(policy.policyRevision).toBe(1);
  });

  it("preserves the broker refusal when an otherwise matching sidecar carries a foreign proposal reference", async () => {
    const plane = fakeControlPlane();
    await approvedSetupProject(plane);
    const sidecarPath = join(configDir, "payments-api.yaml.setup-approval.json");
    const sidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as { setupApproval: { proposalRef: string } };
    sidecar.setupApproval.proposalRef = `project-setup-proposals/foreign/${"f".repeat(64)}.json`;
    await writeFile(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);
    await expect(addConnectorRevision({
      env: "staging", session, projectName: "payments-api", services: { fetch: plane.fetch, configDir, stackOutputs: async () => FOUNDATION },
      write: () => undefined, rerun: "agentx --env staging connector add linear --project payments-api",
      connector: { name: "linear", type: "linear", credentialRef: "linear", scopes: [{ alias: "pay", teamId: "c408e946-78aa-4db8-923e-f78053dd954f" }], tools: [{ name: "list_issues", access: "read" }] },
    })).rejects.toThrow("project registration failed with HTTP 403");
    expect(plane.registered).toHaveLength(2);
    expect(plane.requests.at(-1)?.path).toBe("/v1/admin/projects");
  });

});

describe("the first-project init step", () => {
  let context: TestInitContext | undefined;
  afterEach(async () => { if (context !== undefined) await rm(context.home, { recursive: true, force: true }); });

  // Task 8: the step also binds the channel, from the recorded Slack facts and the stored bot token.
  const githubSecret = () => memoryInitSecrets({
    "agentx/staging/github-app": JSON.stringify({ appId: "42", slug: "agentx-acme", account: "acme", privateKey: TEST_PRIVATE_KEY }),
    "agentx/staging/slack": JSON.stringify({ botToken: "xoxb-fake-bot-token-value" }),
  });
  const SLACK = { appId: "A0APP00001", teamId: "T0123456789", botUserId: "U0BOT00001" };
  const slackChannels = () => fakeSlackChannels([{ id: "C0PAY00001", name: "payments", isPrivate: false, isMember: true }, { id: "C0DOCS0001", name: "docs", isPrivate: false, isMember: true }]);

  it("#1649: adds no project: it registers nothing and says how a company owner or admin adds one", async () => {
    const plane = fakeControlPlane();
    context = initContext({
      secrets: githubSecret(), prompter: scriptedPrompter([]),
      setup: setupServices({ fetch: plane.fetch, repositories: repositoriesFake(), configDir, stackOutputs: async () => FOUNDATION, slackChannels: slackChannels() }),
    });
    const progress = progressHandle({ ...progressHandle().value(), slack: SLACK });
    expect(await firstProjectStep().run(context, progress)).toEqual({ status: "done", note: NO_FIRST_PROJECT_NOTE });
    expect(progress.value().project).toBeUndefined();
    expect(plane.registered).toEqual([]);
    expect(plane.requests).toEqual([]);
  });

  it("a project an earlier run recorded still gets its channel", async () => {
    const plane = fakeControlPlane();
    context = initContext({
      secrets: githubSecret(), prompter: scriptedPrompter([]), flags: { channel: "docs" },
      setup: setupServices({ fetch: plane.fetch, repositories: repositoriesFake(), configDir, stackOutputs: async () => FOUNDATION, slackChannels: slackChannels() }),
    });
    (context.store as MemoryParameterStore).values.set("/agentx/staging/settings", JSON.stringify(STAGING_SETTINGS));
    const progress = progressHandle({ ...progressHandle().value(), slack: SLACK, project: { name: "docs", revision: 1 } });
    expect(await firstProjectStep().run(context, progress)).toEqual({ status: "done", note: "project docs in #docs" });
    expect(progress.value().project).toEqual({ name: "docs", revision: 1, channelId: "C0DOCS0001", channelName: "docs", teamId: "T0123456789" });
    expect(plane.registered).toEqual([]);
  });

});

describe("agentx project add on the command line", () => {
  function fakeSetupContext(plane = fakeControlPlane()): SetupCommandContext & { regions: Array<string | undefined> } {
    const regions: Array<string | undefined> = [];
    const run = (command: Command): Omit<SetupRun, "session"> => {
      regions.push(command.optsWithGlobals<{ region?: string }>().region);
      return {
        env: "staging", settings: STAGING_SETTINGS,
        secrets: memoryInitSecrets({ "agentx/staging/github-app": JSON.stringify({ appId: "42", slug: "agentx-acme", account: "acme", privateKey: TEST_PRIVATE_KEY }) }),
        services: setupServices({ fetch: plane.fetch, repositories: repositoriesFake(), configDir, stackOutputs: async () => FOUNDATION }),
        prompter: scriptedPrompter([true]), write: () => undefined,
        sleep: async () => undefined, now: () => Date.parse("2026-09-27T00:00:00.000Z"),
        print: () => undefined,
      };
    };
    return {
      regions,
      openAws: async (command) => run(command),
      open: async (command) => ({ ...run(command), session: { controlPlaneUrl: CONTROL_PLANE, accessToken: accessToken({ "cognito:groups": ["agentx-admin"] }) } }),
      // #1649: project add's own sign-in, the person's (`rovara login`), never the install admin's.
      openPerson: async (command) => ({ ...run(command), session: { controlPlaneUrl: CONTROL_PLANE, accessToken: "person-token" } }),
    };
  }

  it("#1645: with no person at a terminal, refuses a repository the app cannot see at once, naming the installation's page", async () => {
    const plane = fakeControlPlane();
    const stderr: string[] = [];
    const code = await executeCli(["project", "add", "--env", "staging", "--repository", "acme/secret", "--project-name", "secret"], { setup: fakeSetupContext(plane), stdout: { write: () => undefined }, stderr: { write: (text: string) => stderr.push(text) } });
    expect(code).not.toBe(0);
    expect(stderr.join("")).toContain("Add the repository to the app's installation at https://github.com/organizations/acme/settings/installations/777, or choose one of those");
    expect(plane.registered).toEqual([]);
  });

  it("project setup-approve proposes a registered project's setup again and registers the approved next revision (M1.4 Task 4.9)", async () => {
    const plane = fakeControlPlane();
    const setup = fakeSetupContext(plane);
    const io = { setup, stdout: { write: () => undefined }, stderr: { write: () => undefined } };
    expect(await executeCli(["project", "add", "--env", "staging", "--repository", "acme/payments-api", "--project-name", "payments-api"], io)).toBe(0);
    const stderr: string[] = [];
    const code = await executeCli(["project", "setup-approve", "--env", "staging", "--region", "us-east-1", "--project-name", "payments-api"], { ...io, stderr: { write: (text: string) => stderr.push(text) } });
    expect(stderr.join("")).toBe("");
    expect(code).toBe(0);
    expect(plane.registered).toHaveLength(2);
    expect((plane.registered[1] as { definition: { revision: number } }).definition.revision).toBe(2);
    // #1649: project add records no setup approval; setup-approve's is the only one.
    expect(plane.requests.filter((request) => request.path === "/v1/admin/projects/setup-approvals")).toHaveLength(1);
    expect(plane.requests.find((request) => request.path === "/v1/dev/projects")?.token).toBe("person-token");
  });
});

describe("the real setup command context", () => {
  const command = (region?: string) => ({ optsWithGlobals: () => ({ env: "staging", json: false, configDir, ...(region === undefined ? {} : { region }) }) }) as unknown as Command;
  const context = (store: MemoryParameterStore) => realSetupContext({
    parameterStore: () => store, fetch: fakeControlPlane().fetch, tokenStore: memoryTokenStore(), stdout: { write: () => undefined }, stderr: { write: () => undefined },
  });

  it("says where it looked when the environment has no settings, and what to do", async () => {
    await expect(context(new MemoryParameterStore()).openAws(command("eu-west-1"))).rejects.toThrow("environment staging has no settings in eu-west-1; pass --region, or run agentx env list");
  });

  it("with no terminal, never guesses between several choices, but takes the only one", async () => {
    const store = new MemoryParameterStore();
    store.values.set("/agentx/staging/settings", JSON.stringify(STAGING_SETTINGS));
    const run = await context(store).openAws(command("us-east-1"));
    expect(run.services.configDir).toBe(configDir);
    const choices = [{ value: "acme/a", label: "acme/a" }, { value: "acme/b", label: "acme/b" }];
    await expect(run.prompter.choose("Which repository is the first project's?", choices, { flag: "--repository", defaultValue: "acme/a" }))
      .rejects.toThrow("Which repository is the first project's? needs an answer; with no terminal, pass --repository");
    expect(await run.prompter.choose("Which?", choices.slice(0, 1), { flag: "--repository", defaultValue: "acme/a" })).toBe("acme/a");
  });
});
