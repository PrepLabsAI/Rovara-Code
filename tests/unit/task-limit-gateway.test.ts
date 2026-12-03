import { expect, it } from "vitest";
import { caps, scope, setup, call, mint } from "./model-gateway-fixture.js";

// The running gateway applies the limit the task's token carries (pricing review PR 12): the task row is held to the lower of the company's per-task cap and the token's own limit.
it("a token whose limit is already held is refused on the task row, and the same call without the limit goes through", async () => {
  // The company's per-task cap is huge; only the token's own limit (250) can refuse. 200 is already held on the task row.
  const limited = setup();
  await limited.meter.reserve({ scope, caps: { ...caps, task: 250 }, estimateMicros: 200 });
  const refused = await call(limited.deps, undefined, mint({ tlim: 250 }));
  expect(refused.status).toBe(429);
  expect(refused.text()).toContain("budget_held");
  const open = setup();
  await open.meter.reserve({ scope, caps: { ...caps, task: 250 }, estimateMicros: 200 });
  expect((await call(open.deps)).status).toBe(200);
  const wide = setup();
  expect((await call(wide.deps, undefined, mint({ tlim: 250_000_000_000 }))).status).toBe(200);
});
