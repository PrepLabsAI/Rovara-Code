// DEC 254zzz80 (R2-F1): one place picks a project-revision or project-grant key: the named company's own partition. #1650: the built-in company, no company and a
// malformed id are refused (NOT_IN_A_COMPANY_MESSAGE), never given the old unscoped keys.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, NOT_IN_A_COMPANY_MESSAGE, PROJECT_REVISION_UNREADABLE, type OrgId, projectMetaKey } from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import {
  grantKeyFor, grantsPkFor, latestRevisionRowFor, namedCompany, namedCompanyLatestRevisionRow, projectMemberRowKeyFor, projectMembersPkFor, revisionKeyFor, revisionPkFor,
} from "../../packages/broker/src/aws/company-layout.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const A = COMPANY_A.orgId, B = COMPANY_B.orgId, P = "f".repeat(64);
const definition = (name: string, revision: number) => ({
  name, revision, orchestratorInstructions: "x",
  setup: [{ executable: "npm", args: ["ci"], cwd: "repo/r", timeoutSeconds: 900 }], readiness: [{ executable: "npm", args: ["test"], cwd: "repo/r", timeoutSeconds: 900 }],
  repositories: [{ name: "r", url: "https://github.com/acme/r", defaultBranch: `b${revision}`, path: "repo/r", credentialRef: "github-agentx-sdlc" }],
});

describe("company-layout keys", () => {
  it("a named company uses its own partition; the built-in company, no company and a malformed id are refused", () => {
    expect(namedCompany(A)).toBe(A);
    for (const unnamed of [undefined, IMPLICIT_COMPANY_ID, "not-an-org", `${A}#x`]) {
      const company = unnamed as OrgId;
      expect(namedCompany(unnamed)).toBeUndefined();
      expect(() => revisionPkFor(company, "p")).toThrow(NOT_IN_A_COMPANY_MESSAGE);
      expect(() => revisionKeyFor(company, "p", 4)).toThrow(NOT_IN_A_COMPANY_MESSAGE);
      expect(() => grantsPkFor(company, P)).toThrow(NOT_IN_A_COMPANY_MESSAGE);
      expect(() => grantKeyFor(company, P, "p")).toThrow(NOT_IN_A_COMPANY_MESSAGE);
      expect(() => projectMembersPkFor(company, "p")).toThrow(NOT_IN_A_COMPANY_MESSAGE);
      expect(() => projectMemberRowKeyFor(company, "p", P)).toThrow(NOT_IN_A_COMPANY_MESSAGE);
    }
    expect(revisionKeyFor(A, "p", 4)).toEqual({ pk: `ORG#${A}#PROJECT#p`, sk: "REV#000000000004" });
    expect(grantKeyFor(A, P, "p")).toEqual({ pk: `ORG#${A}#MEMBER#${P}`, sk: "PROJECT#p" });
    expect(projectMemberRowKeyFor(A, "p", P)).toEqual({ pk: `ORG#${A}#PROJECT_MEMBERS#p`, sk: `DEVELOPER#${P}` });
    expect(grantsPkFor(B, P)).not.toBe(grantsPkFor(A, P));
  });

  it("the latest revision in the core's order: catalog pointer, else newest non-candidate; drift is absent and an unparsable current row is refused", async () => {
    const db = new FakeDynamoDb({ seed: 3 });
    const rev = (n: number, extra: Record<string, unknown> = {}) => db.set({ pk: `ORG#${A}#PROJECT#p`, sk: `REV#${String(n).padStart(12, "0")}`, entityType: "PROJECT", definition: definition("p", n), ...extra });
    rev(1); rev(2); rev(3, { candidate: true });
    expect(((await namedCompanyLatestRevisionRow(db, "S", A, "p"))?.definition as { revision: number }).revision).toBe(2);
    db.set({ pk: `ORG#${A}#PROJECT_CATALOG`, sk: "PROJECT#p", latestRevision: 1 });
    expect(((await namedCompanyLatestRevisionRow(db, "S", A, "p"))?.definition as { revision: number }).revision).toBe(1);
    // An approved setup moves the catalog onto its candidate revision, which keeps `candidate: true` (core/setup-agent/apply.ts): the pointer wins, as in the core.
    db.set({ pk: `ORG#${A}#PROJECT_CATALOG`, sk: "PROJECT#p", latestRevision: 3 });
    expect(((await namedCompanyLatestRevisionRow(db, "S", A, "p"))?.definition as { revision: number }).revision).toBe(3);
    // Another company's partition is never read; a row naming another company is not this one's.
    expect(await namedCompanyLatestRevisionRow(db, "S", B, "p")).toBeUndefined();
    db.delete(`ORG#${A}#PROJECT_CATALOG`, "PROJECT#p");
    rev(2, { companyId: B });
    expect(await namedCompanyLatestRevisionRow(db, "S", A, "p")).toBeUndefined();
    // The CURRENT revision (the newest non-candidate, with no pointer) that does not parse is refused with the stable sentence, never reported absent and never swapped for an older one (arch rule 9).
    rev(2, { definition: { name: "p", revision: 2 } });
    await expect(namedCompanyLatestRevisionRow(db, "S", A, "p")).rejects.toThrow(PROJECT_REVISION_UNREADABLE);
    // #1650: an old unscoped row is never read; the built-in company and no company are refused.
    db.set({ pk: "PROJECT#p", sk: "REV#0001", definition: { revision: 9 } });
    await expect(latestRevisionRowFor(db, "S", IMPLICIT_COMPANY_ID, "p")).rejects.toThrow(NOT_IN_A_COMPANY_MESSAGE);
    await expect(latestRevisionRowFor(db, "S", undefined as unknown as OrgId, "p")).rejects.toThrow(NOT_IN_A_COMPANY_MESSAGE);
  });
});

it("lifecycle revision readers still hide a named company's retired project", async () => {
  const db = new FakeDynamoDb();
  db.set({ pk: `ORG#${A}#PROJECT#p`, sk: "REV#000000000001", entityType: "PROJECT", definition: definition("p", 1) });
  db.set({ pk: `ORG#${A}#PROJECT_CATALOG`, sk: "PROJECT#p", latestRevision: 1 });
  db.set({ ...projectMetaKey(A, "p"), entityType: "PROJECT_META", companyId: A, project: "p", incarnationRevision: 2, status: "deleted" });
  expect(await namedCompanyLatestRevisionRow(db, "S", A, "p")).toBeUndefined();
  expect(await latestRevisionRowFor(db, "S", A, "p")).toBeUndefined();
});
