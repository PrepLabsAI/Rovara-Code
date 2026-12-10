// M5a: the install default model is the model register's. A default the register refuses (unqualified, held, unchecked prices) is replaced by the register's default; a model the register does not name is
// left alone; nothing set stays nothing.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CORE_AGENT_MODEL_VARIABLE, RELEASE_ENVIRONMENT_VARIABLE, RELEASE_MODEL_REGISTER, hostedReleaseEnvironment, installDefaultReplacement, type ReleaseModelRegister } from "@agentx/contracts";
import { INSTALL_DEFAULT_KEPT, INSTALL_DEFAULT_REPLACED, applyRegisterInstallDefault } from "../../packages/broker/src/aws/install-default-model.js";

const VAR = CORE_AGENT_MODEL_VARIABLE;
const HOSTED = { [RELEASE_ENVIRONMENT_VARIABLE]: "production" };
const apply = (value: string | undefined, extra: Record<string, string> = HOSTED, register?: ReleaseModelRegister): { env: Record<string, string | undefined>; result: ReturnType<typeof applyRegisterInstallDefault>; logs: string[] } => {
  const env: Record<string, string | undefined> = value === undefined ? { ...extra } : { ...extra, [VAR]: value };
  const logs: string[] = [];
  return { env, result: applyRegisterInstallDefault(env, (line) => logs.push(line), register), logs };
};

describe("the install default against the register", () => {
  it.each(["claude-sonnet-5-5", "claude-haiku-5-5", "us.anthropic.claude-sonnet-5-5"])("keeps %s: provisional with complete or flat prices", (model) => {
    const { env, result, logs } = apply(model);
    expect(result).toBeUndefined();
    expect(env[VAR]).toBe(model);
    expect(logs).toEqual([]);
  });

  it.each([
    ["claude-opus-5-5", /unqualified/u],
    ["zai.glm-5", /unqualified/u],
    ["claude-fable-5-2", /held/u],
    ["us.openai.gpt-6.1-terra", /held/u],
    ["claude-haiku-4-5", /unqualified/u],
  ])("replaces %s with the register's default and says why", (model, why) => {
    const { env, result, logs } = apply(model);
    expect(result).toEqual({ replaced: model, by: "claude-sonnet-5-5" });
    expect(env[VAR]).toBe("claude-sonnet-5-5");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(INSTALL_DEFAULT_REPLACED);
    expect(logs[0]).toMatch(why);
  });

  it("leaves a model the register does not name alone (an install with its own gateway and models)", () => {
    for (const model of ["claude-sonnet-4-6", "my-company-model-1", "gemini-2.5-flash"]) {
      const { env, result } = apply(model);
      expect(result).toBeUndefined();
      expect(env[VAR]).toBe(model);
    }
  });

  it("does nothing when no default is set", () => {
    for (const value of [undefined, "", "  "]) expect(apply(value).result).toBeUndefined();
    expect(apply(undefined).env).toEqual(HOSTED);
  });

  it("a qualified model with a real run may be the default; a provisional one with unchecked prices may not", () => {
    const edited = structuredClone(RELEASE_MODEL_REGISTER) as unknown as { models: Array<{ id: string; price: { status: string }; qualification: { status: string; runId?: string } }> };
    const opus = edited.models.find((m) => m.id === "claude-opus-5-5")!;
    Object.assign(opus.qualification, { status: "qualified", runId: "run-1" });
    expect(installDefaultReplacement("claude-opus-5-5", edited as unknown as ReleaseModelRegister)).toBeUndefined();
    opus.price.status = "unchecked";
    expect(installDefaultReplacement("claude-opus-5-5", edited as unknown as ReleaseModelRegister)?.why).toMatch(/unchecked prices/u);
  });

  it("refuses to guess when the register's environments name different defaults", () => {
    const edited = structuredClone(RELEASE_MODEL_REGISTER) as unknown as { defaults: Record<string, Record<string, string>> };
    edited.defaults.beta!.build = "claude-haiku-5-5";
    expect(() => installDefaultReplacement("claude-opus-5-5", edited as unknown as ReleaseModelRegister)).toThrow(/different defaults/u);
  });
});

describe("only Rovara's own hosted environments", () => {
  it.each([["beta"], ["production"]])("runs on %s", (environment) => {
    const { env, result } = apply("claude-opus-5-5", { [RELEASE_ENVIRONMENT_VARIABLE]: environment });
    expect(result).toEqual({ replaced: "claude-opus-5-5", by: "claude-sonnet-5-5" });
    expect(env[VAR]).toBe("claude-sonnet-5-5");
  });
  it.each([["no release environment", {}], ["an unknown one", { [RELEASE_ENVIRONMENT_VARIABLE]: "staging" }], ["an empty one", { [RELEASE_ENVIRONMENT_VARIABLE]: "" }]])("leaves a self-hosted operator's model untouched: %s", (_label, extra) => {
    for (const model of ["claude-opus-5-5", "claude-fable-5-2", "zai.glm-5"]) {
      const { env, result, logs } = apply(model, extra);
      expect(result).toBeUndefined();
      expect(env[VAR]).toBe(model);
      expect(logs).toEqual([]);
    }
  });
  it("reads the release environment from the variable the release sets", () => {
    expect(hostedReleaseEnvironment({ [RELEASE_ENVIRONMENT_VARIABLE]: "beta" })).toBe("beta");
    expect(hostedReleaseEnvironment({})).toBeUndefined();
    expect(hostedReleaseEnvironment({ [RELEASE_ENVIRONMENT_VARIABLE]: "prod" })).toBeUndefined();
  });
});

describe("start-up never fails", () => {
  it("keeps the current value and logs when the register's environments name different defaults", () => {
    const edited = structuredClone(RELEASE_MODEL_REGISTER) as unknown as { defaults: Record<string, Record<string, string>> };
    edited.defaults.beta!.build = "claude-haiku-5-5";
    const { env, result, logs } = apply("claude-opus-5-5", HOSTED, edited as unknown as ReleaseModelRegister);
    expect(result).toBeUndefined();
    expect(env[VAR]).toBe("claude-opus-5-5");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(INSTALL_DEFAULT_KEPT);
    expect(logs[0]).toMatch(/different defaults/u);
  });
});

describe("where it runs", () => {
  it("both hosted functions get it through the broker's environment init, after the packed settings are put back", () => {
    const init = readFileSync("packages/broker/src/aws/broker-environment-init.ts", "utf8");
    expect(init.indexOf("applyRegisterInstallDefault(hostedEnvironment);")).toBeGreaterThan(init.indexOf("hydrateBrokerEnvironment(hostedEnvironment);"));
    expect(init).toContain("const hostedEnvironment = process.env;");
    for (const entry of ["broker.ts", "dispatcher.ts"]) expect(readFileSync(`packages/broker/src/aws/${entry}`, "utf8")).toContain('import "./broker-environment-init.js";');
  });
});
