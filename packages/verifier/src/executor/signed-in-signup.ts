// R3-4 (rung 3, path b, RUNG3-SPIKE-1210.md section 4): the sign-up driver of a signed-in run. It plugs into R3-2's `SignedInSignUp` hook (signed-in-chromium.ts) and runs in the executor's Chromium, against the app in the
// run's sandbox only.
//
// What it does for one role, in order:
//   1. Opens the app's own sign-up page and fills it by role and label (email, every password field, the sign-up button). Never a test id, never a selector. A captcha on the page is "couldn't check".
//   2. Reads the confirmation mail from where the app's dev mailer puts it: its stdout, a `letter_opener` or `:file` directory, or a mailpit service of the run's own network. The link must lead to the app: its own origin, or a
//      loopback or `app` host that is rewritten to the app's origin. A link to any other host is never opened.
//   3. Sets the role with a command the setup agent wrote for this app (`rails runner ...`, `manage.py shell -c ...`, an SQL update), run in the sandbox by the supplied runner. The command's TEXT, with its placeholders unfilled,
//      is kept in the record this file returns, for the proof record to show. A command that holds the run's own email or password is refused: the record would hold a value that must not leave the sandbox.
// Any step that does not work is `false` ("couldn't check", from R3-2's driver): the page's text and what was typed never become an error message.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { AuthFacts } from "@agentx/contracts";
import type { SignedInSignUp } from "./signed-in-chromium.js";
import { externalEnvNames } from "./signed-in-egress.js";
import type { SignedInIssuedValue } from "./signed-in-secrets.js";

/** Where the app's dev mailer puts a mail. `stdout` reads the app's own output so far. `dir` is a `letter_opener` or `:file` delivery directory. `mailpit` is a mail catcher service of the run's network. */
export type MailSource =
  | Readonly<{ kind: "stdout"; read: () => string | Promise<string> }>
  | Readonly<{ kind: "dir"; dir: string }>
  | Readonly<{ kind: "mailpit"; baseUrl: string; fetch?: typeof fetch }>;
export type MailKind = MailSource["kind"];

/** Runs a command in the sandbox (never on the host). The agent-written role command goes through here. */
export type SandboxCommandRunner = (command: string) => Promise<{ exitCode: number }>;

export type SignUpRecordEntry = Readonly<{
  profileId: string;
  roleRef: string;
  mail: MailKind | "none";
  confirmed: boolean;
  /** The agent-written command as written, placeholders unfilled (`{{email}}`), and how it ended. Absent when the role needs no command. */
  roleCommand?: Readonly<{ text: string; exitCode: number; /** Set when the runner threw: what it said, with the run's email and password taken out. */ error?: string }>;
}>;
export type SignUpRecord = Readonly<{ entries(): readonly SignUpRecordEntry[] }>;

export type SignUpOptions = Readonly<{
  /** Sign-up pages to try, in order. Default: the usual names. */
  paths?: readonly string[];
  /** Extra fields a sign-up asks for (a name, a company), by the label a person reads. */
  extraFields?: ReadonlyArray<Readonly<{ label: string; value: string }>>;
  mail?: MailSource;
  /** Names of the run's own services on its internal network (a mailpit host), so that they are not read as outside addresses. */
  serviceHosts?: readonly string[];
  /** The role command by `roleRef`, as written by the setup agent. It holds `{{email}}`. A role with no entry keeps the app's default role. */
  roleCommands?: Readonly<Record<string, string>>;
  /** Path b from the plan's sign-up setup: a command by `roleRef` that MAKES the account itself (a seed), so the browser does not sign it up. It holds `{{email}}`, and may hold `{{password}}`. */
  createCommands?: Readonly<Record<string, string>>;
  runCommand?: SandboxCommandRunner;
  /** How long the confirmation mail is waited for, and how often the source is read. */
  mailTimeoutMs?: number;
  mailPollMs?: number;
  stepTimeoutMs?: number;
  /** Told the confirmation link (and the one-time values in it) BEFORE the browser opens it: it is a credential, so nothing the run writes may carry it. */
  register?: (values: readonly SignedInIssuedValue[]) => void;
}>;

