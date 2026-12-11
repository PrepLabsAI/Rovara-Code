// The parity check (plan 12, M5a): beta's and production's release data are equal except for the short written allow-list, and the check really fails when they are not.
import { describe, expect, it } from "vitest";
import { CONTROL_PLANE_RELEASE_PARAMETERS } from "../../scripts/release-data/control-plane.js";
import { checkParity, diffReleaseData, loadAllowList, parityOk, releaseDataFor, renderParity, runParity, type AllowRow } from "../../scripts/release-data/parity.js";

const beta = releaseDataFor("beta");
const production = releaseDataFor("production");
const allow = loadAllowList();

describe("today's release data", () => {
  it("passes: every difference is on the allow-list, and every allow-list row is a real difference", () => {
    const result = checkParity(beta, production, allow);
    expect(result.failures).toEqual([]);
    expect(result.staleAllowRows).toEqual([]);
    expect(result.badAllowRows).toEqual([]);
    expect(parityOk(result)).toBe(true);
  });

  it("the allow-list is short and every row says why, who decided and until when", () => {
    expect(allow.length).toBeLessThanOrEqual(5);
    for (const row of allow) expect(Object.values(row).every((v) => typeof v === "string" && v.trim() !== "")).toBe(true);
    expect(allow.map((r) => r.key)).toEqual([
      "gateway.context.rovaraAiSourceKinds",
      "controlPlane.context.agentxVerificationResults",
      "controlPlane.context.agentxSigninEnvLabel",
      "slack.app.slashCommands",
      "slackOrchestrator.parameter.GateClassifierModelId",
    ]);
  });

  it("TestServiceImages is mirrored on both and is not a difference (the first item of the check)", () => {
    expect(beta["controlPlane.parameter.TestServiceImages"]).toBe("mirrored");
    expect(production["controlPlane.parameter.TestServiceImages"]).toBe("mirrored");
    expect(diffReleaseData(beta, production).map((d) => d.key)).not.toContain("controlPlane.parameter.TestServiceImages");
  });

  it("the install default model is the same on both and is not a difference", () => {
    expect(beta["controlPlane.parameter.CoreAgentModel"]).toBe("claude-sonnet-5-5");
    expect(production["controlPlane.parameter.CoreAgentModel"]).toBe("claude-sonnet-5-5");
  });

  it("covers the model lists, switches and parameters it claims to", () => {
    const keys = Object.keys(beta);
    for (const prefix of ["controlPlane.parameter.", "controlPlane.context.", "gateway.context.", "models.offered", "models.held", "models.default.", "models.registerVersion", "slackOrchestrator.parameter.", "signIn.", "slack.", "linear."]) expect(keys.some((k) => k.startsWith(prefix))).toBe(true);
    expect(Object.keys(production).sort()).toEqual(keys.filter((k) => k !== "controlPlane.context.agentxVerificationResults").sort());
  });

  it("says nothing about the commit or the environment's own name", () => {
    expect(Object.keys(beta).filter((k) => /CodeSha|rovaraModelGateway$/u.test(k))).toEqual([]);
  });
});

