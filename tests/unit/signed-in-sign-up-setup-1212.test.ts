// SIGNEDIN-SIGNUP (path b): the plan's sign-up setup. What the schema refuses (an outside address, a secret-shaped value, a command of the wrong shape), how it travels (the planner's answer tool, the plan document, the approved plan's
// dispatch), what the plan check says about it (a missing or unusable setup is a revisable finding), what the planner is told, what the decision card's drawer shows, and the fake inbox.
import { createConnection } from "node:net";
import { describe, expect, it } from "vitest";
import {
  PLAN_QUALITY_CODES, SIGN_UP_SETUP_CARD_WORDS, SIGN_UP_SETUP_TITLE, SIGNED_IN_SIGN_UP_FEATURE, SignUpSetupSchema, SignedInChecksSchema, SignedInDispatchSchema, WORKER_INVOCATION_FEATURES,
  parsePlanDocument, planBlockFromWire, planFromWire, planWireSchema, shellCommandText, shellCommandWords, signUpCommandText, signUpSetupLines, signUpSetupProblems, planDocumentMarkdown, type PlanDocument, type SignUpSetup,
} from "@agentx/contracts";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { SIGN_UP_SETUP_GUIDANCE, SIGNED_IN_CHECKS_GUIDANCE, asksForSignUpSetup, planDocumentInstructions, withoutSignUpSetupText, withoutSignedInChecksText } from "../../packages/broker/src/developer/plan-instructions.js";
import { withoutUnsupportedSignedInChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { startInbox } from "../../packages/verifier/src/executor/signed-in-inbox.js";
import { confirmationLinkFor, createSignUp, fillRoleCommand, readMailTexts } from "../../packages/verifier/src/executor/signed-in-signup.js";
import { signUpCommandsOf } from "../../packages/verifier/src/host/signed-in-sign-up-facts.js";
import { bumpForSetupChanges, gradePlanRisk, planDecidedOnCard, planDetailGroups, planFactsOf } from "../../packages/broker/src/core/decisions/plan-risk.js";
import { planDocument } from "../support/plan-documents.js";

const SET_ADMIN = { executable: "node", args: ["set-role.mjs", "{{email}}", "admin"] };
const GOOD: SignUpSetup = { roles: [
  { role: "admin", how: "form", path: "/signup", fields: [{ label: "Company", value: "Acme Test" }], confirmByEmail: true, setRole: SET_ADMIN },
  { role: "member", how: "form", path: "/signup", confirmByEmail: true },
], mail: { hostEnv: "SMTP_HOST", portEnv: "SMTP_PORT" } };
const check = (id: string, role: "admin" | "member", expect: unknown[]) => ({ id, proves: ["1"], role, route: "/orders", expect });
const CHECKS = SignedInChecksSchema.parse([
  check("sc1", "admin", [{ kind: "visible", by: { role: "button", name: "Export CSV" } }, { kind: "hidden", by: { text: "Access denied" } }]),
  check("sc2", "member", [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: { role: "button", name: "Export CSV" } }]),
]);
const withSetup = (setup: unknown): unknown => ({ ...GOOD, ...(setup as object) });
const plan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({ claims: [{ id: "1", text: 'An admin sees an "Export CSV" button on /orders' }], signedInChecks: CHECKS, ...over });

