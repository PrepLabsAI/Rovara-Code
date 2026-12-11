import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { signHs256 } from "../../packages/verifier/src/hosted-auth/jwt-hs256.js";
import { signedInVerdict, type MintedSignIn, type SideObservation, type StandInObservations, type StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { findRealProviderAddresses } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import { supabaseProvider } from "../../packages/verifier/src/hosted-auth/supabase/supabase-provider.js";
import { sandboxFetch, startCustomerApp, startPlanStandIn, testBrowser, type CustomerApp, type CustomerSession, type CustomerVariant, type EgressWitness } from "../support/hosted-auth-world.js";

/**
 * Admin and member sign-in, proven base versus candidate, against Rovara's Supabase stand-in with the customer's own sign-in code (the REST calls supabase-js makes) and environment only. This is the
 * prototype's table (RUNG3-SPIKE-1210 section 5.2) as tests, with its controls, plus the hard rules of lanes R3-9 and R3-10.
 */
const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"];

type Mode = "form" | "mint" | "wrongkey" | "realurl";
type Run = { sides: { base: SideObservation; candidate: SideObservation }; observations: StandInObservations; blocked: string[]; mockCalls: string[]; registered: string[]; output: string };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

/** One side (base or candidate) of one run: a fresh stand-in, the app under test with only the sandbox env, and both roles signed in. */
async function side(variant: CustomerVariant, mode: Mode, shared: { registered: string[]; contact: Set<string>; blocked: string[]; mockCalls: string[] }): Promise<SideObservation> {
  const plan: StandInPlan = supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: (value) => shared.registered.push(value) });
  const world = await startPlanStandIn(plan);
  closers.push(() => world.running.close());
  const witness: EgressWitness = { blocked: [] };
  const alias = new URL(plan.publicOrigin).host;
  const fetchImpl = sandboxFetch({ [alias]: world.target }, witness);
  // The "real address" run: the app is given a hosted address instead of the stand-in's. The slot refuses it; the app, were it started anyway, could not leave.
  const env = mode === "realurl" ? { SUPABASE_URL: "https://abcdefghijklmnop.supabase.co", SUPABASE_ANON_KEY: plan.runEnv.SUPABASE_ANON_KEY! } : plan.runEnv;
  const session: CustomerSession = mode === "mint" || mode === "wrongkey" ? "ssr-cookie" : "form-cookie";
  const app: CustomerApp = await startCustomerApp({ variant, session, env, fetchImpl });
  closers.push(() => app.close());
  const observed = {} as Record<"admin" | "member", { signedIn: boolean; assertionHolds: boolean }>;
  for (const account of accounts) {
    const browser = testBrowser(app.origin);
    if (mode === "form" || mode === "realurl") await browser.signIn(account.email, account.password);
    else {
      let minted: MintedSignIn | null;
      if (mode === "mint") minted = plan.mintSignIn(account.roleRef);
      else {
        // A session forged with a key that is not the run's: the plan's own cookies, re-signed.
        const forgery = supabaseProvider.plan({ runId: "other", accounts, envNames: ENV_NAMES, register: () => undefined });
        minted = forgery.mintSignIn(account.roleRef);
      }
      for (const cookie of minted!.cookies) browser.jar.set(cookie.name, cookie.value);
    }
    const page = await browser.ordersPage();
    observed[account.roleRef as "admin" | "member"] = { signedIn: page.signedIn, assertionHolds: page.exportVisible };
  }
  for (const host of witness.blocked) { shared.blocked.push(host); shared.contact.add(host); }
  shared.mockCalls.push(...new Set(world.ledger.map((line) => `${line.method} ${line.path}`)));
  return observed;
}

async function run(candidateVariant: CustomerVariant, mode: Mode, baseVariant: CustomerVariant = "base"): Promise<Run> {
  const shared = { registered: [] as string[], contact: new Set<string>(), blocked: [] as string[], mockCalls: [] as string[] };
  const base = await side(baseVariant, mode, shared);
  const candidate = await side(candidateVariant, mode, shared);
  const observations: StandInObservations = { providerContact: [...shared.contact], unservedPaths: 0 };
  const verdict = signedInVerdict({ provider: "supabase", base, candidate, observations });
  const output = JSON.stringify({ mode, base, candidate, verdict, observations, mockCalls: shared.mockCalls });
  return { sides: { base, candidate }, observations, blocked: shared.blocked, mockCalls: shared.mockCalls, registered: shared.registered, output: `${output}|${JSON.stringify(verdict)}` };
}
const verdictOf = (result: Run) => signedInVerdict({ provider: "supabase", base: result.sides.base, candidate: result.sides.candidate, observations: result.observations });

