// COLD-START (owner pick 9): the scheduled ping loads the broker and answers without handing the event to the broker; a real request is untouched. The key the rule sends is the key the handlers read.
import { describe, expect, it, vi } from "vitest";
import { WARMED_UP, WARM_UP_KEY, isWarmUpEvent } from "../../packages/broker/src/aws/warm-up.js";
import { createBrokerLambdaHandler } from "../../packages/broker/src/aws/broker-handler.js";
import { WARM_UP_EVENT } from "../../infra/lib/warm-up.js";

describe("the ping", () => {
  it("is the event the schedule sends, and nothing an API Gateway event can be", () => {
    expect(WARM_UP_EVENT).toEqual({ [WARM_UP_KEY]: true });
    expect(isWarmUpEvent(WARM_UP_EVENT)).toBe(true);
    for (const other of [undefined, null, "rovaraWarmUp", {}, { rovaraWarmUp: "true" }, { rovaraWarmUp: false }, { version: "2.0", routeKey: "ANY /v1/dev/{proxy+}", rawPath: "/v1/dev/x" }, { body: { rovaraWarmUp: true } }]) expect(isWarmUpEvent(other)).toBe(false);
  });
});

describe("the broker's entry", () => {
  const environment = {};
  const read = async () => ({ type: "String", value: "" });
  it("loads the broker for a ping and does not give it the event", async () => {
    const brokerHandler = vi.fn(async () => "served");
    const loadBroker = vi.fn(async () => ({ handler: brokerHandler }));
    const handler = createBrokerLambdaHandler({ environment, readParameter: read, loadBroker });
    expect(await handler(WARM_UP_EVENT, {})).toEqual(WARMED_UP);
    expect(loadBroker).toHaveBeenCalledTimes(1);
    expect(brokerHandler).not.toHaveBeenCalled();
    // The container is loaded now: a real request is served by the same broker, loaded once.
    expect(await handler({ rawPath: "/v1/dev/x" }, {})).toBe("served");
    expect(loadBroker).toHaveBeenCalledTimes(1);
    expect(brokerHandler).toHaveBeenCalledTimes(1);
  });
  it("still refuses a ping while the broker cannot load (the ping reports the failure rather than hiding it)", async () => {
    const handler = createBrokerLambdaHandler({ environment, readParameter: read, loadBroker: async () => { throw new Error("broker failed to load"); } });
    await expect(handler(WARM_UP_EVENT, {})).rejects.toThrow("broker failed to load");
  });
});