describe("what a sign-up setup may hold", () => {
  it("reads the setup the guidance describes", () => {
    expect(SignUpSetupSchema.parse(GOOD)).toEqual(GOOD);
    expect(signUpSetupProblems(GOOD, ["admin", "member"])).toEqual([]);
    expect(SignUpSetupSchema.safeParse({ roles: [{ role: "admin", how: "command", command: { executable: "node", args: ["make-user.mjs", "{{email}}", "{{password}}", "{{role}}"] } }] }).success).toBe(true);
  });

  it("refuses an outside address, in a field value, a command argument or the sign-up page", () => {
    const form = (over: object) => ({ roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false, ...over }] });
    for (const value of ["https://evil.example/x", "//evil.example", "www.evil.example", "someone@evil.example", "ftp://x"]) {
      expect(SignUpSetupSchema.safeParse(form({ fields: [{ label: "Name", value }] })).success, value).toBe(false);
      expect(SignUpSetupSchema.safeParse(form({ setRole: { executable: "node", args: ["x.js", "{{email}}", value] } })).success, value).toBe(false);
    }
    expect(SignUpSetupSchema.safeParse(form({ path: "https://evil.example/signup" })).success).toBe(false);
    expect(SignUpSetupSchema.safeParse(form({ path: "//evil.example/signup" })).success).toBe(false);
    expect(SignUpSetupSchema.safeParse(form({ path: "/signup?next=/x" })).success).toBe(false);
  });

  it("refuses a value shaped like a secret, a placeholder as a field value, and a program that reaches the network", () => {
    const form = (over: object) => ({ roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false, ...over }] });
    for (const value of ["sk-abc123def456ghi789jkl0mno", "AKIAIOSFODNN7EXAMPLE", "password=hunter2hunter2", "{{password}}"]) expect(SignUpSetupSchema.safeParse(form({ fields: [{ label: "Code", value }] })).success, value).toBe(false);
    expect(SignUpSetupSchema.safeParse(form({ setRole: { executable: "node", args: ["x.js", "{{email}}", "--token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"] } })).success).toBe(false);
    for (const executable of ["curl", "wget", "nc", "ssh"]) expect(SignUpSetupSchema.safeParse(form({ setRole: { executable, args: ["{{email}}"] } })).success, executable).toBe(false);
  });

  it("holds a command to the shape of a check's command: a plain program, plain arguments, one that names this run's account", () => {
    const form = (setRole: unknown) => ({ roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false, setRole }] });
    expect(SignUpSetupSchema.safeParse(form({ executable: "./bin/rails", args: ["runner", "User.find_by(email: \"{{email}}\").update!(role: :admin)"] })).success).toBe(true);
    for (const bad of [
      { executable: "node set-role.mjs", args: ["{{email}}"] }, { executable: "rm -rf /", args: ["{{email}}"] }, { executable: "../evil", args: ["{{email}}"] },
      { executable: "node", args: ["set-role.mjs", "admin"] }, { executable: "node", args: ["a\nb {{email}}"] }, { executable: "node", args: ["{{email}}​"] },
      { executable: "node", args: Array.from({ length: 13 }, () => "{{email}}") }, { executable: "node", args: ["{{email}}", "x".repeat(201)] }, { executable: "node", args: ["{{email}}"], timeoutSeconds: 5 },
    ]) expect(SignUpSetupSchema.safeParse(form(bad)).success, JSON.stringify(bad)).toBe(false);
  });

  it("names roles once, and the mail settings by name only, as a host with its port or one URL", () => {
    expect(SignUpSetupSchema.safeParse({ roles: [GOOD.roles[0], GOOD.roles[0]] }).success).toBe(false);
    expect(SignUpSetupSchema.safeParse(withSetup({ mail: { urlEnv: "SMTP_URL" } })).success).toBe(true);
    for (const mail of [{}, { hostEnv: "SMTP_HOST" }, { portEnv: "SMTP_PORT" }, { hostEnv: "SMTP_HOST", urlEnv: "SMTP_URL" }, { hostEnv: "PATH", portEnv: "SMTP_PORT" }, { hostEnv: "smtp.example.com", portEnv: "P" }, { hostEnv: "A", portEnv: "A" }]) {
      expect(SignUpSetupSchema.safeParse(withSetup({ mail })).success, JSON.stringify(mail)).toBe(false);
    }
  });

  it("says what a setup cannot do, as fixed codes", () => {
    expect(signUpSetupProblems(undefined, ["admin", "member"])).toEqual(["role_missing"]);
    expect(signUpSetupProblems({ roles: [GOOD.roles[1]!], mail: GOOD.mail }, ["admin", "member"])).toEqual(["role_missing"]);
    const same: SignUpSetup = { roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false }, { role: "member", how: "form", path: "/signup", confirmByEmail: false }] };
    expect(signUpSetupProblems(same, ["admin", "member"])).toEqual(["roles_not_told_apart"]);
    expect(signUpSetupProblems({ roles: GOOD.roles }, ["admin", "member"])).toEqual(["mail_missing"]);
    expect(signUpSetupProblems({ ...same, mail: GOOD.mail }, ["admin", "member"])).toEqual(["roles_not_told_apart", "mail_unused"]);
  });

  it("shows each role in fixed words around the planner's own short text, with no address and no value of the run", () => {
    const lines = signUpSetupLines(GOOD);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("Test admin: signs up on `/signup` with Company \"Acme Test\", confirmed through the fake inbox");
    expect(lines[0]).toContain("node set-role.mjs '{{email}}' admin");
    expect(lines[1]).toContain("keeping the app's default role");
    expect(lines[2]).toContain("`SMTP_HOST` and `SMTP_PORT`");
    expect(signUpCommandText(SET_ADMIN)).toBe("node set-role.mjs '{{email}}' admin");
  });
});

