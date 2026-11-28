import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { createDeveloperTaskBroker } from "../support/developer-task-broker.js";
import { call, issuer } from "../support/slack-broker.js";

// Task AUTH2 made workspace preparation create a project membership only when absent and never write over a change it did not see. #1650: the admin prepareWorkspace
// route names its project by name alone, which no company holds, so it refuses before reading or writing any membership; #1662 deletes the route. The Slack thread
// workspace routes refuse the same way (tests/contract/slack-lazy-workspace.test.ts).

const ADMIN = { subject: "admin-subject", admin: true };
const OTHER_SUBJECT = "cognito-subject-of-a-new-developer";
const ownerKeyOf = (subject: string) => createHash("sha256").update(issuer).update("\0").update(subject).digest("hex");

describe("admin prepareWorkspace (#1650)", () => {
  it.each([ADMIN.subject, OTHER_SUBJECT])("refuses with no company and leaves every membership and workspace as it was (owner %s)", async (ownerSubject) => {
    const { db, handler } = await createDeveloperTaskBroker();
    const before = structuredClone(db.find((row) => row.entityType === "MEMBERSHIP"));
    const prepared = await call(handler, { method: "POST", path: "/v1/admin/workspaces/prepare", user: ADMIN,
      body: { requestId: randomUUID(), projectName: "payments", projectRevision: 1, ownerSubject } });
    expect(prepared.status).toBe(403);
    expect(prepared.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    expect(db.find((row) => row.entityType === "MEMBERSHIP")).toEqual(before);
    expect(db.find((row) => row.entityType === "MEMBERSHIP" && row.ownerKey === ownerKeyOf(OTHER_SUBJECT))).toEqual([]);
    expect(db.find((row) => row.entityType === "WORKSPACE")).toEqual([]);
  });
});
