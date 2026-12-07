// Dispatch backoff: a machine that became ready is found within DISPATCH_RETRY_DELAY_CAP_SECONDS, and the longer cap does not shorten how long a never-ready machine is waited for.
import { describe, expect, it } from "vitest";
import { CORE_DISPATCH_ATTEMPTS_MAX, CORE_DISPATCH_MAX_RECEIVES } from "@agentx/contracts";
import { DISPATCH_ATTEMPTS_MAX, DISPATCH_RETRY_DELAY_CAP_SECONDS, retryDelay } from "../../packages/broker/src/core/task-flow/dispatch.js";

/** The wait after receive 1, 2, ... `attempts`; the message that is received after the last of them ends the run. */
const totalWait = (attempts: number, delay: (receiveCount: number) => number): number => {
  let seconds = 0;
  for (let receive = 1; receive <= attempts; receive += 1) seconds += delay(receive);
  return seconds;
};
/** How the wait was computed before this change: a 60 s cap and 20 attempts. */
const delayBefore = (receiveCount: number): number => Math.min(60, 2 ** Math.min(receiveCount, 6));

describe("dispatch retry delay", () => {
  it("doubles from 2 s and never waits longer than 15 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20, 67].map(retryDelay)).toEqual([2, 4, 8, 15, 15, 15, 15, 15, 15]);
    expect(DISPATCH_RETRY_DELAY_CAP_SECONDS).toBe(15);
    for (let receive = 1; receive <= 200; receive += 1) expect(retryDelay(receive)).toBeLessThanOrEqual(15);
  });

  it("keeps the total wait before giving up at least what 20 tries with a 60 s cap gave (962 s)", () => {
    expect(totalWait(20, delayBefore)).toBe(962); // 2+4+8+16+32 + 15*60
    expect(totalWait(DISPATCH_ATTEMPTS_MAX, retryDelay)).toBe(974); // 2+4+8 + 64*15
    expect(totalWait(DISPATCH_ATTEMPTS_MAX, retryDelay)).toBeGreaterThanOrEqual(totalWait(20, delayBefore));
    // One try fewer would have fallen short: the count is the smallest that keeps the budget.
    expect(totalWait(DISPATCH_ATTEMPTS_MAX - 1, retryDelay)).toBeLessThan(totalWait(20, delayBefore));
  });

  it("keeps the queue's redrive limit one above the attempts, in the contracts and in the broker", () => {
    expect(CORE_DISPATCH_ATTEMPTS_MAX).toBe(DISPATCH_ATTEMPTS_MAX);
    expect(CORE_DISPATCH_MAX_RECEIVES).toBe(DISPATCH_ATTEMPTS_MAX + 1);
  });
});