describe("how the setup travels: the planner's answer, the plan, the approved plan's dispatch", () => {
  const wire = (setup: unknown, extra: object = {}) => ({
    title: "Export", why: [{ text: "Admins want it", author: "owner" }], claims: [{ id: "1", text: "An admin sees the Export CSV button on /orders" }], notChanging: ["None"], risks: ["None"], decisions: [],
    signedInChecks: [
      { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", role: "button", name: "Export CSV" }, { kind: "hidden", text: "Access denied" }] },
      { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", role: "heading", name: "Orders" }, { kind: "hidden", role: "button", name: "Export CSV" }] },
    ], signUpSetup: setup, ...extra,
  });
  const wireSetup = {
    roles: [
      { role: "admin", how: "form", path: "/signup", fields: [{ label: "Company", value: "Acme Test" }], confirmByEmail: true, setRole: SET_ADMIN },
      { role: "member", how: "form", path: "/signup" },
    ],
    mail: { hostEnv: "SMTP_HOST", portEnv: "SMTP_PORT" },
  };

  it("the answer tool carries signUpSetup into the document (a form that does not say it confirms by mail does not)", () => {
    expect(planWireSchema("plan").safeParse(wire(wireSetup)).success).toBe(true);
    const result = parsePlanDocument(planBlockFromWire(wire(wireSetup)), { kind: "plan", repositoryPaths: [] });
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.plan.signUpSetup?.roles[0]).toMatchObject({ role: "admin", how: "form", confirmByEmail: true });
    expect(result.plan.signUpSetup?.roles[1]).toMatchObject({ role: "member", how: "form", confirmByEmail: false });
    expect(planFromWire(wire(wireSetup))["signUpSetup"]).toBeDefined();
  });

  it("the plan refuses a setup with an outside address or a secret, in the planner's own words for its one format retry", () => {
    const bad = { ...wireSetup, roles: [{ ...wireSetup.roles[0], fields: [{ label: "Site", value: "https://evil.example" }] }, wireSetup.roles[1]] };
    const result = parsePlanDocument(planBlockFromWire(wire(bad)), { kind: "plan", repositoryPaths: [] });
    expect(result.ok).toBe(false);
    const secret = { ...wireSetup, roles: [{ ...wireSetup.roles[0], fields: [{ label: "Key", value: "sk-abc123def456ghi789jkl0mno" }] }, wireSetup.roles[1]] };
    expect(parsePlanDocument(planBlockFromWire(wire(secret)), { kind: "plan", repositoryPaths: [] }).ok).toBe(false);
  });

  it("the setup belongs with signed-in checks and with the coding plan only, and names only roles the checks use", () => {
    const without = { ...wire(wireSetup), signedInChecks: undefined };
    expect(parsePlanDocument(planBlockFromWire(without), { kind: "plan", repositoryPaths: [] }).ok).toBe(false);
    const memberOnly = { ...wire(wireSetup), signedInChecks: (wire(wireSetup).signedInChecks).slice(1) };
    const result = parsePlanDocument(planBlockFromWire(memberOnly), { kind: "plan", repositoryPaths: [] });
    expect(result.ok).toBe(false);
    const design = parsePlanDocument(planBlockFromWire(wire(wireSetup)), { kind: "design", repositoryPaths: [] });
    expect(design.ok).toBe(false);
  });

  it("the plan's Markdown copy (the card, the reviewers and the coding agent read it) shows the setup and what approving does", () => {
    const markdown = planDocumentMarkdown(plan({ signUpSetup: GOOD }), { kind: "plan", version: 1, sha256: "a".repeat(64) });
    expect(markdown).toContain(`## ${SIGN_UP_SETUP_TITLE}`);
    expect(markdown).toContain("Test admin: signs up on `/signup`");
    expect(markdown).toContain(SIGN_UP_SETUP_CARD_WORDS);
    expect(planDocumentMarkdown(plan(), { kind: "plan", version: 1, sha256: "a".repeat(64) })).not.toContain(SIGN_UP_SETUP_TITLE);
  });

  it("the dispatch carries the setup of the approved plan, strictly; a worker without the feature is sent the checks without it", () => {
    const dispatch = {
      schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: "x" }],
      app: { start: "node server.js", port: 4317, health: "/", pages: [], services: [], env: [] },
      auth: { library: "custom", stack: "node", sessionKind: "memory", env: [], signUp: true, repoLogin: [], confirmed: false }, signUp: GOOD,
    };
    expect(SignedInDispatchSchema.parse(dispatch).signUp).toEqual(GOOD);
    expect(SignedInDispatchSchema.safeParse({ ...dispatch, signUp: { ...GOOD, extra: 1 } }).success).toBe(false);
    expect(SignedInDispatchSchema.safeParse({ ...dispatch, signUp: { roles: [{ role: "admin", how: "form", path: "https://evil.example", confirmByEmail: false }] } }).success).toBe(false);
    expect(WORKER_INVOCATION_FEATURES).toContain(SIGNED_IN_SIGN_UP_FEATURE);
    const logged: string[] = [];
    const sent = { browserEvidenceSignedIn: { ...dispatch } } as Record<string, unknown>;
    withoutUnsupportedSignedInChecks(sent, ["task.browserEvidenceSignedIn.v1"], (entry) => logged.push(entry.event));
    expect(sent["browserEvidenceSignedIn"]).not.toHaveProperty("signUp");
    expect(sent["browserEvidenceSignedIn"]).toHaveProperty("checks");
    expect(logged).toEqual(["browser_evidence_sign_up_setup_dropped_unsupported_worker"]);
    const kept = { browserEvidenceSignedIn: { ...dispatch } } as Record<string, unknown>;
    withoutUnsupportedSignedInChecks(kept, ["task.browserEvidenceSignedIn.v1", SIGNED_IN_SIGN_UP_FEATURE], () => undefined);
    expect(kept["browserEvidenceSignedIn"]).toHaveProperty("signUp");
  });
});

