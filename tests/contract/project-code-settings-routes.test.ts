// Lane W (contract v0 client.projects.codeSettings.*): a project's merge rules on the deployed developer API, in Code's own CodeSettings shape (the one the merge core enforces).
// Company-scoped records; another company's project looks missing; loosening a rule needs the same role as any change (DEC 254zzz73: no step-up); a stale revision is refused in Code's fixed words.
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentXError, CODE_REVIEWERS_MAX, CODE_SETTINGS_STALE_MESSAGE, DEFAULT_CODE_SETTINGS, IMPLICIT_COMPANY_ID, ON_THE_WEBSITE_MESSAGE, mutationCheckOf } from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { CODE_SETTINGS_BODY, NOT_A_PROJECT_ADMIN, codeSettingsKey, codeSettingsReader, loosens } from "../../packages/broker/src/aws/project-code-settings.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { companyProjectRow } from "../support/company-layout-projects.js";

const NOW = Date.parse("2026-11-15T12:00:00.000Z");
const TIME = "2026-11-01T09:00:00.000Z";
const ADA = "a".repeat(64);
const BEN = "b".repeat(64);
const CAL = "c".repeat(64);
const REQUEST = "0b9f1c3e-7a51-4c1e-9d55-0f3a4b6c7d8e";
const CANARY = "leak-canary-31";
const PATH = (project = "alpha") => `/v1/dev/client/projects/${project}/code-settings`;