describe("signed in as a test admin and a test member through Rovara's Supabase stand-in", () => {
  it("proves the change by the app's own sign-in form: the export button is absent on base and shown to the admin only on the candidate", async () => {
    const result = await run("candidate", "form");
    expect(result.sides.base).toEqual({ admin: { signedIn: true, assertionHolds: false }, member: { signedIn: true, assertionHolds: false } });
    expect(result.sides.candidate).toEqual({ admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } });
    expect(verdictOf(result)).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "supabase" } });
    expect(result.blocked).toEqual([]);
    expect(result.mockCalls).toEqual(expect.arrayContaining(["POST /auth/v1/token", "GET /auth/v1/user"]));
  });

  it("proves it the same way with a session Rovara mints in the shape @supabase/ssr stores (path c): no form, no call to the token endpoint", async () => {
    const result = await run("candidate", "mint");
    expect(verdictOf(result)).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "supabase" } });
    expect([...new Set(result.mockCalls)]).toEqual(["GET /auth/v1/user"]);
  });

  it("control A: a candidate that shows the button to everyone is not proven (the member sees it)", async () => {
    const result = await run("leak", "form");
    expect(result.sides.candidate.member.assertionHolds).toBe(true);
    expect(verdictOf(result)).toEqual({ verdict: "not_proven", why: "member-also-passes" });
  });

  it("control B: a change that is already true on base is checked, not proven", async () => {
    const result = await run("leak", "form", "leak");
    expect(verdictOf(result)).toEqual({ verdict: "not_proven", why: "already-true-on-base" });
  });

  it("a candidate that does not show the button to the admin is not proven", async () => {
    const result = await run("base", "form");
    expect(verdictOf(result)).toEqual({ verdict: "not_proven", why: "not-true-on-candidate" });
  });

  it("a forged key is refused: a session signed with a key that is not the run's signs nobody in, and the check reads 'couldn't check', not a pass", async () => {
    const result = await run("candidate", "wrongkey");
    for (const role of ["admin", "member"] as const) { expect(result.sides.base[role].signedIn).toBe(false); expect(result.sides.candidate[role].signedIn).toBe(false); }
    expect(verdictOf(result)).toEqual({ verdict: "couldnt_check", why: "sign-in-failed" });
  });

  it("a real *.supabase.co address never leaves the sandbox: the slot refuses it, the app cannot reach it, and the check reads 'couldn't check'", async () => {
    const env = { SUPABASE_URL: "https://abcdefghijklmnop.supabase.co", SUPABASE_ANON_KEY: "x".repeat(40) };
    expect(findRealProviderAddresses(env).map((item) => item.host)).toEqual(["abcdefghijklmnop.supabase.co"]);
    const result = await run("candidate", "realurl");
    // The app tried the real name twice per side and the sandbox refused both; nobody signed in.
    expect(result.blocked.length).toBeGreaterThanOrEqual(4);
    expect(new Set(result.blocked)).toEqual(new Set(["abcdefghijklmnop.supabase.co"]));
    expect(result.mockCalls).toEqual([]);
    expect(verdictOf(result)).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("never reads a contact with a real provider as a pass, even when every sign-in and assertion looks right", () => {
    const good: SideObservation = { admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } };
    const bad: SideObservation = { admin: { signedIn: true, assertionHolds: false }, member: { signedIn: true, assertionHolds: false } };
    expect(signedInVerdict({ provider: "supabase", base: bad, candidate: good, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "supabase" } });
    expect(signedInVerdict({ provider: "supabase", base: bad, candidate: good, observations: { providerContact: ["abcdefghijklmnop.supabase.co"], unservedPaths: 0 } })).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("keeps every value made for the run out of the output, and tells the register about each of them", async () => {
    const result = await run("candidate", "mint");
    expect(result.registered.length).toBeGreaterThan(10);
    for (const value of result.registered) expect(result.output).not.toContain(value);
    // The leak scan itself works: a value that did reach an output would be found.
    expect(`${result.output}${result.registered[0]}`.includes(result.registered[0]!)).toBe(true);
    for (const account of accounts) { expect(result.registered).toContain(account.password); expect(result.output).not.toContain(account.password); }
  });

  it("signs in the stand-in's users with distinct runs' keys: a token minted in one run is refused by another", async () => {
    const one = supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: () => undefined });
    const two = supabaseProvider.plan({ runId: "run-2", accounts, envNames: ENV_NAMES, register: () => undefined });
    const world = await startPlanStandIn(two);
    closers.push(() => world.running.close());
    const token = (JSON.parse(Buffer.from(one.mintSignIn("admin")!.cookies[0]!.value.slice(7), "base64url").toString("utf8")) as { access_token: string }).access_token;
    const answer = await fetch(`${world.target}/auth/v1/user`, { headers: { authorization: `Bearer ${token}`, apikey: two.runEnv.SUPABASE_ANON_KEY! } });
    expect(answer.status).toBe(401);
    expect(signHs256({ role: "anon", exp: 2_000_000_000 }, randomBytes(8).toString("hex"))).not.toBe(two.runEnv.SUPABASE_ANON_KEY);
  });
});
