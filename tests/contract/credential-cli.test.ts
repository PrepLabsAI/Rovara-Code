import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectDefinition } from "@agentx/contracts";
import { describe, expect, it, vi } from "vitest";
import { registerCredential } from "../../packages/cli/src/admin/credential.js";
import { tokenStoreKey } from "../../packages/cli/src/auth.js";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";
import { LoopStore } from "../../packages/cli/src/loop/state.js";

describe("credential administration client", () => {

  it("refuses a bad secret name locally without calling the control plane", async () => {
    const fetchImplementation = vi.fn<typeof fetch>();
    await expect(registerCredential({ controlPlaneUrl: "https://agentx.example.test", accessToken: "t", ref: "linear", type: "static-secret", secretName: "prod/db" }, fetchImplementation)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it("surfaces a clean HTTP status when the control plane returns a non-JSON error body", async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () =>
      new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } }));
    await expect(registerCredential({ controlPlaneUrl: "https://agentx.example.test", accessToken: "t", ref: "linear", type: "static-secret", secretName: "agentx/connectors/linear" }, fetchImplementation))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: "RUNTIME_UNAVAILABLE: HTTP 502" });
  });

  it("classifies an unlabeled 4xx error as CONFIG_INVALID instead of always RUNTIME_UNAVAILABLE", async () => {
    // An HTTP API gateway's own default error shape: no { error: { code, message } } envelope.
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json({ message: "Bad Request" }, { status: 400 }));
    await expect(registerCredential({ controlPlaneUrl: "https://agentx.example.test", accessToken: "t", ref: "linear", type: "static-secret", secretName: "agentx/connectors/linear" }, fetchImplementation))
      .rejects.toMatchObject({ code: "CONFIG_INVALID", message: "CONFIG_INVALID: HTTP 400" });
  });

});

describe("project registration from the command line", () => {
  it("asks for preflight and writes each warning to stderr", async () => {
    const context = await administratorContext("agentx-cli-register-preflight-");
    const answer = { project: { definition: { name: "payments" } }, duplicate: false, warnings: ["w1"], preflight: { connectors: [] } };
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json(answer, { status: 201 }));
    const { exitCode, stdout, stderr, enrollments } = await runRegister(context, fetchImplementation);
    expect(exitCode).toBe(0);
    const [url, init] = fetchImplementation.mock.calls[0]!;
    // #1673: as the person signed in with `rovara login`, in their company; never the install admin's sign-in or route.
    expect(new URL(url as string).pathname).toBe("/v1/dev/projects");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer person-token");
    expect(JSON.parse(String(init?.body as string))).toMatchObject({ preflight: true });
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: answer });
    expect(stderr).toBe("Warning: native project registration succeeded, but local Rovara enrollment is on hold (registration_response_unproven); register it from its source checkout or reconnect there before publication.\nWarning: w1\n");
    expect(enrollments.some((entry) => entry.kind === "registered")).toBe(false);
  });

  it("says so when the control plane did not run preflight", async () => {
    const context = await administratorContext("agentx-cli-register-legacy-");
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json({ project: { definition: { name: "payments" } }, duplicate: false }, { status: 201 }));
    const { exitCode, stderr, enrollments } = await runRegister(context, fetchImplementation);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("Warning: this control plane did not check connectors at registration; deploy the latest AgentX release to get the preflight report.\n");
    expect(enrollments.some((entry) => entry.kind === "registered")).toBe(false);
  });
});

describe("the flags project files name (#1673)", () => {
  const registered = { project: { definition: { name: "payments" } }, duplicate: false, preflight: { connectors: [] } };

  it("accepts the worker binding flags a project file's header names, and sends no binding: the install's own workers run the project", async () => {
    const context = await administratorContext("agentx-cli-register-binding-");
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json(registered, { status: 200 }));
    const { exitCode } = await runRegister(context, fetchImplementation, ["--volume-size-gib", "40", "--volume-type", "gp3"]);
    expect(exitCode).toBe(0);
    const body = JSON.parse(String(fetchImplementation.mock.calls[0]![1]?.body as string)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["definition", "preflight"]);
  });

  it("has no --take-ownership: the company registration takes no takeover", async () => {
    const context = await administratorContext("agentx-cli-register-takeover-");
    const fetchImplementation = vi.fn<typeof fetch>();
    const { exitCode } = await runRegister(context, fetchImplementation, ["--take-ownership", "--ownership-reason", "the owner left"]);
    expect(exitCode).not.toBe(0);
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it("without a rovara login sign-in, says to sign in and sends nothing, even with an admin sign-in", async () => {
    const context = await administratorContext("agentx-cli-register-no-person-", { person: false });
    const fetchImplementation = vi.fn<typeof fetch>();
    const { exitCode, stderr } = await runRegister(context, fetchImplementation);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("login");
    expect(fetchImplementation).not.toHaveBeenCalled();
  });
});

describe("project registration errors", () => {

  it("classifies an unlabeled server error by its HTTP status instead of always CONFIG_INVALID", async () => {
    const { exitCodeForError } = await import("../../packages/cli/src/output.js");
    const context = await administratorContext("agentx-cli-register-unlabeled-");
    // An HTTP API gateway's own default error shape: no { error: { code, message } } envelope.
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json({ message: "Service Unavailable" }, { status: 503 }));
    const { exitCode, stderr } = await runRegister(context, fetchImplementation);
    const parsed = JSON.parse(stderr) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.error.code).toBe("RUNTIME_UNAVAILABLE");
    expect(parsed.error.message).toContain("project registration failed with HTTP 503");
    expect(exitCode).toBe(exitCodeForError("RUNTIME_UNAVAILABLE"));
    expect(exitCode).not.toBe(exitCodeForError("CONFIG_INVALID"));
  });
});