describe("approval: a plan with a sign-up setup is decided on the card, one level riskier, never skipped as small", () => {
  const claims = [{ id: "1", text: "Retry in src/retry/backoff.ts." }, { id: "2", text: "A retry is never charged twice." }];
  const proved = { proposed: [{ id: "unit", label: "Unit tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], proves: { unit: ["1", "2"] } };
  const structured = (document: PlanDocument) => ({ format: "structured" as const, artifact: {} as never, plan: document, markdown: "Retry in src/retry/backoff.ts." });
  const low = (over: Partial<PlanDocument> = {}) => planDocument({ claims, checks: proved, signedInChecks: CHECKS, ...over });
  const workflow = {} as never;

  it("the plan's facts, the gate's tier and the chat rule all read it, and a plan without one is exactly what it was", () => {
    expect(planFactsOf(structured(low())).setupChange).toBeUndefined();
    expect(planFactsOf(structured(low({ signUpSetup: GOOD }))).setupChange).toBe(true);
    expect(gradePlanRisk({ loaded: structured(low()), workflow })).toBe("low");
    expect(gradePlanRisk({ loaded: structured(low({ signUpSetup: GOOD })), workflow })).toBe("medium");
    expect(planDecidedOnCard(structured(low()), workflow, undefined)).toBeUndefined();
    expect(planDecidedOnCard(structured(low({ signUpSetup: GOOD })), workflow, undefined)).toBe("medium");
    expect(bumpForSetupChanges("medium", true)).toBe("high");
  });

  it("the card's drawer shows the setup role by role, with what approving does, and nothing for a plan without one", () => {
    expect(planDetailGroups(structured(low()))).toEqual([]);
    const [group] = planDetailGroups(structured(low({ signUpSetup: GOOD })));
    expect(group?.title).toBe(SIGN_UP_SETUP_TITLE);
    expect(group?.lines).toEqual([...signUpSetupLines(GOOD), SIGN_UP_SETUP_CARD_WORDS]);
    expect(planDetailGroups({ format: "markdown", artifact: {} as never, markdown: "x" })).toEqual([]);
  });

  it("is not skipped as a small plan, because of the setup alone", async () => {
    const { smallPlanRoute } = await import("../../packages/broker/src/core/task-flow/stage-selection.js");
    const { WorkflowSnapshotSchema, createWorkflowSnapshot } = await import("@agentx/contracts");
    const submitted = WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: "2026-11-13T12:00:00.000Z", definitionVersion: "1.1.0" }),
      stage: "PLAN_REVIEW", state: "WAITING", path: "QUICK",
    });
    const input = (document: PlanDocument) => ({ submitted, plan: document, requestText: "Fix the typo in docs/guide/intro.md", noChangeNeeded: false, at: "2026-11-13T12:00:00.000Z", planText: "Fix docs/guide/intro.md", costHighUsd: 1 });
    const small = planDocument({ claims: [{ id: "1", text: "Fix the typo in docs/guide/intro.md." }] });
    expect(smallPlanRoute(input(small))?.skipped.length ?? 0).toBeGreaterThan(0);
    expect(smallPlanRoute(input({ ...small, signedInChecks: CHECKS, signUpSetup: GOOD }))).toBeUndefined();
  });
});

