// R3R: one STEP of a signed-in run, in a container of the executor image (the same image, seccomp profile, limits and shared network namespace as rung 2's capture program, `browser-evidence-entry.ts`).
//
// The worker starts the app in the TASK SANDBOX through its own runners and then starts this program with `--network container:<sandbox>`, so the two share ONE network namespace and nothing else. A step is one role on one side:
// wait for the app, sign the role in (path a: the app's own form with the run's seeded account; path c: a cookie Rovara minted in the sandbox and handed over), read the role's two assertions by rung 2's own guards (the driver is
// `createChromiumSignedInDriver`, unchanged), and print LINES: the sign-in's state, the values the sign-in issued (for the worker's register), one verdict per assertion, and the count of requests the browser was refused.
//
// BV6: a step may also carry the role's signed-in MEASURE assertions (`measures`, `signed-in-measure.ts`): after the page checks, the driver runs each one's typed steps signed in and reads it (`measure`), and the step prints one
// `measure` line per assertion: the side (numbers, booleans and enums only, BV1's `PageMeasureSide`), the screen size it was read at, the change's canary, and the policy it was measured under. The base side's first reads may
// ride in the plan (`measureBase`, numbers only) so the change's canary plants the old value first.
// What it never does: start an app, write a file, print a page's words, an account or an error message. Every line is checked against its schema here and again by the worker (`parseSignedInStepOutput`), so a program that answers
// oddly can only make a role "couldn't check". The account (and a minted cookie) come in ONE environment variable, read once and removed at once, never in an argument.
import { z } from "zod";
import type { Browser } from "playwright-core";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_CANARY_RESULTS, PageMeasureSideSchema, PageMeasuredValueSchema, PageViewportSizeSchema, SIGNED_IN_ASSERTION_RESULTS, SIGNED_IN_MEASURE_ASSERTION_ID, SIGNED_IN_STEP_MEASURES_MAX,
  SignedInMeasureAssertionSchema, SignedInPageAssertionSchema, SignedInRecipeSchema, pageViewportSizeOf, type PageMeasurePolicy, type PageMeasuredValue, type SignedInAssertionResult, type SignedInMeasureRead, type SignedInPageAssertion,
} from "@agentx/contracts";
import { createProviderBridge } from "../hosted-auth/provider-bridge.js";
import { createEgressGuard } from "./signed-in-egress.js";
import { createSignUp, type MailSource } from "./signed-in-signup.js";
import { createChromiumSignedInDriver } from "./signed-in-chromium.js";
import { loadStorageState } from "./signed-in-repo-login.js";
import type { SignedInIssuedValue } from "./signed-in-secrets.js";

/** Where the executor image keeps the program (the image copies `packages/verifier/dist`, as for the capture program). */
export const SIGNED_IN_STEP_ENTRY = "/opt/agentx/packages/verifier/dist/executor/signed-in-entry.js";
/** The one environment variable that carries the role's account (and a minted cookie): named in the docker arguments, valued in the docker CLI's own environment. */
export const SIGNED_IN_STEP_SECRET_ENV = "ROVARA_SIGNED_IN_STEP_SECRET";
/** The most a step may print: a few lines of verdicts and the values one sign-in issued. */
export const SIGNED_IN_STEP_OUTPUT_MAX_BYTES = 128 * 1024;
export const SIGNED_IN_STEP_ASSERTIONS_MAX = 8;
/** The session paths a step can run. Path b (sign-up) is two steps of one role (`signUp.stage`): the account is made in the browser, the worker runs the role's command in the sandbox between them, and the account then signs in through the app's form. */
export const SIGNED_IN_STEP_PATHS = ["a", "b", "c"] as const;

