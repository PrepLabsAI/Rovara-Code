// Spec 025 A2, A3: GET /v1/admin/projects, the install-admin list of projects found by name alone. #1650: every project belongs to a company and lives in its
// partition, so this name-only list finds none (a company's projects are listed on its own routes); #1662 removes it.
import { describe, expect, it } from "vitest";
import { createAdminReadBroker } from "../support/admin-read-broker.js";

describe("GET /v1/admin/projects (FR-038, FR-030)", () => {

  it("lists no project, not even a company's own one, and never scans", async () => {
    // The harness seeds the company's project payments (seedCompanyProject).
    const { db, admin } = await createAdminReadBroker();
    expect(db.find((row) => row.entityType === "PROJECT_CATALOG")).not.toEqual([]);
    const answer = await admin("GET", "/v1/admin/projects");
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.projects).toEqual([]);
    expect(db.commandNames()).not.toContain("ScanCommand");
  });

});
