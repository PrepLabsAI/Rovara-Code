import { describe, expect, it, vi } from "vitest";
import { bindCompanyChannel } from "../../packages/cli/src/admin/slack.js";

function fakeFetch(status: number, body: unknown) {
  return vi.fn<typeof fetch>(async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

const input = {
  controlPlaneUrl: "https://agentx.example.test/",
  accessToken: "token",
  teamId: "T0BSHLLUGBD",
  channelId: "C0123456789",
  projectName: "payments",
};

// #1673: `rovara channel add` and init's first-project step bind through the company route as the signed-in person; the CLI has no admin bind or unbind.
describe("the company Slack channel binding client", () => {
  it("binds a channel through the company route and surfaces the control plane's error message", async () => {
    const bound = fakeFetch(200, { status: "linked" });
    await bindCompanyChannel(input, bound);
    expect(bound.mock.calls[0]?.[0]).toBe("https://agentx.example.test/v1/dev/company/slack/projects/payments/bindings/T0BSHLLUGBD/C0123456789");
    expect(bound.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", headers: { authorization: "Bearer token" } });

    const denied = fakeFetch(403, { error: { code: "FORBIDDEN", message: "only an owner or admin of your company can bind a channel" } });
    await expect(bindCompanyChannel(input, denied)).rejects.toThrow(/binding failed: only an owner or admin of your company can bind a channel/);
  });

  it("surfaces a clean HTTP status when the control plane returns a non-JSON error body", async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () =>
      new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } }));
    await expect(bindCompanyChannel(input, fetchImplementation)).rejects.toThrow(/binding failed: HTTP 502/);
  });

  it("refuses a project name that is not one before sending anything", async () => {
    const fetchImplementation = fakeFetch(200, {});
    await expect(bindCompanyChannel({ ...input, projectName: "../admin" }, fetchImplementation)).rejects.toThrow();
    expect(fetchImplementation).not.toHaveBeenCalled();
  });
});
