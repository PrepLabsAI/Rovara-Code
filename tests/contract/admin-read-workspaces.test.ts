// Spec 025 A10: workspaces by project and status, with their owners, the limits and the counts.
// #1650: the install administrator's routes name no company, so they find no project by name (adminProjects is empty) and the list shows no workspace; the old thread
// workspace routes that made the workspaces these cases listed refuse now (tests/contract/slack-lazy-workspace.test.ts). #1662 removes the name-only admin routes.
import { describe, expect, it } from "vitest";
import { createAdminReadBroker } from "../support/admin-read-broker.js";

describe("GET /v1/admin/workspaces (FR-030, A10)", () => {
  it("lists no workspace for the install administrator, who names no company's project, and still answers the limits and counts", async () => {
    // The harness seeds project "payments" in its company's partition.
    const harness = await createAdminReadBroker();
    const answer = await harness.admin("GET", "/v1/admin/workspaces");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ workspaces: [], counts: { organization: 0 }, truncated: false });
    expect(answer.body.limits).toMatchObject({ perPerson: expect.any(Number) as number, perOrganization: expect.any(Number) as number });
    expect((await harness.admin("GET", "/v1/admin/workspaces?status=ASLEEP")).body.error).toMatchObject({ code: "CONFIG_INVALID" });
  });
});
