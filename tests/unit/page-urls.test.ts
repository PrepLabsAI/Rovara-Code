// The addresses the notifier and the notices link to: a task's session page and a project's page, on the web app's own https origin only.
import { describe, expect, it } from "vitest";
import { projectPageUrl, sessionPageUrl } from "../../packages/broker/src/core/decisions/open-path.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/index.js";

describe("the addresses", () => {
  it("a session's page and a project's page are on the web app's own https origin, and nothing else is accepted", () => {
    const session = taskSessionId("8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6");
    expect(sessionPageUrl("https://app.example", session)).toBe(`https://app.example/app/sessions/${session}`);
    expect(sessionPageUrl("https://app.example/some/path?x=1", session)).toBeUndefined();
    expect(sessionPageUrl("http://app.example", session)).toBeUndefined();
    expect(projectPageUrl("https://app.example", "payments")).toBe("https://app.example/app/projects/payments");
    expect(projectPageUrl("https://app.example/x", "pay.ments-1")).toBe("https://app.example/app/projects/pay.ments-1");
    for (const bad of ["../x", "a b", "a/b", "", "-x", "x".repeat(101), "a?b=c"]) expect(projectPageUrl("https://app.example", bad)).toBeUndefined();
    expect(projectPageUrl("http://app.example", "payments")).toBeUndefined();
    expect(projectPageUrl(undefined, "payments")).toBeUndefined();
    expect(projectPageUrl("https://app.example", undefined)).toBeUndefined();
  });
});