export const SignedInStepPlanSchema = z.object({
  schemaVersion: z.literal("signed-in-step/v1"),
  side: z.enum(["base", "candidate"]),
  port: z.number().int().min(1_024).max(65_535),
  readyPath: z.string().regex(/^\/[\x21-\x7e]{0,255}$/u),
  path: z.enum(SIGNED_IN_STEP_PATHS),
  recipe: SignedInRecipeSchema,
  roleProfileId: z.string().min(1).max(120),
  /** The role's page checks. May be empty only when the step carries measure assertions. */
  assertions: z.array(SignedInPageAssertionSchema).max(SIGNED_IN_STEP_ASSERTIONS_MAX),
  /** BV6: the role's signed-in measure assertions, read after the page checks (typed steps after the sign-in, then the reads). An executor built before BV6 refuses the field (strict), which reads as "couldn't check". */
  measures: z.array(SignedInMeasureAssertionSchema).min(1).max(SIGNED_IN_STEP_MEASURES_MAX).optional(),
  /** BV6, the change's side only: the base side's first read of each measure assertion, so the canary plants the old value first. Numbers and enums only. */
  measureBase: z.array(z.object({ id: z.string().regex(SIGNED_IN_MEASURE_ASSERTION_ID), read: PageMeasuredValueSchema }).strict()).max(SIGNED_IN_STEP_MEASURES_MAX).optional(),
  /** The step's own time, in ms: the program ends itself a little after it. */
  runMs: z.number().int().min(1_000).max(300_000),
  /**
   * An app that signs in through a hosted provider: Rovara's stand-in runs beside it on the sandbox's loopback (`target`), and the browser may load the app's origin and these named origins, which the step answers from the stand-in
   * itself (the provider bridge). Nothing else is reachable, and a real provider's host the page asks for is refused and printed as a name.
   */
  /**
   * Path b (the plan's sign-up setup): `sign_up` makes the role's account through the app's own sign-up form (and follows the confirmation mail of the fake inbox, when `mail` is given) and ends; `sign_in` signs the account in through
   * the app's form and reads the assertions, as path a does. The worker runs the role's command between the two, in the sandbox. A role whose account a command makes has only the second.
   */
  signUp: z.object({
    stage: z.enum(["sign_up", "sign_in"]),
    paths: z.array(z.string().regex(/^\/[\x21-\x7e]{0,127}$/u)).min(1).max(1),
    fields: z.array(z.object({ label: z.string().min(1).max(60), value: z.string().min(1).max(80) }).strict()).max(4),
    /** The fake inbox's read API on the sandbox's loopback. Absent: the sign-up sends no confirmation mail. */
    mail: z.object({ baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{4,5}$/u) }).strict().optional(),
  }).strict().optional(),
  standIn: z.object({
    target: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{4,5}$/u),
    origins: z.array(z.string().regex(/^https?:\/\/[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/u)).min(1).max(16),
  }).strict().optional(),
}).strict().superRefine((plan, context) => {
  if (plan.recipe.sessionPath !== plan.path) context.addIssue({ code: "custom", path: ["path"], message: "the step's path is the recipe's path" });
  if (!plan.recipe.roles.some((role) => role.profileId === plan.roleProfileId)) context.addIssue({ code: "custom", path: ["roleProfileId"], message: "a role of the recipe" });
  if ((plan.path === "b") !== (plan.signUp !== undefined)) context.addIssue({ code: "custom", path: ["signUp"], message: "path b has a sign-up part, and no other path does" });
  if (plan.assertions.length === 0 && plan.measures === undefined) context.addIssue({ code: "custom", path: ["assertions"], message: "a step reads at least one assertion" });
  const measureIds = (plan.measures ?? []).map((measure) => measure.id);
  if (new Set([...measureIds, ...plan.assertions.map((assertion) => assertion.id)]).size !== measureIds.length + plan.assertions.length) context.addIssue({ code: "custom", path: ["measures"], message: "each assertion id once" });
  if ((plan.measureBase ?? []).some((entry) => !measureIds.includes(entry.id))) context.addIssue({ code: "custom", path: ["measureBase"], message: "a base read of a measure assertion of this step" });
  if (plan.measureBase !== undefined && plan.side !== "candidate") context.addIssue({ code: "custom", path: ["measureBase"], message: "only the change's side plants the base's reads" });
});
export type SignedInStepPlan = z.infer<typeof SignedInStepPlanSchema>;

