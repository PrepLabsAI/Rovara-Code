// `TaskAccess.forRequest` (the hosted rule): one listing asks the rule for many tasks of one person, and the person's company membership and project grants are read once for the listing. Nothing here may change who
// is let in: every task still gets its own owner check, an answer is shared only for the same person (and the same project and company), a refusal stays a refusal, a read that failed is asked again, and
// nothing outlives the listing.
import { describe, expect, it } from "vitest";
import type { OrgId, OrgRole, Principal } from "@agentx/contracts";
import { hostedTaskAccess } from "../../packages/broker/src/aws/core-engine-root.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const COMPANY = TEST_COMPANY as OrgId;
const OTHER = "org_taskaccessreq000001" as OrgId;
const principal = (personId: string, companyId: OrgId = COMPANY): Principal => ({ companyId, personId, displayName: personId, roles: ["member"], provider: "test" });
const taskOf = (developerId: string, project: string) => ({ taskId: "11111111-1111-4111-8111-111111111111", developerId, project });

function world() {
  const members = new Map<string, { companyId: OrgId; role: OrgRole }>([["dana", { companyId: COMPANY, role: "member" }], ["eve", { companyId: OTHER, role: "member" }]]);
  const grants = new Set<string>(["dana|web", "eve|web"]);
  const calls = { membership: 0, grant: 0 };
  const failNext = { membership: 0, grant: 0 };
  const inputs = {
    companyId: COMPANY,
    membershipOf: async (personId: string) => { calls.membership += 1; await new Promise((resolve) => setImmediate(resolve)); if (failNext.membership-- > 0) throw new Error("membership down"); return members.get(personId); },
    projectGrant: async (personId: string, project: string) => { calls.grant += 1; await new Promise((resolve) => setImmediate(resolve)); if (failNext.grant-- > 0) throw new Error("grant down"); return grants.has(`${personId}|${project}`); },
  };
  return { access: hostedTaskAccess(inputs), members, grants, calls, failNext };
}

describe("hostedTaskAccess.forRequest", () => {
  it("reads the membership and the grant once for many tasks, where the rule itself reads both for every task (read count)", async () => {
    const w = world();
    const dana = principal("dana");
    const tasks = Array.from({ length: 12 }, () => taskOf("dana", "web"));
    expect(await Promise.all(tasks.map((task) => w.access.canAct(dana, task)))).toEqual(tasks.map(() => true));
    expect(w.calls).toEqual({ membership: 12, grant: 12 });
    w.calls.membership = 0; w.calls.grant = 0;
    const asked = w.access.forRequest!();
    expect(await Promise.all(tasks.map((task) => asked.canAct(dana, task)))).toEqual(tasks.map(() => true));
    expect(await Promise.all(tasks.map((task) => asked.canRead!(dana, task)))).toEqual(tasks.map(() => true));
    expect(w.calls).toEqual({ membership: 1, grant: 1 });
  });

  it("still gives every task its own owner check, and never shares an answer with another person, another project or another company", async () => {
    const w = world();
    const asked = w.access.forRequest!();
    const dana = principal("dana");
    // The person's own task in a project they hold: yes. Someone else's task: no (the owner check is the task's, not the person's). A project with no grant: no.
    expect(await asked.canAct(dana, taskOf("dana", "web"))).toBe(true);
    expect(await asked.canAct(dana, taskOf("someone-else", "web"))).toBe(false);
    expect(await asked.canAct(dana, taskOf("dana", "secret"))).toBe(false);
    expect(await asked.canAct(dana, taskOf("dana", "web"))).toBe(true);
    // Eve is a member of another company, so Dana's yes is not hers (and her own membership answer is not Dana's).
    expect(await asked.canAct(principal("eve"), taskOf("eve", "web"))).toBe(false);
    expect(await asked.canAct(principal("eve", OTHER), taskOf("eve", "web"))).toBe(false);
    // A person with no membership at all.
    expect(await asked.canAct(principal("nobody"), taskOf("nobody", "web"))).toBe(false);
    expect(await asked.canAct(dana, taskOf("dana", "web"))).toBe(true);
    // Two grants asked (web, secret), memberships asked for dana, eve and nobody (eve's second ask is the same person: asked once).
    expect(w.calls).toEqual({ membership: 3, grant: 2 });
  });

  it("keeps nothing past the listing: a grant or membership that ends is gone for the next listing", async () => {
    const w = world();
    const dana = principal("dana");
    const first = w.access.forRequest!();
    expect(await first.canAct(dana, taskOf("dana", "web"))).toBe(true);
    w.grants.delete("dana|web");
    // The same listing keeps the answer it read at its start; a new listing reads again.
    expect(await first.canAct(dana, taskOf("dana", "web"))).toBe(true);
    expect(await w.access.forRequest!().canAct(dana, taskOf("dana", "web"))).toBe(false);
    w.grants.add("dana|web");
    w.members.delete("dana");
    expect(await w.access.forRequest!().canAct(dana, taskOf("dana", "web"))).toBe(false);
    expect(await w.access.canAct(dana, taskOf("dana", "web"))).toBe(false);
  });

  it("does not keep a read that failed, and a refusal stays a refusal for the rest of the listing", async () => {
    const w = world();
    const dana = principal("dana");
    const asked = w.access.forRequest!();
    w.failNext.membership = 1;
    await expect(asked.canAct(dana, taskOf("dana", "web"))).rejects.toThrow("membership down");
    w.failNext.grant = 1;
    await expect(asked.canAct(dana, taskOf("dana", "web"))).rejects.toThrow("grant down");
    // Neither failure was kept as an answer: the next task asks again and is answered by the live records.
    expect(await asked.canAct(dana, taskOf("dana", "web"))).toBe(true);
    // A grant read that said no is kept as no (never turned into yes), for that project only.
    expect(await asked.canAct(dana, taskOf("dana", "secret"))).toBe(false);
    w.grants.add("dana|secret");
    expect(await asked.canAct(dana, taskOf("dana", "secret"))).toBe(false);
    expect(await w.access.forRequest!().canAct(dana, taskOf("dana", "secret"))).toBe(true);
  });
});
