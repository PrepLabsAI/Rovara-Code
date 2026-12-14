// RR1214: a task started from Slack said "Asked by Rovara member": the Slack path names its caller with a placeholder. The core's principal gets the person's own name where it can be read.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAT_CALLER_PLACEHOLDER_NAME, deployedCallerFromMembership } from "../../packages/broker/src/aws/core-engine-root.js";

const membershipOf = async () => ({ companyId: "org_corehost00000000000a" as never, role: "member" as never });
const chatCaller = (name: string) => ({ developerId: "person-1", sessionId: "s", name });

describe("the principal a chat-started caller becomes", () => {
  it("is named by the person's own stored name instead of the placeholder", async () => {
    const asked: string[] = [];
    const caller = deployedCallerFromMembership(membershipOf, async (id) => { asked.push(id); return "Priya Shah"; });
    expect((await caller(chatCaller(CHAT_CALLER_PLACEHOLDER_NAME)))?.principal.displayName).toBe("Priya Shah");
    expect((await caller(chatCaller("  ")))?.principal.displayName).toBe("Priya Shah");
    expect(asked).toEqual(["person-1", "person-1"]);
  });

  it("keeps a name the caller already carries (the web's) without reading anything", async () => {
    const caller = deployedCallerFromMembership(membershipOf, async () => { throw new Error("must not be read"); });
    expect((await caller(chatCaller("Sam Lee")))?.principal.displayName).toBe("Sam Lee");
  });

  it("keeps the placeholder when no name is stored or the read fails, and never fails the call", async () => {
    expect((await deployedCallerFromMembership(membershipOf, async () => undefined)(chatCaller(CHAT_CALLER_PLACEHOLDER_NAME)))?.principal.displayName).toBe(CHAT_CALLER_PLACEHOLDER_NAME);
    expect((await deployedCallerFromMembership(membershipOf, async () => { throw new Error("table down"); })(chatCaller(CHAT_CALLER_PLACEHOLDER_NAME)))?.principal.displayName).toBe(CHAT_CALLER_PLACEHOLDER_NAME);
    expect((await deployedCallerFromMembership(membershipOf)(chatCaller(CHAT_CALLER_PLACEHOLDER_NAME)))?.principal.displayName).toBe(CHAT_CALLER_PLACEHOLDER_NAME);
  });
});

// Review: the helper alone is not the fix; the hosted root must hand it the sign-in table's name reader at every place it builds a principal (the task route and the owner's standing), or Slack tasks still say "Rovara member".
describe("the hosted root's caller mapping", () => {
  it("is built with the person's name reader everywhere it is built", () => {
    const source = readFileSync(new URL("../../packages/broker/src/aws/core-engine-root.ts", import.meta.url), "utf8");
    const built = [...source.matchAll(/deployedCallerFromMembership\(([^)]*)\)/gu)].map((match) => match[1]!.trim()).filter((args) => !args.includes(":"));
    expect(built.length).toBeGreaterThanOrEqual(2);
    for (const args of built) expect(args).toBe("membershipOf, displayNameOf");
  });
});