/** The most a saved browser state may hold to ride in the step's one variable (the whole secret is read back from at most 32 KB of base64url). A larger one is a login that did not work. */
export const STORAGE_STATE_MAX_CHARS = 16_000;

export const SignedInStepSecretSchema = z.object({
  account: z.object({ email: z.string().min(3).max(256).regex(/^[^\s@]+@[^\s@]+$/u), password: z.string().min(16).max(256) }).strict(),
  /** Path c: the cookie Rovara minted in the sandbox for this role (the program sets it; it makes none). */
  minted: z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u), value: z.string().min(8).max(8_192) }).strict().optional(),
  /** Path a through the repo's own login: the credential its seed holds, typed into the app's form instead of the run's account (the worker told it to the register first). */
  login: z.object({ email: z.string().min(3).max(256).regex(/^[^\s@]+@[^\s@]+$/u), password: z.string().min(1).max(256) }).strict().optional(),
  /** Path a through the repo's own login: the browser state its Playwright setup saved, loaded into the role's context (the worker read it from the checkout and told its values to the register first). */
  storageState: z.string().min(2).max(STORAGE_STATE_MAX_CHARS).optional(),
  /** Path c of a hosted provider: the session the stand-in made for this role (the program sets it; it makes none). */
  standInSession: z.object({
    cookies: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u), value: z.string().min(1).max(8_192), path: z.literal("/"), httpOnly: z.boolean(), secure: z.literal(false), sameSite: z.literal("Lax") }).strict()).max(16),
    localStorage: z.array(z.object({ name: z.string().min(1).max(256), value: z.string().max(8_192) }).strict()).max(16),
  }).strict().optional(),
}).strict();
export type SignedInStepSecret = z.infer<typeof SignedInStepSecretSchema>;

const IssuedLine = z.discriminatedUnion("kind", [
  z.object({ t: z.literal("issued"), kind: z.literal("cookie"), name: z.string().max(256), value: z.string().max(8_192), httpOnly: z.boolean(), minted: z.boolean() }).strict(),
  z.object({ t: z.literal("issued"), kind: z.literal("storage"), name: z.string().max(256), value: z.string().max(8_192) }).strict(),
]);
export const SignedInStepLineSchema = z.union([
  z.object({ t: z.literal("signin"), status: z.enum(["ok", "failed", "unavailable", "app_did_not_start", "time_limit"]) }).strict(),
  IssuedLine,
  z.object({ t: z.literal("verdict"), id: z.string().max(64), result: z.enum(SIGNED_IN_ASSERTION_RESULTS) }).strict(),
  z.object({ t: z.literal("blocked"), count: z.number().int().min(0).max(1_000_000) }).strict(),
  /** The host names of real provider services the page asked for (refused): names only, never a URL. */
  z.object({ t: z.literal("contact"), hosts: z.array(z.string().max(253)).max(64) }).strict(),
  /** BV6: one signed-in measure assertion's side, the screen size it was read at, the change's canary, and the policy it was measured under. */
  z.object({ t: z.literal("measure"), id: z.string().regex(SIGNED_IN_MEASURE_ASSERTION_ID), policyId: z.string().min(1).max(64), viewport: PageViewportSizeSchema, side: PageMeasureSideSchema, canary: z.enum(PAGE_MEASURE_CANARY_RESULTS).optional() }).strict(),
]);
export type SignedInStepLine = z.infer<typeof SignedInStepLineSchema>;