describe("the plan check", () => {
  const find = (document: PlanDocument, code: string, signUp = true) => planQualityFindings(document, { kind: "plan", needs: { appStarts: true, signUp } }).find((finding) => finding.code === code);

  it("flags a plan with signed-in checks and no setup for an app that signs in through its sign-up form, and the planner revises once", () => {
    const found = find(plan(), "sign-up-setup-missing");
    expect(found).toMatchObject({ code: "sign-up-setup-missing", kinds: ["admin", "member"], revisable: true });
    expect(found?.plannerLine).toContain("signUpSetup");
    expect(autoRevisableFindings(found === undefined ? [] : [found], true)).toHaveLength(1);
    // An older planner (not asked for the new members) is not sent back for something it cannot write.
    expect(autoRevisableFindings(found === undefined ? [] : [found], false)).toHaveLength(0);
    expect(PLAN_QUALITY_CODES).toContain("sign-up-setup-invalid");
  });

  it("names only the role that has no setup", () => {
    expect(find(plan({ signUpSetup: { roles: [GOOD.roles[0]!], mail: GOOD.mail } }), "sign-up-setup-missing")).toMatchObject({ kinds: ["member"] });
  });

  it("flags a setup that cannot tell the roles apart, or that asks for mail with no mail settings", () => {
    const same: SignUpSetup = { roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false }, { role: "member", how: "form", path: "/signup", confirmByEmail: false }] };
    expect(find(plan({ signUpSetup: same }), "sign-up-setup-invalid")).toMatchObject({ kinds: ["roles_not_told_apart"], revisable: true });
    expect(find(plan({ signUpSetup: { roles: GOOD.roles } }), "sign-up-setup-invalid")).toMatchObject({ kinds: ["mail_missing"] });
    expect(find(plan({ signUpSetup: same }), "sign-up-setup-invalid")?.ownerSentence).toContain("would be the same person");
  });

  it("is quiet for a good setup, for an app that is not asked (no sign-up form), and for a plan with no signed-in checks", () => {
    expect(planQualityFindings(plan({ signUpSetup: GOOD }), { kind: "plan", needs: { appStarts: true, signUp: true } }).filter((finding) => finding.code.startsWith("sign-up-setup"))).toEqual([]);
    expect(find(plan(), "sign-up-setup-missing", false)).toBeUndefined();
    expect(planQualityFindings(plan({ signedInChecks: undefined }), { kind: "plan", needs: { appStarts: true, signUp: true } }).filter((finding) => finding.code.startsWith("sign-up-setup"))).toEqual([]);
  });
});