describe("project registration file name", () => {
  it("refuses a file name that cannot supply a valid project name, instead of a raw zod dump", async () => {
    // issue #101: connectors-check.rev3.yaml derives "connectors-check.rev3" as the project name,
    // which fails AgentXNameSchema's pattern (it contains dots).
    const context = await administratorContext("agentx-cli-register-badname-");
    const misnamed = join(dirname(context.projectFile), "connectors-check.rev3.yaml");
    await writeFile(misnamed, JSON.stringify({ ...projectDefinition(), name: "connectors-check" }), "utf8");
    const fetchImplementation = vi.fn<typeof fetch>();
    const { exitCode, stderr } = await runRegister({ ...context, projectFile: misnamed }, fetchImplementation);
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(exitCode).not.toBe(0);
    const parsed = JSON.parse(stderr) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.error.code).toBe("CONFIG_INVALID");
    expect(parsed.error.message).toContain("connectors-check.rev3.yaml");
    expect(parsed.error.message).toContain("connectors-check.yaml");
  });

  it("refuses a well-formed file name that disagrees with the YAML's own name, naming both", async () => {
    const context = await administratorContext("agentx-cli-register-mismatch-");
    const misnamed = join(dirname(context.projectFile), "storefront.yaml");
    await writeFile(misnamed, JSON.stringify({ ...projectDefinition(), name: "payments" }), "utf8");
    const fetchImplementation = vi.fn<typeof fetch>();
    const { exitCode, stderr } = await runRegister({ ...context, projectFile: misnamed }, fetchImplementation);
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(exitCode).not.toBe(0);
    const parsed = JSON.parse(stderr) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.error.code).toBe("CONFIG_INVALID");
    expect(parsed.error.message).toContain("storefront.yaml");
    expect(parsed.error.message).toContain("payments.yaml");
  });
});

const deployment = {
  controlPlaneUrl: "http://127.0.0.1:8787",
  auth: { issuer: "https://identity.example.test", clientId: "agentx-client", audience: "agentx-api" },
};

/**
 * The deployment-file and token-store setup of cli-execution.test.ts, with a project file that approves a connector tool, and (#1673) the person's own `rovara login`
 * sign-in for the default environment, which registers the project.
 */
async function administratorContext(prefix: string, options: { person?: boolean } = {}): Promise<{ globals: string[]; home: string; projectFile: string; tokens: InMemoryTokenStore }> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const deploymentFile = join(directory, "deployment.yaml");
  await writeFile(deploymentFile, JSON.stringify(deployment), "utf8");
  const projectFile = join(directory, "payments.yaml");
  await writeFile(projectFile, JSON.stringify(projectDefinition()), "utf8");
  const tokens = new InMemoryTokenStore();
  await tokens.set(tokenStoreKey(deployment.auth), { accessToken: "access-secret", expiresAt: Date.now() + 60_000 });
  if (options.person !== false) {
    const issuer = `${deployment.controlPlaneUrl}/v1/auth`;
    await saveDeveloperEnvironment(directory, "production", { url: deployment.controlPlaneUrl, issuer, tokenEndpoint: `${issuer}/token`, revocationEndpoint: `${issuer}/revoke` });
    await tokens.set(developerTokenKey(issuer), { accessToken: "person-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  }
  return { tokens, home: directory, projectFile, globals: ["--config-dir", directory, "--deployment-file", deploymentFile, "--allow-loopback"] };
}

async function runRegister(context: Awaited<ReturnType<typeof administratorContext>>, fetchImplementation: typeof fetch, extraArguments: string[] = []) {
  let stdout = "";
  let stderr = "";
  const exitCode = await executeCli([
    ...context.globals,
    "--json",
    "admin", "project", "register",
    "--file", context.projectFile,
    "--deployment-mode", "ec2-ebs",
    "--launch-template-id", "lt-0123456789abcdef0",
    "--subnets", "us-east-1a=subnet-0123456789abcdef0",
    ...extraArguments,
  ], {
    fetchImplementation,
    tokenStore: context.tokens,
    environments: { home: context.home },
    stdout: { write(text: string) { stdout += text; } },
    stderr: { write(text: string) { stderr += text; } },
  });
  return { exitCode, stdout, stderr, enrollments: await new LoopStore(join(context.home, ".rovara", "loop")).enrollments() };
}

function projectDefinition(): ProjectDefinition {
  return {
    name: "payments",
    revision: 1,
    repositories: [{
      name: "payments",
      url: "https://git.example.test/payments.git",
      path: "repo/payments",
      defaultBranch: "main",
      credentialRef: "payments-readwrite",
    }],
    setup: [],
    readiness: [],
    orchestratorInstructions: "Delegate coding to the remote worker.",
    integrations: { connectors: [{ name: "github", type: "github", scopes: "all-repositories", tools: [{ name: "list_issues", access: "read" }] }] },
  };
}