export const DEFAULT_SIGN_UP_PATHS: readonly string[] = Object.freeze(["/signup", "/sign-up", "/register", "/users/sign_up", "/accounts/signup/", "/auth/register"]);
const SIGN_UP_BUTTON = /sign ?up|create( an| your)? account|register|join|get started/iu;
const CONFIRM_LINK = /confirm|verif|activat|token|validate/iu;
const COMMAND_MAX = 1_000;
const EMAIL_SAFE = /^[A-Za-z0-9._+-]{1,80}@[A-Za-z0-9.-]{1,80}$/u;
/** The run's password as Rovara makes it (base64url): nothing in it a quoted argument could end on. */
const PASSWORD_SAFE = /^[A-Za-z0-9_-]{16,256}$/u;
const NO_CONTROL = /^[^\p{Cc}\p{Cf}]*$/u;
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|app)$/iu;
const MAIL_FILES_MAX = 50;
const MAIL_FILE_BYTES = 200 * 1024;

/** Whether the auth scan (R3-1) says the app can be signed up to in its sandbox: an own sign-up, and not a hosted provider. */
export function signUpAllowedBy(auth: Pick<AuthFacts, "signUp" | "sessionKind"> | undefined): boolean {
  return auth !== undefined && auth.signUp && auth.sessionKind !== "hosted";
}

/** The role command with the run's email (and `{{password}}` and `{{role}}`) filled in. `undefined` when the template is not safe to run or to keep. */
export function fillRoleCommand(template: string, account: { email: string; password: string }, roleRef: string): string | undefined {
  if (template.length === 0 || template.length > COMMAND_MAX || !NO_CONTROL.test(template.replace(/\n/gu, " "))) return undefined;
  if (!template.includes("{{email}}")) return undefined;
  // The record keeps the template: a literal email or password in it would put a value of the run in the proof record.
  if (template.includes(account.email) || template.includes(account.password)) return undefined;
  if (!EMAIL_SAFE.test(account.email) || (template.includes("{{password}}") && !PASSWORD_SAFE.test(account.password))) return undefined;
  return template.replaceAll("{{email}}", account.email).replaceAll("{{password}}", account.password).replaceAll("{{role}}", roleRef.replace(/[^A-Za-z0-9_-]/gu, ""));
}

