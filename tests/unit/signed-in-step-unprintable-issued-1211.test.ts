// R2 of the signed-in runner's review (12-11): a value the sign-in issued that the step cannot print (over 8192 characters, a name over 256) used to be dropped silently, so it was never registered with the worker and the
// role still read as signed in (a way past `issued_not_registered`). Now the step says the sign-in failed, and still prints the values it can, so they are registered.
import { describe, expect, it, vi } from "vitest";

const issued = vi.hoisted(() => ({ values: [] as Array<{ kind: "storage"; name: string; value: string }> }));
vi.mock("../../packages/verifier/src/executor/signed-in-chromium.js", () => ({
  createChromiumSignedInDriver: () => ({
    signIn: async () => ({ status: "ok", session: {}, issued: issued.values }),
    evaluate: async () => "pass",
    closeSession: async () => undefined,
    blockedBrowserRequests: () => 0,
  }),
}));

import { parseSignedInStepOutput, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";

const recipe = { schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: "e2e-accounts-file", sessionPath: "a", form: { path: "/login", email: "#email", password: "#password", submit: "#submit" }, roles: [{ profileId: "admin", roleRef: "admin" }], network: "internal", egress: "none" } as never;
const assertions = [{ id: "a1", route: "/x", kind: "visible", by: { text: "Hi" } }, { id: "a2", route: "/x", kind: "hidden", by: { text: "No" } }] as never;
const run = async () => {
  const lines = await runSignedInStep({ schemaVersion: "signed-in-step/v1", side: "candidate", port: 3000, readyPath: "/", path: "a", recipe, roleProfileId: "admin", assertions, runMs: 5000 } as never,
    { account: { email: "a@b.c", password: "p".repeat(20) } }, { browser: {} as never, waitReady: async () => "ready" });
  return parseSignedInStepOutput(Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join("")), ["a1", "a2"]);
};

describe("an issued value the step cannot print is a sign-in that failed", () => {
  it("a value over the line limit never reads as 'ok' with the value missing, and no verdict is printed", async () => {
    issued.values = [{ kind: "storage", name: "auth", value: "T".repeat(9000) }];
    const out = await run();
    expect(out?.signIn).toBe("failed");
    expect(out?.verdicts.size).toBe(0);
  });

  it("a name over the limit is the same", async () => {
    issued.values = [{ kind: "storage", name: "n".repeat(300), value: "v".repeat(20) }];
    expect((await run())?.signIn).toBe("failed");
  });

  it("the values that can be printed still are (so they are registered), beside the failed sign-in", async () => {
    issued.values = [{ kind: "storage", name: "fine", value: "v".repeat(20) }, { kind: "storage", name: "auth", value: "T".repeat(9000) }];
    const out = await run();
    expect(out?.signIn).toBe("failed");
    expect(out?.issued).toEqual([{ kind: "storage", name: "fine", value: "v".repeat(20) }]);
  });

  it("with every value printable the sign-in stays 'ok' and the verdicts are read", async () => {
    issued.values = [{ kind: "storage", name: "fine", value: "v".repeat(20) }];
    const out = await run();
    expect(out?.signIn).toBe("ok");
    expect(out?.issued).toHaveLength(1);
    expect([...out!.verdicts.keys()]).toEqual(["a1", "a2"]);
  });
});
