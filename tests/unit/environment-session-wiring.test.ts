// SESSION-2: the image a Continue compares with. On a hosted install the broker names it from the worker image SETTING (the value every worker machine is launched with), not from its own environment, which has no
// worker variable: with no way to name it, a Continue keeps nothing (fail closed).
import { describe, expect, it } from "vitest";
import { workerImageSource, workerSettingsPrefixOf } from "../../packages/broker/src/aws/environment-session-wiring.js";

const IMAGE = `registry.test/worker@sha256:${"4".repeat(64)}`;
const settings = (values: Record<string, string>) => async (names: readonly string[]) => new Map(names.flatMap((name) => (name in values ? [[name, values[name]!] as const] : [])));

describe("the image workers run on now", () => {
  it("is the worker image setting of a deployed install, which is defined where the broker names its settings prefix", async () => {
    const image = workerImageSource({ env: { AGENTX_E2E_AGENT_SETTINGS_PREFIX: "/agentx/beta/" }, read: settings({ "/agentx/beta/worker-image": IMAGE }) });
    expect(await image()).toBe(IMAGE);
  });

  it("is not the broker's own sandbox variable on a deployed install (the broker has none): a setting that cannot be read is unknown", async () => {
    const env = { AGENTX_E2E_AGENT_SETTINGS_PREFIX: "/agentx/beta/", AGENTX_SANDBOX_IMAGE: "something-else" };
    expect(await workerImageSource({ env, read: settings({}) })()).toBeUndefined();
    expect(await workerImageSource({ env, read: async () => { throw new Error("denied"); } })()).toBeUndefined();
  });

  it("is unknown on an install that names no prefix and no image, and the laptop's own image when it names one", async () => {
    expect(await workerImageSource({ env: {} })()).toBeUndefined();
    expect(await workerImageSource({ env: { AGENTX_SANDBOX_IMAGE: IMAGE } })()).toBe(IMAGE);
  });

  it("reads the setting once a minute, and follows a release after that", async () => {
    let reads = 0;
    let value = IMAGE;
    let now = 0;
    const image = workerImageSource({ env: { AGENTX_E2E_AGENT_SETTINGS_PREFIX: "/p/" }, read: async () => { reads += 1; return new Map([["/p/worker-image", value]]); }, now: () => now });
    await image(); await image();
    expect(reads).toBe(1);
    value = `registry.test/worker@sha256:${"5".repeat(64)}`;
    now = 61_000;
    expect(await image()).toBe(value);
    expect(reads).toBe(2);
  });
});

// SAVE (LEGACY-PREFIX): the legacy install (production) names no settings prefix, but its worker settings live under `/agentx/production/` and its broker already holds the read: without this a Continue kept
// nothing there (fail closed) and the saved image never knew its base.
describe("the legacy install's worker settings", () => {
  const legacy = { AGENTX_ENV: "production", AGENTX_INSTALL_LAYOUT: "legacy" };
  it("derives /agentx/production/ for the legacy layout, and reads the worker image from it", async () => {
    expect(workerSettingsPrefixOf(legacy)).toBe("/agentx/production/");
    expect(await workerImageSource({ env: legacy, read: settings({ "/agentx/production/worker-image": IMAGE }) })()).toBe(IMAGE);
  });
  it("a named install's own prefix wins, and an install that is neither legacy nor named has none", async () => {
    expect(workerSettingsPrefixOf({ ...legacy, AGENTX_E2E_AGENT_SETTINGS_PREFIX: "/agentx/beta/" })).toBe("/agentx/beta/");
    expect(workerSettingsPrefixOf({ AGENTX_ENV: "production" })).toBeUndefined();
    expect(workerSettingsPrefixOf({ AGENTX_ENV: "beta", AGENTX_INSTALL_LAYOUT: "legacy" })).toBeUndefined();
    expect(workerSettingsPrefixOf({})).toBeUndefined();
  });
  it("a legacy broker that cannot read the setting names no image (fail closed), never the broker's own variable", async () => {
    expect(await workerImageSource({ env: { ...legacy, AGENTX_SANDBOX_IMAGE: "x" }, read: settings({}) })()).toBeUndefined();
  });
});