describe("what the planner is told", () => {
  const prompt = (signUpSetup: boolean) => planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signedInChecks: true, signUpSetup });

  it("is asked for the setup only for an app whose sign-in is its sign-up form, with the signed-in guidance", () => {
    expect(prompt(true)).toContain(SIGN_UP_SETUP_GUIDANCE);
    expect(asksForSignUpSetup(prompt(true))).toBe(true);
    expect(asksForSignUpSetup(prompt(false))).toBe(false);
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signUpSetup: true })).not.toContain(SIGN_UP_SETUP_GUIDANCE);
  });

  it("says what the setup may and may not hold, in the words the schema enforces", () => {
    for (const word of ["signUpSetup", "{{email}}", "{{password}}", "confirmByEmail", "setRole", "hostEnv", "never write a real email", "no shell", "approves this setup with the plan"]) expect(SIGN_UP_SETUP_GUIDANCE).toContain(word);
  });

  it("delivery takes the sign-up guidance out for a worker without the feature and keeps the signed-in guidance, and takes both out for a worker with no signed-in runner", () => {
    const full = prompt(true);
    const stripped = withoutSignUpSetupText(full);
    expect(asksForSignUpSetup(stripped)).toBe(false);
    expect(stripped).toContain(SIGNED_IN_CHECKS_GUIDANCE);
    expect(withoutSignedInChecksText(full)).not.toContain("signUpSetup");
    expect(withoutSignedInChecksText(full)).not.toContain(SIGNED_IN_CHECKS_GUIDANCE);
  });
});

