// AUTH-P1 (item 17) review: direct unit tests of `adoptNewCompany` (session-mint.ts), the rule that lets a refresh move a companyless session into the person's own new company.
// Each case changes ONE input from the adopting control and proves the session is NOT adopted and the store is never written, so a loosened guard fails here, not only in a world test.
import { describe, expect, it, vi } from "vitest";
import { IMPLICIT_COMPANY_ID, type DeveloperSignInMethod, type SignInClientRecord } from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { adoptNewCompany, type MintCheckDependencies } from "../../packages/broker/src/developer/session-mint.js";
import type { SessionRecord } from "../../packages/broker/src/developer/store.js";
import { isMembershipReadFailure } from "../../packages/broker/src/core/membership-read.js";

const X = COMPANY_A.orgId, Y = COMPANY_B.orgId;
const PERSON = "a".repeat(64), OTHER = "b".repeat(64);
const UNREADABLE = "company sign-in unavailable";
const client = (extra: Partial<SignInClientRecord> = {}) => ({ clientId: "web-app", installLevel: true, fullAccess: true, webApp: true, ...extra }) as unknown as SignInClientRecord;
const session = (extra: Partial<SessionRecord> = {}): SessionRecord => ({ sessionId: "11111111-1111-4111-8111-111111111111", developerId: PERSON, amr: "oidc", startedAt: "2026-12-09T00:00:00.000Z", endsAt: 9_999_999_999, ...extra });

type Member = { companyId: string; revokedAt?: string } | undefined;
function setup(options: { members?: Record<string, Member>; ownIssuer?: boolean; read?: () => Promise<Member>; adopted?: boolean } = {}) {
  const members = options.members ?? { [PERSON]: { companyId: X } };
  const membership = vi.fn(options.read ?? (async (personId: string) => members[personId]));
  const deps: MintCheckDependencies = {
    company: { membership: membership as never, hasOwnIssuer: vi.fn(async () => options.ownIssuer === true) },
    slackCompany: async () => undefined,
    companyless: vi.fn(async () => false),
  };
  const adoptSessionCompany = vi.fn(async () => options.adopted ?? true);
  return { deps, store: { adoptSessionCompany }, membership, adoptSessionCompany };
}

describe("adoptNewCompany (AUTH-P1 item 17)", () => {
  it("(control) a companyless session of a live member is adopted into exactly that member's company, with the shared method mark", async () => {
    const t = setup();
    const out = await adoptNewCompany(t.deps, t.store, session(), client());
    expect(out).toMatchObject({ companyId: X, installMethod: true, developerId: PERSON });
    expect(t.membership).toHaveBeenCalledWith(PERSON);
    expect(t.adoptSessionCompany).toHaveBeenCalledWith(session().sessionId, X);
  });

  it("a session that already names a company is never moved (a person moved out of A into B: the session ends, it does not follow)", async () => {
    const t = setup({ members: { [PERSON]: { companyId: Y } } });
    expect(await adoptNewCompany(t.deps, t.store, session({ companyId: X }), client())).toBeUndefined();
    expect(await adoptNewCompany(t.deps, t.store, session({ companyId: X, installMethod: true }), client())).toBeUndefined();
    expect(t.membership).not.toHaveBeenCalled();
    expect(t.adoptSessionCompany).not.toHaveBeenCalled();
  });

  it("no membership, a revoked membership, or another person's membership: not adopted", async () => {
    for (const members of [{}, { [PERSON]: { companyId: X, revokedAt: "2026-12-09T01:00:00.000Z" } }, { [OTHER]: { companyId: X } }] as Array<Record<string, Member>>) {
      const t = setup({ members });
      expect(await adoptNewCompany(t.deps, t.store, session(), client()), JSON.stringify(members)).toBeUndefined();
      expect(t.adoptSessionCompany).not.toHaveBeenCalled();
    }
  });

  it("the built-in placeholder company or a malformed company id: not adopted", async () => {
    for (const companyId of [IMPLICIT_COMPANY_ID, "org_short", "ORG#x"]) {
      const t = setup({ members: { [PERSON]: { companyId } } });
      expect(await adoptNewCompany(t.deps, t.store, session(), client()), companyId).toBeUndefined();
      expect(t.adoptSessionCompany).not.toHaveBeenCalled();
    }
  });

  it("no company layer or no registered client: not adopted", async () => {
    const t = setup();
    expect(await adoptNewCompany({ ...t.deps, company: undefined }, t.store, session(), client())).toBeUndefined();
    expect(await adoptNewCompany(t.deps, t.store, session(), undefined)).toBeUndefined();
    expect(t.adoptSessionCompany).not.toHaveBeenCalled();
  });

  it("a company with its own sign-in (the shared method is not its way in): not adopted", async () => {
    const t = setup({ ownIssuer: true });
    for (const amr of ["oidc", "github", "slack"] as DeveloperSignInMethod[]) expect(await adoptNewCompany(t.deps, t.store, session({ amr }), client()), amr).toBeUndefined();
    expect(t.adoptSessionCompany).not.toHaveBeenCalled();
  });

  it("a client owned by another company: not adopted; one owned by the new company itself: adopted", async () => {
    const t = setup();
    expect(await adoptNewCompany(t.deps, t.store, session(), client({ installLevel: undefined, companyId: Y }))).toBeUndefined();
    expect(t.adoptSessionCompany).not.toHaveBeenCalled();
    expect(await adoptNewCompany(t.deps, t.store, session(), client({ installLevel: undefined, companyId: X }))).toMatchObject({ companyId: X });
  });

  it("the conditional write refused (a revoked, ended or already-bound session, a lost race): not adopted", async () => {
    const t = setup({ adopted: false });
    expect(await adoptNewCompany(t.deps, t.store, session(), client())).toBeUndefined();
    expect(t.adoptSessionCompany).toHaveBeenCalledTimes(1);
  });

  it("an unreadable membership row is a refusal; a membership read that FAILS is the retryable failure (the session is kept), never an adoption", async () => {
    const malformed = setup({ read: async () => { throw new Error(UNREADABLE); } });
    expect(await adoptNewCompany(malformed.deps, malformed.store, session(), client())).toBeUndefined();
    const failing = setup({ read: async () => { throw new Error("throttled"); } });
    const error = await adoptNewCompany(failing.deps, failing.store, session(), client()).catch((thrown: unknown) => thrown);
    expect(isMembershipReadFailure(error)).toBe(true);
    expect(malformed.adoptSessionCompany).not.toHaveBeenCalled();
    expect(failing.adoptSessionCompany).not.toHaveBeenCalled();
  });
});