describe("the check fails when it should", () => {
  it("a production value drifting back to none fails and names the key (the D16 drift)", () => {
    const drifted = { ...production, "controlPlane.parameter.TestServiceImages": "none" };
    const result = checkParity(beta, drifted, allow);
    expect(parityOk(result)).toBe(false);
    expect(result.failures).toEqual([{ key: "controlPlane.parameter.TestServiceImages", beta: "mirrored", production: "none" }]);
    expect(renderParity(result)).toContain("DIFFERENCES NOT ON THE ALLOW-LIST, OR WITH VALUES THE ROW DOES NOT ALLOW (1)");
  });

  it("a model held on one environment only fails", () => {
    const result = checkParity(beta, { ...production, "gateway.context.rovaraModelGatewayRovaraAiDisabled": "claude-fable-5-2", "models.held": "claude-fable-5-2" }, allow);
    expect(result.failures.map((d) => d.key)).toEqual(["gateway.context.rovaraModelGatewayRovaraAiDisabled", "models.held"]);
  });

  it("a key only one side has is a difference", () => {
    const without = Object.fromEntries(Object.entries(production).filter(([key]) => key !== "models.held"));
    expect(diffReleaseData(beta, without)).toContainEqual({ key: "models.held", beta: beta["models.held"], production: "(not set)" });
  });

  it("an allow-list row whose difference is gone is stale and fails", () => {
    const caughtUp = { ...production, "gateway.context.rovaraAiSourceKinds": beta["gateway.context.rovaraAiSourceKinds"]! };
    const result = checkParity(beta, caughtUp, allow);
    expect(result.staleAllowRows).toEqual(["gateway.context.rovaraAiSourceKinds"]);
    expect(parityOk(result)).toBe(false);
  });

  it("each row pins the beta and production values it allows, and today's are those", () => {
    const pins = Object.fromEntries(allow.map((r) => [r.key, [r.beta, r.production]]));
    expect(pins).toEqual({
      "gateway.context.rovaraAiSourceKinds": ["openai,bedrock,openrouter", "openai,openrouter"],
      "controlPlane.context.agentxVerificationResults": ["1", "(not set)"],
      "controlPlane.context.agentxSigninEnvLabel": ["beta", "(not set)"],
      "slack.app.slashCommands": ["(not set)", "/rovara"],
      "slackOrchestrator.parameter.GateClassifierModelId": ["us.anthropic.claude-haiku-4-5-20251001-v1:0", "amazon.nova-lite-v1:0"],
    });
  });

  it("an allowed key with any other value fails: production ahead of beta, or a beta value nobody approved", () => {
    const ahead = checkParity(beta, { ...production, "controlPlane.context.agentxVerificationResults": "1", "gateway.context.rovaraAiSourceKinds": "openai,openrouter,live" }, allow);
    expect(parityOk(ahead)).toBe(false);
    expect(ahead.failures).toContainEqual({ key: "gateway.context.rovaraAiSourceKinds", beta: "openai,bedrock,openrouter", production: "openai,openrouter,live" });
    // The verification-results row is now a real match no more: both sides say 1, so the row is stale.
    expect(ahead.staleAllowRows).toEqual(["controlPlane.context.agentxVerificationResults"]);
    const otherBeta = checkParity({ ...beta, "gateway.context.rovaraAiSourceKinds": "openai,bedrock,openrouter,extra" }, production, allow);
    expect(otherBeta.failures).toEqual([{ key: "gateway.context.rovaraAiSourceKinds", beta: "openai,bedrock,openrouter,extra", production: "openai,openrouter" }]);
    expect(otherBeta.allowed.map((d) => d.key)).not.toContain("gateway.context.rovaraAiSourceKinds");
  });

  it("a row without a pinned value fails as a bad row", () => {
    const rows = allow.map((r) => (r.key === "gateway.context.rovaraAiSourceKinds" ? { ...r, production: "" } : r));
    expect(checkParity(beta, production, rows).badAllowRows).toEqual(["gateway.context.rovaraAiSourceKinds"]);
  });

  it("a row without a reason, owner or until fails", () => {
    const rows: AllowRow[] = allow.map((r) => (r.key === "controlPlane.context.agentxSigninEnvLabel" ? { ...r, reason: " " } : r));
    expect(checkParity(beta, production, rows).badAllowRows).toEqual(["controlPlane.context.agentxSigninEnvLabel"]);
  });

  it("no model setting differs between beta and production: the catalog, the held list, the offered list and the defaults are the same (owner pick 4)", () => {
    const keys = diffReleaseData(beta, production).map((d) => d.key);
    for (const key of keys) expect(key, key).not.toMatch(/^models\.|rovaraModelGatewayRovaraAi|rovaraModelGatewayOfferedPrices/u);
    expect(beta["gateway.context.rovaraModelGatewayRovaraAi"]).toBe("catalog");
    expect(production["gateway.context.rovaraModelGatewayRovaraAi"]).toBe("catalog");
  });

  it("an empty allow-list fails today, naming the five known differences", () => {
    expect(checkParity(beta, production, []).failures.map((d) => d.key)).toEqual([
      "controlPlane.context.agentxSigninEnvLabel",
      "controlPlane.context.agentxVerificationResults",
      "gateway.context.rovaraAiSourceKinds",
      "slack.app.slashCommands",
      "slackOrchestrator.parameter.GateClassifierModelId",
    ]);
  });
});

describe("the command", () => {
  it("exits 0 with parity: OK, and 2 on an unknown flag", () => {
    const out: string[] = [];
    expect(runParity([], (t) => out.push(t))).toBe(0);
    expect(out.join("\n")).toContain("parity: OK");
    expect(runParity(["--nope"], () => undefined)).toBe(2);
  });

  it("prints json with --json", () => {
    const out: string[] = [];
    expect(runParity(["--json"], (t) => out.push(t))).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: true, failures: [] });
  });

  it("the release tables it reads are the ones the release uses", () => {
    expect(Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS.beta).sort()).toEqual(Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS.production).sort());
    for (const name of ["CoreAgentModel", "TestServiceImages", "WorkflowDependenciesEnabled", "BrokerSdkTracing", "CoreModelGatewayHost"]) expect(Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS.beta)).toContain(name);
  });
});
