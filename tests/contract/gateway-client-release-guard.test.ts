// The release guard's judgement (packages/gateway-client/src/release-guard.ts): a settings-service release must not reach an environment whose gateway runs an older
// gateway-client than the release was built with. The stack output name is written in two places (the gateway stack's stamp in infra, and this module); a test holds them equal.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEPLOYED_CODE_SHA_OUTPUT, GATEWAY_CLIENT_VERSION_OUTPUT as STAMPED_OUTPUT } from "../../infra/lib/model-gateway-deployed-sha.js";
import { GATEWAY_CLIENT_VERSION_OUTPUT, compareGatewayClientVersions, judgeLiveGatewayClient } from "../../packages/gateway-client/src/release-guard.js";

describe("the output the gateway stack carries", () => {
  it("has one name, written out here as well because Cloud's pipeline reads that exact string", () => {
    expect(GATEWAY_CLIENT_VERSION_OUTPUT).toBe("GatewayClientVersion");
    expect(STAMPED_OUTPUT).toBe(GATEWAY_CLIENT_VERSION_OUTPUT);
    expect(DEPLOYED_CODE_SHA_OUTPUT).toBe("DeployedCodeSha");
  });
  it("is a leaf module: no import, no I/O (the settings service runs it from the tarball)", () => {
    const source = readFileSync("packages/gateway-client/src/release-guard.ts", "utf8");
    expect(source).not.toMatch(/^\s*import\s/mu);
    expect(source).not.toMatch(/\b(process|fetch|require)\b/u);
  });
});

describe("comparing versions", () => {
  it.each([["0.2.0", "0.1.0", 1], ["0.1.0", "0.1.0", 0], ["0.1.9", "0.2.0", -1], ["1.0.0", "0.99.99", 1], ["0.10.0", "0.9.0", 1], ["0.0.10", "0.0.9", 1]] as const)("%s against %s", (a, b, sign) => {
    expect(Math.sign(compareGatewayClientVersions(a, b)!)).toBe(sign);
  });
  it.each(["", "1", "1.2", "1.2.3.4", "01.2.3", "1.2.x", "v1.2.3", "1.2.3-rc.1", " 1.2.3", "1.2.3\n"])("does not compare %j", (bad) => {
    expect(compareGatewayClientVersions(bad, "1.0.0")).toBeUndefined();
    expect(compareGatewayClientVersions("1.0.0", bad)).toBeUndefined();
  });
});

describe("the judgement", () => {
  const judge = (built: string, live: string | undefined, env = "production") => judgeLiveGatewayClient({ env, built, live });

  it("lets the release go when the live gateway runs the same version or a later one", () => {
    expect(judge("0.2.0", "0.2.0")).toBeNull();
    expect(judge("0.2.0", "0.3.0")).toBeNull();
    expect(judge("0.2.0", "1.0.0", "beta")).toBeNull();
  });

  it("stops it, with the instruction first, when the live gateway runs an older version", () => {
    expect(judge("0.2.0", "0.1.0")).toBe("ship the Code release first: the production gateway runs gateway-client 0.1.0, and this build holds 0.2.0");
    expect(judge("0.2.0", "0.1.9", "beta")).toBe("ship the Code release first: the beta gateway runs gateway-client 0.1.9, and this build holds 0.2.0");
  });

  it("stops it when the gateway says nothing (deployed before the version was recorded)", () => {
    expect(judge("0.2.0", undefined)).toMatch(/^ship the Code release first: the production gateway does not say which gateway-client it runs/u);
  });

  it("stops it, without claiming the Code release is the fix, when either side is not an x.y.z version", () => {
    for (const result of [judge("latest", "0.2.0"), judge("0.2.0", "latest"), judge("0.2.0", ""), judge("", "0.2.0")]) {
      expect(result).not.toBeNull();
      expect(result).not.toMatch(/^ship the Code release first/u);
    }
  });
});