function harness(options: { companies?: boolean; fullAccess?: boolean; webApp?: boolean } = {}) {
  const db = new FakeDynamoDb({ seed: 3 });
  const claims: Record<string, unknown> = { azp: "web-app", env: "test", sub: ADA, sid: "s-ada", amr: "slack" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false, installLevel: true, secretHash: "f".repeat(64), ...(options.fullAccess === false ? {} : { fullAccess: true }),
    // Owner DEC 254zzz91: the operator-marked Rovara website client by default (loosening a merge rule is its act alone).
    ...(options.fullAccess === false || options.webApp === false ? {} : { webApp: true }), createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  for (const [id, name, sid] of [[ADA, "Ada", "s-ada"], [BEN, "Ben", "s-ben"], [CAL, "Cal", "s-cal"]] as const) {
    db.set({ pk: `DEVELOPER#${id}`, sk: "META", developerId: id, provider: "slack", displayName: name, revoked: false });
    db.set({ pk: `SESSION#${sid}`, sk: "META", sessionId: sid, developerId: id, amr: "slack", clientId: "web-app", startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  }
  // DEC 254zzz80: each person's live company decides where their grants live (a named company's own partition; the implicit company or none: the legacy row).
  const companyOfPerson = new Map<string, string>();
  const join = (id: string, companyId: string, role: "admin" | "member") => (companyOfPerson.set(id, companyId), db.set({ pk: `COMPANY_MEMBER#${id}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: id, companyId, role, joinedAt: TIME }));
  const project = (name: string, companyId?: string) => db.set(companyProjectRow(companyId, name, 1)); // DEC 254zzz80: a named company's project in its own partition
  const grantPk = (id: string) => { const companyId = companyOfPerson.get(id); return companyId === undefined || companyId === IMPLICIT_COMPANY_ID ? `MEMBER#${id}` : `ORG#${companyId}#MEMBER#${id}`; };
  const grant = (id: string, name: string, role: "administrator" | "developer") => db.set({ pk: grantPk(id), sk: `PROJECT#${name}`, entityType: "MEMBERSHIP", ownerKey: id, projectName: name, role, grantedAt: TIME });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const deps: DeveloperRouteDependencies = {
    documentClient: db, tableName: "State", now: () => NOW,
    ...(options.companies === false ? {} : { companies: companyMembershipFromDynamo(db, "State") }),
    developer: {
      issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn",
      verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }),
    },
  };
  const jwt = () => { const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url"); return `Bearer ${part({ alg: "none" })}.${part(claims)}.sig`; };
  const call = async (method: string, path: string, body?: unknown) => {
    const request = { method, path, headers: { authorization: jwt() }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    try { return { status: 200, body: await routeDeveloperRequest(deps, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } as Record<string, unknown> };
    }
  };
  const as = (id: string, sid: string) => { claims.sub = id; claims.sid = sid; };
  return { db, claims, deps, call, as, join, project, grant };
}
const error = (code: string, message: string) => ({ error: { code, message } });

describe("reading a project's merge rules", () => {

  it("answers another company's project, a project the person may not use and a missing one alike", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "admin");
    h.project("foreign", COMPANY_B.orgId); h.grant(ADA, "foreign", "administrator");
    h.project("closed", COMPANY_A.orgId);
    const missing = { status: 404, body: error("NOT_FOUND", "project not found") };
    for (const project of ["foreign", "closed", "nothing", "%E0%A4%A", CANARY]) {
      expect(await h.call("GET", PATH(project))).toEqual(missing);
      expect(await h.call("PUT", PATH(project), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "merge" })).toEqual(missing);
    }
  });

  it("never applies a record that names another company, and keeps two companies' same-named projects apart", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "developer");
    h.db.set({ ...codeSettingsKey(COMPANY_B.orgId, "alpha"), companyId: COMPANY_B.orgId, project: "alpha", settings: { allowSelfApproval: true, mergeMethod: "merge", codeReviewers: [], revision: 7 } });
    expect(await h.call("GET", PATH())).toEqual({ status: 200, body: { settings: DEFAULT_CODE_SETTINGS } });
    h.db.set({ ...codeSettingsKey(COMPANY_A.orgId, "alpha"), companyId: COMPANY_B.orgId, project: "alpha", settings: { allowSelfApproval: true, mergeMethod: "merge", codeReviewers: [], revision: 7 } });
    expect(await h.call("GET", PATH())).toEqual({ status: 503, body: error("RUNTIME_UNAVAILABLE", "the project's merge rules could not be read") });
    await expect(codeSettingsReader({ documentClient: h.db, tableName: "State" }).read(COMPANY_A.orgId as never, "alpha")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await codeSettingsReader({ documentClient: h.db, tableName: "State" }).read(COMPANY_B.orgId as never, "alpha")).toMatchObject({ allowSelfApproval: true, revision: 7 });
  });
});

describe("changing a project's merge rules", () => {
  it("lets the project's administrator tighten; the merge core's reader sees the saved rules", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    const saved = await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "merge", codeReviewers: ["octo-org/core"] });
    expect(saved).toEqual({ status: 200, body: { settings: { allowSelfApproval: false, mergeMethod: "merge", codeReviewers: ["octo-org/core"], revision: 1 } } });
    expect(await h.call("GET", PATH())).toEqual(saved);
    expect(await codeSettingsReader({ documentClient: h.db, tableName: "State" }).read(COMPANY_A.orgId as never, "alpha")).toEqual(saved.body.settings);
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "squash" })).toEqual({ status: 409, body: error("CHANGE_STALE", CODE_SETTINGS_STALE_MESSAGE) });
  });

  it("DEC 254zzz73: the project's administrator loosens with no step-up; a developer of the project and another company's admin still cannot", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.join(BEN, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId);
    h.grant(ADA, "alpha", "administrator"); h.grant(BEN, "alpha", "developer");
    await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, codeReviewers: ["octo-org/core", "octo-org/sec"] });
    expect(h.claims).not.toHaveProperty("step_up_at");
    // A developer of the project: refused for self-approval on and for a reviewer off, nothing saved.
    h.as(BEN, "s-ben");
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, allowSelfApproval: true })).toEqual({ status: 403, body: error("FORBIDDEN", NOT_A_PROJECT_ADMIN) });
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, codeReviewers: ["octo-org/core"] })).toEqual({ status: 403, body: error("FORBIDDEN", NOT_A_PROJECT_ADMIN) });
    // Another company's admin (with a forged grant): the project looks missing.
    h.join(CAL, COMPANY_B.orgId, "admin"); h.grant(CAL, "alpha", "administrator"); h.as(CAL, "s-cal");
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, allowSelfApproval: true })).toEqual({ status: 404, body: error("NOT_FOUND", "project not found") });
    h.as(ADA, "s-ada");
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { allowSelfApproval: false, revision: 1 } } });
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, allowSelfApproval: true, codeReviewers: ["OCTO-ORG/core"] })).toMatchObject({ status: 200, body: { settings: { allowSelfApproval: true, revision: 2 } } });
  });

  it("owner DEC 254zzz91: another full-access client (an AI tool's) tightens and changes the merge method, but loosening is refused with the website words and nothing is saved", async () => {
    const h = harness({ webApp: false }); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "merge", codeReviewers: ["octo-org/core"] })).toMatchObject({ status: 200, body: { settings: { revision: 1 } } });
    const website = { status: 403, body: error("FORBIDDEN", ON_THE_WEBSITE_MESSAGE) };
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, allowSelfApproval: true })).toEqual(website);
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, codeReviewers: [] })).toEqual(website);
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { allowSelfApproval: false, codeReviewers: ["octo-org/core"], revision: 1 } } });
    // The website's own client loosens the same rule.
    const web = harness(); web.join(ADA, COMPANY_A.orgId, "member"); web.project("alpha", COMPANY_A.orgId); web.grant(ADA, "alpha", "administrator");
    expect(await web.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, allowSelfApproval: true })).toMatchObject({ status: 200, body: { settings: { allowSelfApproval: true } } });
  });

  it("PR-SYNC-3 step 4: \"never\" is saved only as a chosen value (the default is left out), tightening works from any client, and going back to \"when needed\" is the website's", async () => {
    const h = harness({ webApp: false }); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    // Choosing the default on a project with none saved stores no field (an older release reading the record would refuse an unknown one).
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, keepUpToDate: "when_needed" })).toEqual({ status: 200, body: { settings: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 1 } } });
    const never = await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, keepUpToDate: "never" });
    expect(never).toEqual({ status: 200, body: { settings: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], keepUpToDate: "never", revision: 2 } } });
    expect(await codeSettingsReader({ documentClient: h.db, tableName: "State" }).read(COMPANY_A.orgId as never, "alpha")).toMatchObject({ keepUpToDate: "never" });
    // Another change keeps the choice; asking for "when needed" again is loosening: not from an AI tool's or the CLI's client, and nothing is saved.
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 2, mergeMethod: "merge" })).toMatchObject({ status: 200, body: { settings: { keepUpToDate: "never", mergeMethod: "merge", revision: 3 } } });
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 3, keepUpToDate: "when_needed" })).toEqual({ status: 403, body: error("FORBIDDEN", ON_THE_WEBSITE_MESSAGE) });
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { keepUpToDate: "never", revision: 3 } } });
    const web = harness(); web.join(ADA, COMPANY_A.orgId, "member"); web.project("alpha", COMPANY_A.orgId); web.grant(ADA, "alpha", "administrator");
    await web.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, keepUpToDate: "never" });
    expect(await web.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, keepUpToDate: "when_needed" })).toEqual({ status: 200, body: { settings: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 2 } } });
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 3, keepUpToDate: "always" })).toEqual({ status: 400, body: error("CONFIG_INVALID", CODE_SETTINGS_BODY) });
  });

  it("PR-SYNC-3b: the files a project lists for regeneration are the website's to add (it makes Rovara run a command), taking one off is not, and the list is stored beside `settings`", async () => {
    const list = [{ repository: "web", path: "package-lock.json" }, { repository: "web", path: "tools/uv.lock", command: ["uv", "lock"] }];
    const h = harness({ webApp: false }); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    const website = { status: 403, body: error("FORBIDDEN", ON_THE_WEBSITE_MESSAGE) };
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, regenerateLockfiles: list })).toEqual(website);
    const web = harness(); web.join(ADA, COMPANY_A.orgId, "member"); web.project("alpha", COMPANY_A.orgId); web.grant(ADA, "alpha", "administrator");
    expect(await web.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, regenerateLockfiles: list })).toEqual({ status: 200, body: { settings: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], regenerateLockfiles: list, revision: 1 } } });
    const item = web.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]!;
    expect(item["settings"]).not.toHaveProperty("regenerateLockfiles");
    expect(item["regenerateLockfiles"]).toEqual(list);
    expect(await codeSettingsReader({ documentClient: web.db, tableName: "State" }).read(COMPANY_A.orgId as never, "alpha")).toMatchObject({ regenerateLockfiles: list });
    // Another change keeps the list; a client that is not the website may take a file off (tightening) but not add one or change a command; an empty list clears it.
    expect(await web.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, mergeMethod: "merge" })).toMatchObject({ body: { settings: { regenerateLockfiles: list, revision: 2 } } });
    const api = harness({ webApp: false }); api.join(ADA, COMPANY_A.orgId, "member"); api.project("alpha", COMPANY_A.orgId); api.grant(ADA, "alpha", "administrator");
    api.db.set({ ...codeSettingsKey(COMPANY_A.orgId, "alpha"), entityType: "PROJECT_CODE_SETTINGS", companyId: COMPANY_A.orgId, project: "alpha", settings: { allowSelfApproval: false, mergeMethod: "squash", codeReviewers: [], revision: 1 }, regenerateLockfiles: list });
    expect(await api.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, regenerateLockfiles: [list[0]] })).toMatchObject({ status: 200, body: { settings: { regenerateLockfiles: [list[0]], revision: 2 } } });
    expect(await api.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 2, regenerateLockfiles: [{ ...list[0]!, command: ["make", "lock"] }] })).toEqual(website);
    expect(await api.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 2, regenerateLockfiles: [] })).toMatchObject({ status: 200, body: { settings: { revision: 3 } } });
    expect(api.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]).not.toHaveProperty("regenerateLockfiles");
    expect(await api.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 3, regenerateLockfiles: [{ repository: "web", path: "../x.lock" }] })).toEqual({ status: 400, body: error("CONFIG_INVALID", CODE_SETTINGS_BODY) });
  });

  it("ROLLBACK SAFETY (PR-SYNC-3): an older release reads what the new one stores: `settings` holds exactly the old fields, and the new value rides beside it as an attribute the older reader never looks at", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "merge", codeReviewers: ["octo-org/core"] });
    await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, keepUpToDate: "never" });
    const item = h.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]!;
    // The older release's reading rules, copied: a STRICT schema of exactly the four fields it stored, and the company and project checks on the item.
    const olderSettings = z.object({ allowSelfApproval: z.boolean(), mergeMethod: z.enum(["squash", "merge"]), codeReviewers: z.array(z.string()).max(CODE_REVIEWERS_MAX), revision: z.number().int().min(0) }).strict();
    const olderRead = (stored: Record<string, unknown>, companyId: string, project: string) => {
      const parsed = olderSettings.safeParse(stored["settings"]);
      if (stored["companyId"] !== companyId || stored["project"] !== project || !parsed.success) throw new Error("the older release could not read the record");
      return parsed.data;
    };
    expect(olderRead(item, COMPANY_A.orgId, "alpha")).toEqual({ allowSelfApproval: false, mergeMethod: "merge", codeReviewers: ["octo-org/core"], revision: 2 });
    await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 2, regenerateLockfiles: [{ repository: "web", path: "package-lock.json" }] });
    const withList = h.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]!;
    expect(olderRead(withList, COMPANY_A.orgId, "alpha")).toMatchObject({ mergeMethod: "merge", revision: 3 });
    expect(withList["regenerateLockfiles"]).toEqual([{ repository: "web", path: "package-lock.json" }]);
    expect(withList["settings"]).not.toHaveProperty("regenerateLockfiles");
    expect(item["keepUpToDate"]).toBe("never");
    expect(item["settings"]).not.toHaveProperty("keepUpToDate");
    // The newer release still reads the value, and a project that never chose it stores nothing at all.
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { keepUpToDate: "never", revision: 3 } } });
    const plain = harness(); plain.join(ADA, COMPANY_A.orgId, "member"); plain.project("alpha", COMPANY_A.orgId); plain.grant(ADA, "alpha", "administrator");
    await plain.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, keepUpToDate: "when_needed" });
    expect(plain.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]).not.toHaveProperty("keepUpToDate");
  });

  it("refuses unknown fields, bad values and a missing revision in fixed words", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    for (const body of [{ requestId: REQUEST, mergeMethod: "merge" }, { requestId: REQUEST, expectedRevision: 0, mergeRule: CANARY }, { requestId: REQUEST, expectedRevision: 0, mergeMethod: CANARY }, { requestId: REQUEST, expectedRevision: 0, codeReviewers: ["a", "A"] }, { requestId: CANARY, expectedRevision: 0 }]) {
      const answer = await h.call("PUT", PATH(), body);
      expect(answer).toEqual({ status: 400, body: error("CONFIG_INVALID", CODE_SETTINGS_BODY) });
    }
  });

  it("#1650: without a company layer there is no project to change: refused, and nothing is written", async () => {
    const h = harness({ companies: false }); h.project("alpha"); h.grant(ADA, "alpha", "administrator");
    expect(await h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mergeMethod: "merge" })).toEqual({ status: 404, body: error("NOT_FOUND", "project not found") });
    expect(h.db.find((item) => item.sk === "CODE_SETTINGS")).toEqual([]);
  });
});

