// SESSION-2: the image a Continue compares with. On a hosted install the broker names it from the worker image SETTING (the value every worker machine is launched with), not from its own environment, which has no
// worker variable: with no way to name it, a Continue keeps nothing (fail closed).
import { describe, expect, it } from "vitest";
import { workerImageSource } from "../../packages/broker/src/aws/environment-session-wiring.js";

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
