// REVIEW-1's three successful exploit probes, inverted into regressions.
import { expect, it, vi } from "vitest";
import { IMPLICIT_COMPANY_ID, companyScoped } from "@agentx/contracts";
import { signinCompanyWorld } from "../support/signin-company-world.js";
import { authorizeQuery, httpEvent, identityHarness, OIDC_ISSUER, CLI_REDIRECT, CHALLENGE } from "../support/developer-fakes.js";
import { CompanySignInStore } from "../../packages/broker/src/developer/company-membership.js";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { companyIssuerProvider } from "../../packages/broker/src/developer/company-issuer.js";

const issuerSettings = { issuer: OIDC_ISSUER, clientId: "company-client", displayName: "Implicit second issuer", requiredValues: [], enabled: true };
const issuerEvent = { kind: "company-issuer-set", companyId: IMPLICIT_COMPANY_ID, ...issuerSettings };
function stray(h: ReturnType<typeof identityHarness>) {
  h.db.set({ pk: companyScoped(IMPLICIT_COMPANY_ID, "SIGNIN_ISSUER"), sk: "OIDC", entityType: "COMPANY_SIGNIN_ISSUER", ...issuerSettings, enabledSince: 0 });
}
/** #1650: a person whose only membership is the built-in placeholder, with a stray issuer row under the placeholder. */
async function implicit() {
  const h = identityHarness({ oidc: {}, oidcUsers: [{ sub: "person", email: "shared@example.test", email_verified: true }] });
  const company = new CompanySignInStore({ documentClient: h.db, tableName: "signin", stateTableName: "State", now: h.now });
  h.deps.company = company;
  h.deps.companyIssuer = companyIssuerProvider({ store: company, env: "test", now: h.now, fetch: h.fetch, jwksFor: () => h.oidc.jwks, readSecret: async () => "unused" });
  const person = ownerKeyForSubject(OIDC_ISSUER, "person");
  h.db.set({ ...membershipKey(person), entityType: "COMPANY_MEMBERSHIP", personId: person, companyId: IMPLICIT_COMPANY_ID, role: "member", joinedAt: "2026-01-01T00:00:00.000Z", joinedVia: "legacy" });
  stray(h);
  return h;
}

it("PROBE inverted: operator and store refuse an implicit company issuer without writes", async () => {
  const h = signinCompanyWorld();
  expect(await h.company.companyExists(IMPLICIT_COMPANY_ID)).toBe(false);
  await expect(h.company.setIssuer(IMPLICIT_COMPANY_ID, issuerSettings)).rejects.toThrow("company sign-in unavailable");
  expect(await h.operator(issuerEvent)).toEqual({ ok: false, error: "invalid_request" });
  expect(await h.handler(issuerEvent as never)).toEqual({ ok: false, error: "invalid_request" });
  expect(h.db.items.size).toBe(0); expect(h.logs).toEqual([]);
});

it("PROBE inverted: a stray implicit issuer cannot select or mint, and a placeholder-only member is not invited", async () => {
  const h = await implicit();
  const first = await h.signIn("oidc", "person");
  expect(first.searchParams.get("error_description")).toBe("not invited");
  expect(h.db.find((row) => row.entityType === "AUTH_CODE" || row.entityType === "SESSION")).toEqual([]);
  delete h.deps.config.oidc; delete h.deps.providers.oidc;
  const expected = await h.http(httpEvent("GET", "/v1/auth/authorize?request=none&method=unknown"));
  expect(await h.http(httpEvent("GET", authorizeQuery({ company: IMPLICIT_COMPANY_ID })))).toEqual(expected);
});

it("implicit issuer selection never reads a stray record or secret", async () => {
  const h = signinCompanyWorld(); stray(h);
  const read = vi.spyOn(h.company, "read");
  expect(await h.deps.companyIssuer!(IMPLICIT_COMPANY_ID)).toBeUndefined();
  expect(read).not.toHaveBeenCalled(); expect(h.secretReads).toEqual([]);
});


it("a pending implicit callback cannot use an injected company issuer", async () => {
  const h = await implicit();
  const select = vi.fn(async () => ({ provider: h.deps.providers.oidc!, issuer: OIDC_ISSUER, since: 0 }));
  h.deps.companyIssuer = select;
  const request = await h.deps.store.createAuthRequest({ clientRedirectUri: CLI_REDIRECT, clientState: "state", codeChallenge: CHALLENGE, nonce: "nonce", companyId: IMPLICIT_COMPANY_ID });
  await h.deps.store.chooseMethod(request.id, "oidc");
  const before = h.db.find((row) => row.entityType === "AUTH_CODE");
  const result = await h.http(httpEvent("GET", `/v1/auth/callback/oidc?state=${request.id}&code=unused`));
  expect(new URL(result.headers.location!).searchParams.get("error_description")).toBe("sign-in is not finished");
  expect(select).not.toHaveBeenCalled();
  expect(h.db.find((row) => row.entityType === "AUTH_CODE")).toEqual(before);
});