export const encodeSignedInStepPlan = (plan: SignedInStepPlan): string => Buffer.from(JSON.stringify(SignedInStepPlanSchema.parse(plan)), "utf8").toString("base64url");
export function decodeSignedInStepPlan(text: string | undefined): SignedInStepPlan | undefined {
  if (text === undefined || !/^[A-Za-z0-9_-]{1,65536}$/u.test(text)) return undefined;
  try { const parsed = SignedInStepPlanSchema.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8"))); return parsed.success ? parsed.data : undefined; } catch { return undefined; }
}
export const encodeSignedInStepSecret = (secret: SignedInStepSecret): string => Buffer.from(JSON.stringify(SignedInStepSecretSchema.parse(secret)), "utf8").toString("base64url");
export function decodeSignedInStepSecret(text: string | undefined): SignedInStepSecret | undefined {
  if (text === undefined || !/^[A-Za-z0-9_-]{1,32768}$/u.test(text)) return undefined;
  try { const parsed = SignedInStepSecretSchema.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8"))); return parsed.success ? parsed.data : undefined; } catch { return undefined; }
}

export type SignedInStepDeps = Readonly<{
  browser: Browser;
  /** The strictness knobs of measure checks; the proposed default when absent (the policy's id is printed on every measure line). */
  measurePolicy?: PageMeasurePolicy;
  /** The pinned axe-core's source (the program reads it from the image), for measure checks. */
  axeSource?: () => Promise<string | undefined>;
  /** Waits until the app answers on the shared loopback, for at most `timeoutMs`. */
  waitReady(input: { port: number; readyPath: string; timeoutMs: number }): Promise<"ready" | "app_did_not_start" | "time_limit">;
  now?: () => number;
}>;

/** The hosted-provider side of a step: the bridge to the stand-in on the sandbox's loopback, the session it made for the role (path c), and the real hosts the page asked for. Undefined for an app with no stand-in. */
function hostedOf(plan: SignedInStepPlan, secret: SignedInStepSecret): { driver: NonNullable<Parameters<typeof createChromiumSignedInDriver>[0]["hosted"]> } | undefined {
  if (plan.standIn === undefined) return undefined;
  const { target, origins } = plan.standIn;
  const browserBridge = createProviderBridge({ origins: origins.map((origin) => ({ origin, target: () => target })) });
  const session = secret.standInSession;
  return { driver: {
    browserBridge,
    mintSignIn: () => (session === undefined ? null : { cookies: session.cookies, localStorage: session.localStorage }),
    observations: () => ({ providerContact: browserBridge.blockedProviderHosts(), unservedPaths: 0 }),
  } };
}

const issuedLine = (value: SignedInIssuedValue): SignedInStepLine => (value.kind === "cookie"
  ? { t: "issued", kind: "cookie", name: value.name, value: value.value, httpOnly: value.httpOnly, minted: value.minted }
  : { t: "issued", kind: "storage", name: value.name, value: value.value });

type StepDriver = ReturnType<typeof createChromiumSignedInDriver>;
type StepSession = Parameters<StepDriver["evaluate"]>[0];

/** One verdict line per assertion. A verdict after the step's own time is no verdict ("not_run": the worker reads it as "could not check", never a pass). */
async function verdictLines(driver: StepDriver, session: StepSession, assertions: readonly SignedInPageAssertion[], deadline: number, now: () => number): Promise<SignedInStepLine[]> {
  const lines: SignedInStepLine[] = [];
  for (const assertion of assertions) {
    let result: SignedInAssertionResult = "not_run";
    if (now() < deadline) { try { result = await driver.evaluate(session, assertion, assertions); } catch { result = "not_run"; } }
    lines.push({ t: "verdict", id: assertion.id, result });
  }
  return lines;
}

/** BV6: one measure line per measure assertion of the plan, read signed in after the page checks. One that no read reached (the time ran out, the driver threw) is "couldn't check" (`out_of_time`), never a pass or a failure. */
async function measureLines(driver: StepDriver, session: StepSession, plan: SignedInStepPlan, policy: PageMeasurePolicy, deadline: number): Promise<SignedInStepLine[]> {
  const measures = plan.measures ?? [];
  if (measures.length === 0) return [];
  const base = new Map<string, PageMeasuredValue>((plan.measureBase ?? []).map((entry) => [entry.id, entry.read]));
  const assertions = measures.map((measure) => ({ id: measure.id, route: measure.route, viewport: measure.viewport, steps: measure.steps, expectation: measure.expectation }));
  const answers = await driver.measure(session, assertions, { canary: plan.side === "candidate", base, deadline, policy }).catch((): Awaited<ReturnType<StepDriver["measure"]>> => []);
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  return measures.map((measure): SignedInStepLine => {
    const answer = byId.get(measure.id);
    const viewport = pageViewportSizeOf(measure.viewport, policy) ?? pageViewportSizeOf(undefined, policy)!;
    if (answer === undefined) return { t: "measure", id: measure.id, policyId: policy.id, viewport, side: { result: "could_not_check", reason: "out_of_time" } };
    return { t: "measure", id: measure.id, policyId: policy.id, viewport: answer.viewport, side: answer.side, ...(answer.canary === undefined ? {} : { canary: answer.canary }) };
  });
}

/** The browser side of one step: the role's account (the repo's seed credential when the login gave one), the cookie a helper minted, the repo's saved browser state, or the stand-in's bridge and session. */
function stepDriver(plan: SignedInStepPlan, secret: SignedInStepSecret, browser: Browser, hosted: ReturnType<typeof hostedOf>, axeSource?: () => Promise<string | undefined>): ReturnType<typeof createChromiumSignedInDriver> {
  const minted = secret.minted;
  const saved = secret.storageState;
  const origin = `http://127.0.0.1:${String(plan.port)}`;
  return createChromiumSignedInDriver({
    browser, origin, ...(hosted === undefined ? {} : { hosted: hosted.driver }), ...(axeSource === undefined ? {} : { axeSource }),
    // The repo's own saved browser state, loaded into the role's context (its values are issued values the worker already told to the register).
    ...(saved === undefined ? {} : { repoLogin: async ({ context, page }) => ({ status: (await loadStorageState(context, page, origin, saved)) ? "ok" as const : "failed" as const }) }),
    app: { start: () => Promise.resolve("ready" as const), stop: () => Promise.resolve() },
    accounts: [{ profileId: plan.roleProfileId, ...(secret.login ?? secret.account) }],
    ...(minted === undefined ? {} : { minter: () => Promise.resolve({ name: minted.name, value: minted.value }) }),
    // Path b, second step: the account exists already (the first step made it, and the worker set its role), so only the app's form is left.
    ...(plan.path === "b" ? { signUp: () => Promise.resolve(true) } : {}),
  });
}

/**
 * Path b, first step: the role's account is made through the app's own sign-up form, in a context of its own that only the app's origin can load, and the confirmation mail is followed when the plan asks for it. The step prints the
 * state, every value the sign-up issued (the session cookies, and the confirmation link and the tokens in it: the worker tells them to its register) and the count of refused requests, and no verdict. The page's words and what was typed never
 * leave this process.
 */
async function signUpStage(plan: SignedInStepPlan, secret: SignedInStepSecret, deps: SignedInStepDeps, deadline: number, now: () => number): Promise<SignedInStepLine[]> {
  const setup = plan.signUp!;
  const origin = `http://127.0.0.1:${String(plan.port)}`;
  const role = plan.recipe.roles.find((item) => item.profileId === plan.roleProfileId)!;
  const guard = createEgressGuard(origin);
  const links: SignedInIssuedValue[] = [];
  const mail: MailSource | undefined = setup.mail === undefined ? undefined : { kind: "mailpit", baseUrl: setup.mail.baseUrl };
  const signUp = createSignUp({ paths: setup.paths, extraFields: setup.fields, ...(mail === undefined ? {} : { mail }), register: (values) => { links.push(...values); }, stepTimeoutMs: Math.max(1_000, Math.min(8_000, deadline - now())) });
  const context = await deps.browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  let ok: boolean;
  let sessionValues: SignedInIssuedValue[] = [];
  try {
    await context.route("**/*", (routed) => (guard.allows(routed.request().url()) ? routed.continue() : routed.abort("blockedbyclient")));
    const page = await context.newPage();
    ok = (await signUp.parts.browser({ page, origin, recipe: plan.recipe, role, account: secret.account })).ok;
    const state = await context.storageState().catch(() => undefined);
    sessionValues = state === undefined ? [] : [
      ...state.cookies.map((cookie): SignedInIssuedValue => ({ kind: "cookie", name: cookie.name, value: cookie.value, httpOnly: cookie.httpOnly, minted: false })),
      ...state.origins.flatMap((item) => item.localStorage.map((entry): SignedInIssuedValue => ({ kind: "storage", name: entry.name, value: entry.value }))),
    ];
  } catch { ok = false; } finally { await context.close().catch(() => undefined); }
  const issued = [...links, ...sessionValues].map(issuedLine);
  // A value this step cannot print can never reach the worker's register: the sign-up then counts as failed, as for a sign-in.
  const unprintable = issued.some((line) => !SignedInStepLineSchema.safeParse(line).success);
  return [
    ...issued.filter((line) => SignedInStepLineSchema.safeParse(line).success),
    { t: "signin", status: ok && !unprintable ? "ok" : "failed" },
    { t: "blocked", count: guard.blocked() },
  ];
}

/**
 * The lines of one step. The browser is the executor's own (the caller opens it, over a pipe, never a debugging port); the app is already started by the worker in the sandbox. A step that cannot sign in prints the state and
 * no verdict: the worker reads every assertion of that role as "could not check".
 */
export async function runSignedInStep(plan: SignedInStepPlan, secret: SignedInStepSecret, deps: SignedInStepDeps): Promise<SignedInStepLine[]> {
  const now = deps.now ?? Date.now;
  const deadline = now() + plan.runMs;
  const ready = await deps.waitReady({ port: plan.port, readyPath: plan.readyPath, timeoutMs: Math.max(1, deadline - now()) });
  if (ready !== "ready") return [{ t: "signin", status: ready }];
  const hosted = hostedOf(plan, secret);
  if (plan.path === "c" && secret.minted === undefined && hosted === undefined) return [{ t: "signin", status: "unavailable" }];
  if (plan.path === "b" && plan.signUp?.stage === "sign_up") return signUpStage(plan, secret, deps, deadline, now);
  const driver = stepDriver(plan, secret, deps.browser, hosted, deps.axeSource);
  const lines: SignedInStepLine[] = [];
  const signed = await driver.signIn({ side: plan.side, path: plan.path, recipe: plan.recipe, roleProfileId: plan.roleProfileId });
  const issued = (signed.issued ?? []).map(issuedLine);
  // A value this step cannot print (too long, a name too long) can never reach the worker's register, so it would stay out of its redaction and its leak scan: a sign-in that issued one is a sign-in that failed, never one that
  // reads "ok" with a value missing. The values that can be printed still are, so they are registered.
  const unprintable = issued.some((line) => !SignedInStepLineSchema.safeParse(line).success);
  lines.push(...issued.filter((line) => SignedInStepLineSchema.safeParse(line).success));
  const status = unprintable ? "failed" : signed.status;
  lines.push({ t: "signin", status });
  if (status === "ok" && signed.status === "ok") {
    try {
      lines.push(...(await verdictLines(driver, signed.session, plan.assertions, deadline, now)));
      lines.push(...(await measureLines(driver, signed.session, plan, deps.measurePolicy ?? DEFAULT_PAGE_MEASURE_POLICY, deadline)));
    } finally { await driver.closeSession(signed.session).catch(() => undefined); }
  } else if (unprintable && signed.status === "ok") await driver.closeSession(signed.session).catch(() => undefined);
  lines.push({ t: "blocked", count: driver.blockedBrowserRequests() });
  const contact = hosted?.driver.observations().providerContact ?? [];
  if (contact.length > 0) lines.push({ t: "contact", hosts: [...contact] });
  return lines.filter((line) => SignedInStepLineSchema.safeParse(line).success);
}

export type SignedInStepOutput = Readonly<{
  signIn: "ok" | "failed" | "unavailable" | "app_did_not_start" | "time_limit";
  issued: readonly SignedInIssuedValue[];
  /** One verdict per assertion the step was asked for; an assertion with none reads "not_run". */
  verdicts: ReadonlyMap<string, SignedInAssertionResult>;
  blocked: number;
  /** Host names of real provider services the page asked for (a stand-in run only). */
  contact: readonly string[];
  /** BV6: one read per measure assertion the step was asked for and answered (an assertion with none reads "couldn't check"), and the policy they were measured under (one for the whole step). */
  measures: ReadonlyMap<string, SignedInMeasureRead>;
  measurePolicyId?: string;
}>;

/**
 * The program's stdout as one step's answer, or undefined when it is not exactly one: one `signin` line, one `blocked` line at most, a verdict only for an assertion that was asked for and only once, and a verdict only after a
 * sign-in that worked. Anything else is no answer at all (the role is "couldn't check").
 */
type StepReading = { signIn: SignedInStepOutput["signIn"] | undefined; issued: SignedInIssuedValue[]; verdicts: Map<string, SignedInAssertionResult>; blocked: number | undefined; contact: string[] | undefined; measures: Map<string, SignedInMeasureRead>; policyId: string | undefined };

/** A measure line: only after a sign-in that worked, only for an assertion that was asked for and only once, all under one policy. */
function takeMeasure(into: StepReading, item: Extract<SignedInStepLine, { t: "measure" }>, measureIds: readonly string[]): boolean {
  if (into.signIn !== "ok" || !measureIds.includes(item.id) || into.measures.has(item.id) || (into.policyId !== undefined && into.policyId !== item.policyId)) return false;
  into.policyId = item.policyId;
  into.measures.set(item.id, { viewport: item.viewport, side: item.side, ...(item.canary === undefined ? {} : { canary: item.canary }) });
  return true;
}

/** Takes one line into the reading; false when the line is not one the step may print here (a second sign-in or blocked count, a verdict nobody asked for or twice, or one without a sign-in that worked). */
function takeLine(into: StepReading, item: SignedInStepLine, assertionIds: readonly string[], measureIds: readonly string[]): boolean {
  if (item.t === "signin") { if (into.signIn !== undefined) return false; into.signIn = item.status; return true; }
  if (item.t === "issued") { into.issued.push(item.kind === "cookie" ? { kind: "cookie", name: item.name, value: item.value, httpOnly: item.httpOnly, minted: item.minted } : { kind: "storage", name: item.name, value: item.value }); return true; }
  if (item.t === "blocked") { if (into.blocked !== undefined) return false; into.blocked = item.count; return true; }
  if (item.t === "contact") { if (into.contact !== undefined) return false; into.contact = item.hosts; return true; }
  if (item.t === "measure") return takeMeasure(into, item, measureIds);
  if (into.signIn !== "ok" || !assertionIds.includes(item.id) || into.verdicts.has(item.id)) return false;
  into.verdicts.set(item.id, item.result);
  return true;
}

export function parseSignedInStepOutput(stdout: Uint8Array, assertionIds: readonly string[], measureIds: readonly string[] = []): SignedInStepOutput | undefined {
  if (stdout.byteLength === 0 || stdout.byteLength > SIGNED_IN_STEP_OUTPUT_MAX_BYTES) return undefined;
  try {
    const reading: StepReading = { signIn: undefined, issued: [], verdicts: new Map(), blocked: undefined, contact: undefined, measures: new Map(), policyId: undefined };
    for (const row of Buffer.from(stdout).toString("utf8").split("\n")) {
      if (row === "") continue;
      const line = SignedInStepLineSchema.safeParse(JSON.parse(row));
      if (!line.success || !takeLine(reading, line.data, assertionIds, measureIds)) return undefined;
    }
    if (reading.signIn === undefined) return undefined;
    return { signIn: reading.signIn, issued: reading.issued, verdicts: reading.verdicts, blocked: reading.blocked ?? 0, contact: reading.contact ?? [], measures: reading.measures, ...(reading.policyId === undefined ? {} : { measurePolicyId: reading.policyId }) };
  } catch { return undefined; }
}

export const signedInStepAssertionsOf = (plan: Pick<SignedInStepPlan, "assertions">): readonly string[] => plan.assertions.map((assertion) => assertion.id);
/** The ids of a step plan's measure assertions (the third argument of `parseSignedInStepOutput`). */
export const signedInStepMeasuresOf = (plan: Pick<SignedInStepPlan, "measures">): readonly string[] => (plan.measures ?? []).map((measure) => measure.id);
