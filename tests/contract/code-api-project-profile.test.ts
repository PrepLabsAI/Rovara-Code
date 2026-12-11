// ONE-PLAN 1210 (Code API 1.45): `GET /v1/dev/projects/{project}/profile` is the core host's alone. Through the real developer router a signed-in person's read is forwarded to the core and its answer is returned as it is; with no core
// wired, or a core that has no answer, the person is told "not checked yet" (a 404 the setup page reads as exactly that, never a 500). Only a GET is the core's.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProjectProfileSchema } from "@agentx/contracts";
import { PROJECT_PROFILE_EXAMPLE, ProjectProfileReadSchema } from "@preplabsai/rovara-code-api";
import type { CoreTaskEntry } from "../../packages/broker/src/aws/engine-boundary.js";
import { MAYA, bearerFor, createDeveloperTaskBroker, grantProject } from "../support/developer-task-broker.js";
import { FAKE_COMPANY } from "../support/core-host-fakes.js";
import { seedCompanyProject } from "../support/slack-broker.js";

const PATH = "/v1/dev/projects/payments/profile";
async function broker(coreTasks?: CoreTaskEntry) {
  const harness = await createDeveloperTaskBroker(coreTasks === undefined ? {} : { developerExtra: { coreTasks } });
  seedCompanyProject(harness.db, { companyId: FAKE_COMPANY, bind: false });
  grantProject(harness.db, MAYA, "payments", FAKE_COMPANY);
  const dev = async (method: string, path: string) => {
    const response = await harness.handler({ version: "2.0", rawPath: path, rawQueryString: "", headers: { authorization: await bearerFor(MAYA) }, requestContext: { requestId: randomUUID(), http: { method } } });
    return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
  };
  return { dev };
}
const served = (seen: string[]): CoreTaskEntry => ({
  route: async (request) => {
    seen.push(`${request.method} ${request.path}`);
    return request.path === PATH ? { statusCode: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "payments", version: 2, updatedAt: "2026-12-10T12:00:00.000Z", units: PROJECT_PROFILE_EXAMPLE.units }) } : undefined;
  },
});

describe("GET /v1/dev/projects/{project}/profile through the developer router", () => {
  it("forwards the read to the core and returns its answer, which reads with Code's reader and the package's", async () => {
    const seen: string[] = [];
    const answer = await (await broker(served(seen))).dev("GET", PATH);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(ProjectProfileSchema.safeParse(answer.body).success).toBe(true);
    expect(ProjectProfileReadSchema.safeParse(answer.body).success).toBe(true);
    expect(seen).toEqual([`GET ${PATH}`]);
  });

  it("is 'not checked yet' (404, not a 500) when no core is wired, and when the core has no answer", async () => {
    for (const world of [await broker(), await broker({ route: async () => undefined })]) {
      const answer = await world.dev("GET", PATH);
      expect(answer.status).toBe(404);
      expect(JSON.stringify(answer.body)).toContain("Rovara has not checked this project yet.");
    }
  });

  it("is a read only: a write to the path never reaches the core", async () => {
    const seen: string[] = [];
    const answer = await (await broker(served(seen))).dev("PUT", PATH);
    expect(answer.status).not.toBe(200);
    expect(seen.filter((line) => line.includes("/profile"))).toEqual([]);
  });
});
