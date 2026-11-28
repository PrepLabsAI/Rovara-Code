import { describe, expect, it, vi } from "vitest";
import { createTaskAuthorityAdmission } from "../../packages/broker/src/aws/task-authority-admission.js";
import { evaluateProjectAuthority, readProjectAuthority, type ProjectAuthorityReader } from "../../packages/broker/src/developer/task-project-access.js";
import { DEFAULT_DEVELOPER_TASK_POLICY, IMPLICIT_COMPANY_ID, developerTaskPolicy, type SlackChannelBinding } from "@agentx/contracts";

// #1650: every project, grant and binding is a company's, read from its own partition.
const COMPANY = "org_testaaaaaaaaaaaaaaaa";

const binding = (channelId: string, projectName = "payments-api"): SlackChannelBinding & { pk: string; sk: string } => ({
  pk: `ORG#${COMPANY}#SLACK_BINDING#T0BSHLLUGBD`, sk: `CHANNEL#${channelId}`,
  teamId: "T0BSHLLUGBD", channelId, projectName, updatedAt: "2026-01-01T00:00:00.000Z",
});
const revision = (definition: { developerTasks?: unknown }) => ({
  pk: `ORG#${COMPANY}#PROJECT#payments-api`, sk: "REV#000000000007", revision: 7, definition,
});
const developerGrant = { pk: `ORG#${COMPANY}#MEMBER#${"a".repeat(64)}`, sk: "PROJECT#payments-api", projectName: "payments-api", role: "developer" };

describe("task project authority core", () => {
  it("counts developer and administrator memberships as project grants, and witnesses the role it saw (#630)", () => {
    const result = evaluateProjectAuthority({
      project: "payments-api", companyId: COMPANY,
      developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      revision: revision({ developerTasks: { enabled: true, channelMembersMayUse: false } }),
      memberships: [{ ...developerGrant, role: "administrator" }],
      bindings: [],
      freshMemberOf: [],
      slackUserId: "U0123456789",
    });

    expect(result).toMatchObject({ kind: "allowed", access: "granted", witness: { membership: { ...developerGrant, role: "administrator" } } });
  });

  const roleless = { pk: developerGrant.pk, sk: developerGrant.sk, projectName: developerGrant.projectName };
  it.each([["viewer", { ...developerGrant, role: "viewer" }], ["none", roleless]])("does not count a membership with role %s as a grant", (_name, membership) => {
    const result = evaluateProjectAuthority({
      project: "payments-api", companyId: COMPANY,
      developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      revision: revision({ developerTasks: { enabled: true, channelMembersMayUse: false } }),
      memberships: [membership],
      bindings: [],
      freshMemberOf: [],
      slackUserId: "U0123456789",
    });

    expect(result).toEqual({ kind: "denied", reason: "project-access", visibleChannelIds: [] });
  });

  it("allows a developer grant even without a Slack identity", () => {
    const result = evaluateProjectAuthority({
      project: "payments-api", companyId: COMPANY,
      developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      revision: revision({}),
      memberships: [developerGrant],
      bindings: [binding("C0123456789")],
    });

    expect(result).toMatchObject({ kind: "allowed", revision: 7, access: "granted", channelIds: ["C0123456789"] });
  });

  it("keeps task-policy denial after access has been established", () => {
    const result = evaluateProjectAuthority({
      project: "payments-api", companyId: COMPANY,
      revision: revision({ developerTasks: { enabled: false } }),
      developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      memberships: [developerGrant],
      bindings: [],
    });

    expect(result).toEqual({ kind: "denied", reason: "tasks-disabled", visibleChannelIds: [] });
  });

  it("returns unavailable when any bounded read is incomplete", async () => {
    const admission = createTaskAuthorityAdmission({ now: () => 1_000, lambdaRemainingMs: 20_000 });
    const reader: ProjectAuthorityReader = {
      latestRevision: vi.fn().mockResolvedValue({ revision: revision({}), complete: true }),
      memberships: vi.fn().mockResolvedValue({ items: [], complete: false }),
      bindings: vi.fn().mockResolvedValue({ items: [], complete: true }),
    };

    await expect(readProjectAuthority(reader, {
      project: "payments-api", developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      admission, companyId: COMPANY,
    })).resolves.toEqual({ kind: "unavailable" });
    expect(admission.remainingStateReads()).toBe(126);
  });

  it("uses fresh membership and leaves channel-name decoration outside the evaluator", () => {
    const result = evaluateProjectAuthority({
      project: "payments-api", companyId: COMPANY,
      developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
      revision: revision({ developerTasks: { enabled: true, channelMembersMayUse: true } }),
      memberships: [],
      bindings: [binding("C0123456789")],
      freshMemberOf: ["C0123456789"],
      slackUserId: "U0123456789",
    });

    expect(result).toMatchObject({ kind: "allowed", access: "channel", channelIds: ["C0123456789"] });
    expect(result).not.toHaveProperty("name");
    expect(DEFAULT_DEVELOPER_TASK_POLICY.enabled).toBe(true);
    expect(developerTaskPolicy({ developerTasks: {} }).enabled).toBe(true);
  });

  it("finds nothing for no company or the built-in one, and reads nothing (#1650)", async () => {
    for (const companyId of [undefined, IMPLICIT_COMPANY_ID]) {
      expect(evaluateProjectAuthority({
        project: "payments-api", ...(companyId === undefined ? {} : { companyId }),
        developerId: "a".repeat(64), teamId: "T0BSHLLUGBD",
        revision: revision({}), memberships: [developerGrant], bindings: [],
      })).toEqual({ kind: "not-found" });
      const latestRevision = vi.fn();
      const reader: ProjectAuthorityReader = { latestRevision, memberships: vi.fn(), bindings: vi.fn() };
      const admission = createTaskAuthorityAdmission({ now: () => 1_000, lambdaRemainingMs: 20_000 });
      await expect(readProjectAuthority(reader, { project: "payments-api", developerId: "a".repeat(64), teamId: "T0BSHLLUGBD", admission, ...(companyId === undefined ? {} : { companyId }) })).resolves.toEqual({ kind: "not-found" });
      expect(latestRevision).not.toHaveBeenCalled();
    }
  });
});