describe("what counts as loosening", () => {
  it("only self-approval on, a reviewer taken off (names compared without case), or Rovara allowed to update branches again after \"never\"", () => {
    const current = { allowSelfApproval: false, mergeMethod: "squash" as const, codeReviewers: ["Octo/Core"], revision: 3 };
    expect(loosens(current, { ...current, mergeMethod: "merge" })).toBe(false);
    expect(loosens(current, { ...current, codeReviewers: ["octo/core", "x"] })).toBe(false);
    expect(loosens(current, { ...current, allowSelfApproval: true })).toBe(true);
    expect(loosens(current, { ...current, codeReviewers: [] })).toBe(true);
    // PR-SYNC-3 step 4: Rovara allowed to update branches again after a project chose "never" is looser; choosing "never" is not.
    expect(loosens(current, { ...current, keepUpToDate: "never" })).toBe(false);
    expect(loosens({ ...current, keepUpToDate: "never" }, { ...current })).toBe(true);
    expect(loosens({ ...current, keepUpToDate: "never" }, { ...current, keepUpToDate: "never" })).toBe(false);
  });
});

describe("the \"test the tests\" setting (mutationCheck)", () => {
  const put = (h: ReturnType<typeof harness>, revision: number, value: unknown) => h.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: revision, mutationCheck: value });

  it("is Auto when nothing was chosen; Always is stored; Auto is the default and is never written as a field", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    const reader = () => codeSettingsReader({ documentClient: h.db, tableName: "State" }).read(COMPANY_A.orgId, "alpha");
    expect(await reader()).not.toHaveProperty("mutationCheck");
    expect(mutationCheckOf(await reader())).toBe("auto");
    expect(await put(h, 0, "always")).toMatchObject({ status: 200, body: { settings: { mutationCheck: "always", revision: 1 } } });
    expect(await reader()).toMatchObject({ mutationCheck: "always" });
    const item = h.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]!;
    expect(item["mutationCheck"]).toBe("always");
    expect(item["settings"]).not.toHaveProperty("mutationCheck");
    // Back to the default on the website: stored as no field at all.
    expect(await put(h, 1, "auto")).toMatchObject({ status: 200, body: { settings: { revision: 2 } } });
    expect(h.db.find((entry) => entry.sk === "CODE_SETTINGS")[0]).not.toHaveProperty("mutationCheck");
    expect(mutationCheckOf(await reader())).toBe("auto");
  });

  it("accepts only auto, always and off", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    for (const bad of ["sometimes", "ON", "", 1, null, true]) expect(await put(h, 0, bad)).toEqual({ status: 400, body: error("CONFIG_INVALID", CODE_SETTINGS_BODY) });
    expect(h.db.find((entry) => entry.sk === "CODE_SETTINGS")).toEqual([]);
    expect(await put(h, 0, "off")).toMatchObject({ status: 200, body: { settings: { mutationCheck: "off" } } });
  });

  it("permission matrix: a project administrator and a company administrator change it; a developer and another company's administrator cannot", async () => {
    const h = harness(); h.join(ADA, COMPANY_A.orgId, "member"); h.join(BEN, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId);
    h.grant(ADA, "alpha", "administrator"); h.grant(BEN, "alpha", "developer");
    // A project administrator.
    expect(await put(h, 0, "always")).toMatchObject({ status: 200, body: { settings: { mutationCheck: "always", revision: 1 } } });
    // A developer of the project: refused, nothing saved.
    h.as(BEN, "s-ben");
    expect(await put(h, 1, "off")).toEqual({ status: 403, body: error("FORBIDDEN", NOT_A_PROJECT_ADMIN) });
    // Another company's administrator, with a forged grant: the project looks missing.
    h.join(CAL, COMPANY_B.orgId, "admin"); h.grant(CAL, "alpha", "administrator"); h.as(CAL, "s-cal");
    expect(await put(h, 1, "off")).toEqual({ status: 404, body: error("NOT_FOUND", "project not found") });
    // A company administrator of THIS company (the same rule as every other workflow setting: they may change it).
    const company = harness(); company.join(ADA, COMPANY_A.orgId, "admin"); company.project("alpha", COMPANY_A.orgId); company.grant(ADA, "alpha", "developer");
    expect(await put(company, 0, "always")).toMatchObject({ status: 200, body: { settings: { mutationCheck: "always" } } });
    // Nothing the refused calls tried was saved.
    h.as(ADA, "s-ada");
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { mutationCheck: "always", revision: 1 } } });
  });

  it("checking less (Always to Auto, or either to Off) is the website's own act; checking more works from any client", async () => {
    const h = harness({ webApp: false }); h.join(ADA, COMPANY_A.orgId, "member"); h.project("alpha", COMPANY_A.orgId); h.grant(ADA, "alpha", "administrator");
    expect(await put(h, 0, "always")).toMatchObject({ status: 200 });
    const website = { status: 403, body: error("FORBIDDEN", ON_THE_WEBSITE_MESSAGE) };
    expect(await put(h, 1, "auto")).toEqual(website);
    expect(await put(h, 1, "off")).toEqual(website);
    expect(await h.call("GET", PATH())).toMatchObject({ body: { settings: { mutationCheck: "always", revision: 1 } } });
    const web = harness(); web.join(ADA, COMPANY_A.orgId, "member"); web.project("alpha", COMPANY_A.orgId); web.grant(ADA, "alpha", "administrator");
    expect(await put(web, 0, "off")).toMatchObject({ status: 200, body: { settings: { mutationCheck: "off" } } });
    // Off to Always is checking more: any client.
    const tool = harness({ webApp: false }); tool.join(ADA, COMPANY_A.orgId, "member"); tool.project("alpha", COMPANY_A.orgId); tool.grant(ADA, "alpha", "administrator");
    await tool.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 0, mutationCheck: "always" });
    expect(await tool.call("PUT", PATH(), { requestId: REQUEST, expectedRevision: 1, mergeMethod: "merge" })).toMatchObject({ status: 200, body: { settings: { mutationCheck: "always", mergeMethod: "merge" } } });
  });

  it("loosens() reads the setting like every other rule", () => {
    const current = { allowSelfApproval: false, mergeMethod: "squash" as const, codeReviewers: [], revision: 1 };
    expect(loosens(current, { ...current, mutationCheck: "always" })).toBe(false);
    expect(loosens(current, { ...current, mutationCheck: "off" })).toBe(true);
    expect(loosens({ ...current, mutationCheck: "always" }, current)).toBe(true);
    expect(loosens({ ...current, mutationCheck: "off" }, { ...current, mutationCheck: "always" })).toBe(false);
    expect(loosens({ ...current, mutationCheck: "off" }, current)).toBe(false);
  });
});
