// CONNECTORS F1: the pipeline (`core/sources/ingress.ts`) against a fake source, through the connector contract suite (design tests 1 to 9). A deliberately broken connector must FAIL the check that guards what it breaks,
// so the suite is shown able to fail at all.
import { describe, expect, it } from "vitest";
import { inboundChecks } from "@agentx/testing/sources/inbound-contract";
import { runContract } from "../support/ports/plugin-contract-kit.js";
import { simWorld } from "../support/sim-source.js";

runContract("source ingress: the fake source passes the inbound contract", inboundChecks, () => simWorld());

describe("a broken connector fails the check that guards its behaviour", () => {
  const check = (prefix: string) => inboundChecks.find((entry) => entry.name.startsWith(prefix))!;
  it("one that does not check the signature fails test 2", async () => {
    await expect(check("2 ").run(simWorld({ breakVerify: true }))).rejects.toThrow();
  });
  it("a store that never gives a claim back fails test 4", async () => {
    await expect(check("4 ").run(simWorld({ breakRelease: true }))).rejects.toThrow();
  });
  it("a delivery for a connector the pipeline does not hold is refused and reads nothing", async () => {
    const world = simWorld();
    expect((await world.run({ rawBody: "{}", headers: {} })).status).toBe(401);
  });
});