describe("the facts path b runs on", () => {
  it("are the one-line commands (placeholders unfilled), the forms and the mail settings of the roles the unit uses", () => {
    const facts = signUpCommandsOf({ roles: [{ role: "admin", how: "command", command: { executable: "node", args: ["make-user.mjs", "{{email}}", "{{password}}", "{{role}}"] } }, GOOD.roles[1]!], mail: GOOD.mail }, ["admin", "member"]);
    expect(facts?.commands.createCommands).toEqual({ admin: "node make-user.mjs '{{email}}' '{{password}}' '{{role}}'" });
    expect(facts?.forms).toEqual({ member: { path: "/signup", fields: [], confirmByEmail: true } });
    expect(facts?.mailEnv).toEqual(GOOD.mail);
    expect(signUpCommandsOf(GOOD, ["admin", "member"])?.commands.roleCommands).toEqual({ admin: "node set-role.mjs '{{email}}' admin" });
    // A setup that cannot serve the roles is no facts at all.
    expect(signUpCommandsOf(undefined, ["admin"])).toBeUndefined();
    expect(signUpCommandsOf({ roles: [GOOD.roles[1]!], mail: GOOD.mail }, ["admin", "member"])).toBeUndefined();
  });

  it("fill a role command with the run's own values, and never one that already holds them", () => {
    const account = { email: "rovara-admin-ab12cd@example.test", password: "p".repeat(32) };
    expect(fillRoleCommand("node make-user.mjs '{{email}}' '{{password}}' '{{role}}'", account, "admin")).toBe(`node make-user.mjs '${account.email}' '${account.password}' 'admin'`);
    expect(fillRoleCommand(`node make-user.mjs '${account.email}' '{{email}}'`, account, "admin")).toBeUndefined();
    expect(fillRoleCommand(`node make-user.mjs '{{email}}' '${account.password}'`, account, "admin")).toBeUndefined();
  });

  it("never fill a password a quoted argument could end on", () => {
    expect(fillRoleCommand("node make-user.mjs '{{email}}' '{{password}}'", { email: "rovara-admin-ab12cd@example.test", password: `${"p".repeat(20)}' ; id '` }, "admin")).toBeUndefined();
  });

  it("read a command line back into its program and arguments with no shell, and refuse any line a shell would do more with", () => {
    const tricky = ["a b", "it's", "$(id)", "`id`", "; rm -rf /", "&& curl x", "> /tmp/x", "", "{{email}}"];
    expect(shellCommandWords(shellCommandText({ executable: "node", args: tricky }))).toEqual({ executable: "node", args: tricky });
    expect(shellCommandWords("node set-role.mjs 'rovara-admin@example.test' admin")).toEqual({ executable: "node", args: ["set-role.mjs", "rovara-admin@example.test", "admin"] });
    for (const line of ["node x; id", "node x && id", "node $(id)", "node `id`", "node x > y", "node \"x\"", "node 'x", "node  x", "node x ", "", "node x\nid", "node x|id"]) expect(shellCommandWords(line)).toBeUndefined();
  });

  it("run only through the sandbox's runner, the form never when a command makes the account, and the record keeps the text unfilled", async () => {
    const ran: string[] = [];
    const account = { email: "rovara-admin-ab12cd@example.test", password: "q".repeat(32) };
    const role = { profileId: "admin", roleRef: "admin", tenantRef: "rovara" };
    const signUp = createSignUp({ createCommands: { admin: "node make-user.mjs '{{email}}' '{{password}}' 'admin'" }, runCommand: async (command) => { ran.push(command); return { exitCode: 0 }; } });
    expect(signUp.parts.plan(role, account)).toEqual({ ok: true, form: false, confirm: false });
    expect(await signUp.parts.before(role, account)).toBe(true);
    expect(await signUp.parts.after(role, account, false)).toBe(true);
    expect(ran).toEqual([`node make-user.mjs '${account.email}' '${account.password}' 'admin'`]);
    expect(signUp.record.entries()).toEqual([{ profileId: "admin", roleRef: "admin", mail: "none", confirmed: false, roleCommand: { text: "node make-user.mjs '{{email}}' '{{password}}' 'admin'", exitCode: 0 } }]);
    // Without a sandbox runner nothing can be done; with both ways for one role, neither is.
    expect(createSignUp({ createCommands: { admin: "node x '{{email}}'" } }).parts.plan(role, account)).toEqual({ ok: false });
    expect(createSignUp({ createCommands: { admin: "node x '{{email}}'" }, roleCommands: { admin: "node y '{{email}}'" }, runCommand: async () => ({ exitCode: 0 }) }).parts.plan(role, account)).toEqual({ ok: false });
    // A command that fails is a role that is not set.
    const failing = createSignUp({ createCommands: { admin: "node x '{{email}}'" }, runCommand: async () => ({ exitCode: 3 }) });
    expect(await failing.parts.before(role, account)).toBe(false);
    expect(failing.record.entries()).toHaveLength(1);
  });
});