/** Quoted-printable and the HTML escapes a dev mailer's text may carry, undone, so that a link in a mail reads as a link. */
function readable(text: string): string {
  const unfolded = /=\r?\n|=3D/u.test(text) ? text.replace(/=\r?\n/gu, "").replace(/=([0-9A-F]{2})/gu, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : text;
  return unfolded.replace(/&amp;/gu, "&").replace(/&#x2F;|&#47;/gu, "/").replace(/&#61;|&#x3D;/gu, "=");
}
const parse = (url: string): URL | undefined => { try { return new URL(url); } catch { return undefined; } };

/**
 * The confirmation link of the mail sent to `email`, from the text of one or more mails, as a URL on the app's own origin. The last mail to the address wins. A link to a host that is not the app, a loopback host or `app` is
 * never returned.
 */
export function confirmationLinkFor(texts: readonly string[], email: string, appOrigin: string): string | undefined {
  const own = parse(appOrigin);
  if (own === undefined) return undefined;
  for (const raw of [...texts].reverse()) {
    const text = readable(raw);
    const at = text.toLowerCase().lastIndexOf(email.toLowerCase());
    if (at < 0) continue;
    const urls = [...text.slice(at, at + 4_000).matchAll(/https?:\/\/[^\s"'<>)\]]+/gu)].map((match) => match[0].replace(/[.,;:!?]+$/u, ""));
    for (const candidate of urls.filter((url) => CONFIRM_LINK.test(url))) {
      const link = appLinkOf(candidate, own);
      if (link !== undefined) return link;
    }
  }
  return undefined;
}

const plainUrl = (url: URL): boolean => url.username === "" && url.password === "";

/** The link on the app's own origin that a mail's URL stands for: itself when it is already there, or a loopback or `app` URL moved onto the app's origin. Anything else is undefined. */
function appLinkOf(candidate: string, own: URL): string | undefined {
  const url = parse(candidate);
  if (url === undefined) return undefined;
  if (url.origin === own.origin && plainUrl(url)) return url.href;
  if (!LOOPBACK_HOST.test(url.hostname)) return undefined;
  // The path and query are glued onto the app's origin as text, never resolved against it: a path that starts with `//` (or `\\`, which a URL reads as `/`) would otherwise be read as a host. Whatever the form, the result must
  // be on the app's own origin exactly, or it is not used.
  const tail = `${url.pathname}${url.search}${url.hash}`;
  if (tail.startsWith("//") || tail.includes("\\")) return undefined;
  const rewritten = parse(`${own.origin}${tail}`);
  return rewritten !== undefined && rewritten.origin === own.origin && plainUrl(rewritten) ? rewritten.href : undefined;
}

async function filesUnder(dir: string, depth: number): Promise<Array<{ path: string; mtimeMs: number }>> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) continue;
    if (info.isDirectory() && depth > 0) out.push(...await filesUnder(path, depth - 1));
    else if (info.isFile() && info.size <= MAIL_FILE_BYTES) out.push({ path, mtimeMs: info.mtimeMs });
  }
  return out;
}

/** The texts of the mails a source holds for an address. Reads only; a source that cannot be read holds nothing. */
export async function readMailTexts(source: MailSource, email: string): Promise<string[]> {
  try {
    if (source.kind === "stdout") return [await source.read()];
    if (source.kind === "dir") {
      const newest = (await filesUnder(source.dir, 3)).sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, MAIL_FILES_MAX);
      return await Promise.all(newest.reverse().map((file) => readFile(file.path, "utf8")));
    }
    const base = source.baseUrl.replace(/\/+$/u, "");
    const get = source.fetch ?? fetch;
    const found = (await (await get(`${base}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as { messages?: Array<{ ID?: string }> };
    const texts: string[] = [];
    // A mail catcher lists the newest first; the texts are returned oldest first, like the other sources.
    for (const item of [...(found.messages ?? [])].reverse()) {
      if (typeof item.ID !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(item.ID)) continue;
      const message = (await (await get(`${base}/api/v1/message/${item.ID}`)).json()) as { Text?: string; HTML?: string };
      texts.push(`To: ${email}\n${message.Text ?? ""}\n${message.HTML ?? ""}`);
    }
    return texts;
  } catch { return []; }
}

/** The mail source is refused when it names a place outside the run's network. */
export function mailSourceIsLocal(source: MailSource, serviceHosts: readonly string[] = []): boolean {
  return source.kind !== "mailpit" || externalEnvNames({ MAIL: source.baseUrl }, serviceHosts).length === 0;
}

async function waitForLink(source: MailSource, email: string, origin: string, timeoutMs: number, pollMs: number): Promise<string | undefined> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const link = confirmationLinkFor(await readMailTexts(source, email), email, origin);
    if (link !== undefined || Date.now() >= until) return link;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function fillSignUpForm(page: Page, account: { email: string; password: string }, options: SignUpOptions, step: number): Promise<boolean> {
  if (await page.locator('iframe[src*="captcha" i], iframe[src*="recaptcha" i], .g-recaptcha, .h-captcha, [data-sitekey]').count() > 0) return false;
  for (const field of options.extraFields ?? []) await page.getByLabel(field.label).first().fill(field.value, { timeout: step });
  await page.getByLabel(/e-?mail/iu).first().fill(account.email, { timeout: step });
  // Every password field, so that a "confirm password" field is filled with the same value.
  const passwords = await page.getByLabel(/password/iu).all();
  if (passwords.length === 0) return false;
  for (const field of passwords) await field.fill(account.password, { timeout: step });
  await page.getByRole("button", { name: SIGN_UP_BUTTON }).first().click({ timeout: step });
  await page.waitForLoadState("load", { timeout: step }).catch(() => undefined);
  await page.waitForTimeout(300);
  // The app said no: a visible alert, or a page that is a plain error.
  const alert = page.getByRole("alert").first();
  return !(await alert.isVisible().catch(() => false));
}

/**
 * The sign-up hook of path b, and the record of what it did. `runCommand` is the sandbox's runner. Without `mail`, no confirmation is read (an app that does not confirm). Without a role command for a role, the app's default role stays.
 */
type SignUpPage = Parameters<SignedInSignUp>[0];

/** Opens the first sign-up page that answers with a password field and fills it in. */
async function signUpThroughPage({ page, origin, account }: SignUpPage, options: SignUpOptions, step: number): Promise<boolean> {
  for (const path of options.paths ?? DEFAULT_SIGN_UP_PATHS) {
    const response = await page.goto(new URL(path, origin).href, { waitUntil: "load", timeout: step }).catch(() => null);
    if (response === null || response.status() >= 400 || new URL(page.url()).origin !== origin) continue;
    if ((await page.getByLabel(/password/iu).count()) === 0) continue;
    return fillSignUpForm(page, account, options, step);
  }
  return false;
}

/** The fragment of a link, without its `#` (the URL class does not send it anywhere, so a server never sees it, but the page's own script reads it and the confirmation page may print it). */
const fragmentOf = (url: URL): string => url.hash.replace(/^#/u, "");

/** The values of a confirmation link to keep out of every output: the whole link, as it may be written (decoded or not), and each query value and last path segment of it that is long enough to be a token. */
export function linkSecrets(link: string): SignedInIssuedValue[] {
  const url = new URL(link);
  const values = new Set<string>([link, url.href, decodeURIComponent(url.href)]);
  for (const value of url.searchParams.values()) values.add(value);
  const last = url.pathname.split("/").filter((part) => part !== "").at(-1);
  if (last !== undefined) values.add(last);
  // A token may ride in the #fragment (`#access_token=...`, `#/confirm/<token>`, `#token=...`): the fragment, as written and decoded, each of its `key=value` values, and its last path-like segment are kept out of every output too.
  const fragment = fragmentOf(url);
  if (fragment !== "") {
    values.add(fragment);
    try { values.add(decodeURIComponent(fragment)); } catch { /* not encoded */ }
    for (const value of new URLSearchParams(fragment.replace(/^[/?]+/u, "")).values()) values.add(value);
    const tail = fragment.split(/[/?&=#]/u).filter((part) => part !== "").at(-1);
    if (tail !== undefined) values.add(tail);
  }
  return [...values].filter((value) => value.length >= 8).map((value): SignedInIssuedValue => ({ kind: "cookie", name: "confirmation-link", value, httpOnly: true, minted: true }));
}

/** Reads the confirmation mail and opens its link on the app's own origin. False when no mail comes or the link does not lead into the app. */
async function confirmByMail({ page, origin, account }: SignUpPage, mail: MailSource, options: SignUpOptions, step: number): Promise<boolean> {
  const link = await waitForLink(mail, account.email, origin, options.mailTimeoutMs ?? 10_000, options.mailPollMs ?? 250);
  if (link === undefined) return false;
  options.register?.(linkSecrets(link));
  const opened = await page.goto(link, { waitUntil: "load", timeout: step });
  return opened !== null && opened.status() < 400 && new URL(page.url()).origin === origin;
}

/** Runs the agent-written role command, and records its text and end. A runner that threw is recorded all the same, without a value of the run (an exec error repeats the command line, email included). */
async function runRoleCommand(command: string, run: SandboxCommandRunner, account: SignUpPage["account"], roleRef: string): Promise<NonNullable<SignUpRecordEntry["roleCommand"]>> {
  const filled = fillRoleCommand(command, account, roleRef)!;
  try { return { text: command, exitCode: (await run(filled)).exitCode }; } catch (failure) {
    const said = failure instanceof Error ? failure.message : String(failure);
    return { text: command, exitCode: -1, error: said.replaceAll(account.email, "<email>").replaceAll(account.password, "<password>").replace(/\s+/gu, " ").slice(0, 200) };
  }
}

type RoleAccount = Pick<SignUpPage["account"], "email" | "password">;
/** What path b does for one role, from the options: nothing it can do (`refused`), or whether the browser signs the account up through the form and whether the mail is read. */
export type SignUpRolePlan = Readonly<{ ok: true; form: boolean; confirm: boolean }> | Readonly<{ ok: false }>;

/**
 * The parts of path b, so that a caller whose browser and sandbox are in different places (the hosted worker: the browser is a step container, the commands run in the task sandbox) can run each where it belongs:
 * `plan` (what the role needs and whether it can be done), `before` (a command that makes the account, when the plan says so), `browser` (the form and the mail, in the browser), `after` (the role command, and the record).
 * `signUp` is the three in one process, in the order a person would do them.
 */
export type SignUpParts = Readonly<{
  plan(role: SignUpPage["role"], account: RoleAccount): SignUpRolePlan;
  /** Runs the command that makes the account. True when the role has none, or it exited 0 (a failure is recorded). */
  before(role: SignUpPage["role"], account: RoleAccount): Promise<boolean>;
  /** The form and the confirmation mail, on this page. */
  browser(input: SignUpPage): Promise<{ ok: boolean; confirmed: boolean }>;
  /** Runs the role command (if any) and records the role. True when the role is set. */
  after(role: SignUpPage["role"], account: RoleAccount, confirmed: boolean): Promise<boolean>;
}>;

export function createSignUp(options: SignUpOptions = {}): Readonly<{ signUp: SignedInSignUp; record: SignUpRecord; parts: SignUpParts }> {
  const entries: SignUpRecordEntry[] = [];
  const created = new Map<string, NonNullable<SignUpRecordEntry["roleCommand"]>>();
  const step = options.stepTimeoutMs ?? 5_000;
  const parts: SignUpParts = {
    plan(role, account) {
      if (options.mail !== undefined && !mailSourceIsLocal(options.mail, options.serviceHosts)) return { ok: false };
      const command = options.roleCommands?.[role.roleRef];
      const make = options.createCommands?.[role.roleRef];
      // A command is run only by the sandbox's runner, and only when its text fills (one line, holds {{email}}, no value of the run written in it).
      if ((command !== undefined || make !== undefined) && options.runCommand === undefined) return { ok: false };
      if ([command, make].some((text) => text !== undefined && fillRoleCommand(text, account, role.roleRef) === undefined)) return { ok: false };
      // An account a command makes is not signed up through the form, and a role set by command is set after its sign-up: both at once is two ways to make one account.
      if (make !== undefined && command !== undefined) return { ok: false };
      return { ok: true, form: make === undefined, confirm: make === undefined && options.mail !== undefined };
    },
    async before(role, account) {
      const make = options.createCommands?.[role.roleRef];
      if (make === undefined) return true;
      const done = await runRoleCommand(make, options.runCommand!, account, role.roleRef);
      created.set(role.profileId, done);
      if (done.exitCode !== 0) entries.push({ profileId: role.profileId, roleRef: role.roleRef, mail: "none", confirmed: false, roleCommand: done });
      return done.exitCode === 0;
    },
    async browser(input) {
      if (!(await signUpThroughPage(input, options, step))) return { ok: false, confirmed: false };
      if (options.mail === undefined) return { ok: true, confirmed: false };
      return { ok: await confirmByMail(input, options.mail, options, step), confirmed: true };
    },
    async after(role, account, confirmed) {
      const command = options.roleCommands?.[role.roleRef];
      const roleCommand = command === undefined ? created.get(role.profileId) : await runRoleCommand(command, options.runCommand!, account, role.roleRef);
      // A failed `before` is already recorded.
      if (roleCommand === undefined || command !== undefined || roleCommand.exitCode === 0) entries.push({ profileId: role.profileId, roleRef: role.roleRef, mail: options.mail?.kind ?? "none", confirmed, ...(roleCommand === undefined ? {} : { roleCommand }) });
      return roleCommand === undefined || roleCommand.exitCode === 0;
    },
  };
  const signUp: SignedInSignUp = async (input) => {
    const { role, account } = input;
    try {
      const plan = parts.plan(role, account);
      if (!plan.ok || !(await parts.before(role, account))) return false;
      let confirmed = false;
      if (plan.form) {
        const done = await parts.browser(input);
        if (!done.ok) return false;
        confirmed = done.confirmed;
      }
      return await parts.after(role, account, confirmed);
    } catch { return false; }
  };
  return Object.freeze({ signUp, record: Object.freeze({ entries: () => [...entries] }), parts: Object.freeze(parts) });
}