const smtp = (port: number, to: string, body: string): Promise<string> => new Promise((resolve, reject) => {
  const socket = createConnection({ host: "127.0.0.1", port });
  const script = ["EHLO test", "MAIL FROM:<a@app.test>", `RCPT TO:<${to}>`, "DATA", `${body}\r\n.`, "QUIT"];
  let seen = "";
  socket.setEncoding("utf8");
  socket.on("error", reject);
  socket.on("close", () => resolve(seen));
  socket.on("data", (chunk: string) => { seen += chunk; const next = script.shift(); if (next !== undefined) socket.write(`${next}\r\n`); });
});

describe("the fake inbox", () => {
  it("keeps what an app sends to any address and gives it back by address, newest first, through the read API the mail source reads", async () => {
    const inbox = await startInbox({ smtpPort: 0, httpPort: 0 });
    try {
      const confirm = (token: string) => `To: a@example.test\r\nSubject: Confirm\r\n\r\nConfirm your account: http://localhost:3000/confirm?token=${token}`;
      await smtp(inbox.smtpPort, "a@example.test", confirm("first0000first0000"));
      await smtp(inbox.smtpPort, "b@example.test", "To: b@example.test\r\n\r\nhello");
      await smtp(inbox.smtpPort, "a@example.test", confirm("second000second000"));
      const texts = await readMailTexts({ kind: "mailpit", baseUrl: `http://127.0.0.1:${String(inbox.httpPort)}` }, "a@example.test");
      expect(texts).toHaveLength(2);
      expect(confirmationLinkFor(texts, "a@example.test", "http://127.0.0.1:4317")).toBe("http://127.0.0.1:4317/confirm?token=second000second000");
      expect(await readMailTexts({ kind: "mailpit", baseUrl: `http://127.0.0.1:${String(inbox.httpPort)}` }, "nobody@example.test")).toEqual([]);
      expect(inbox.mails()).toHaveLength(3);
    } finally { await inbox.close(); }
  });

  it("accepts a login without checking it, relays nothing, and answers only reads", async () => {
    const inbox = await startInbox({ smtpPort: 0, httpPort: 0 });
    try {
      const seen = await new Promise<string>((resolve) => {
        const socket = createConnection({ host: "127.0.0.1", port: inbox.smtpPort });
        const script = ["EHLO t", "AUTH PLAIN AHVzZXIAcGFzcw==", "AUTH LOGIN", "dXNlcg==", "cGFzcw==", "VRFY x", "QUIT"];
        let out = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => { out += chunk; const next = script.shift(); if (next !== undefined) socket.write(`${next}\r\n`); });
        socket.on("close", () => resolve(out));
      });
      expect(seen).toContain("250-AUTH PLAIN LOGIN");
      expect(seen.match(/235 ok/gu)).toHaveLength(2);
      expect(seen).toContain("502 not supported");
      const post = await fetch(`http://127.0.0.1:${String(inbox.httpPort)}/api/v1/search?query=to:a@b.test`, { method: "POST" });
      expect(post.status).toBe(405);
    } finally { await inbox.close(); }
  });

  it("keeps a bounded amount: a mail over the size limit is refused, and only the last hundred stay", async () => {
    const inbox = await startInbox({ smtpPort: 0, httpPort: 0 });
    try {
      const big = await smtp(inbox.smtpPort, "a@example.test", `To: a@example.test\r\n\r\n${"x".repeat(300 * 1024).replace(/(.{900})/gu, "$1\r\n")}`);
      expect(big).toContain("552 too large");
      expect(inbox.mails()).toHaveLength(0);
    } finally { await inbox.close(); }
  });
});
