// R3-4: the sign-up driver of path b. The pure parts (the confirmation link, the role command, the mail sources) and, in a real Chromium (skipped where none is installed), a whole signed-in check in which the run signs
// the admin and the member up through the app's own form, reads the confirmation mail from stdout, from a mail directory, or from a mailpit fake, and sets the admin's role with an agent-written command in the sandbox.
import { exec } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { startProjectAppOnFreePort, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runSignedInCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";
import { confirmationLinkFor, createSignUp, fillRoleCommand, mailSourceIsLocal, readMailTexts, signUpAllowedBy, type MailSource, type SignUpOptions } from "../../packages/verifier/src/executor/signed-in-signup.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

const run = promisify(exec);
chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-signup-app");

describe("the confirmation link", () => {
  const mail = (to: string, link: string) => `To: ${to}\nSubject: Confirm\n\nConfirm your account: ${link}\n`;
  it("is the link in the mail to that address, on the app's origin", () => {
    expect(confirmationLinkFor([mail("a@example.test", "http://127.0.0.1:4317/confirm?token=abc")], "a@example.test", "http://127.0.0.1:4317")).toBe("http://127.0.0.1:4317/confirm?token=abc");
  });
  it("rewrites a dev mailer's localhost (or `app`) host to the app's origin, keeping path and query", () => {
    expect(confirmationLinkFor([mail("a@example.test", "http://localhost:3000/users/confirmation?confirmation_token=xyz")], "a@example.test", "http://app:4317")).toBe("http://app:4317/users/confirmation?confirmation_token=xyz");
  });
  it("never returns a link to another host", () => {
    expect(confirmationLinkFor([mail("a@example.test", "https://app.customer.example/confirm?token=abc")], "a@example.test", "http://127.0.0.1:4317")).toBeUndefined();
  });
  it("takes the link under this address, not the one under another, and the last mail wins", () => {
    const text = `${mail("other@example.test", "http://localhost:1/confirm?token=other")}\n${mail("a@example.test", "http://localhost:1/confirm?token=first")}\n${mail("a@example.test", "http://localhost:1/confirm?token=second")}`;
    expect(confirmationLinkFor([text], "a@example.test", "http://127.0.0.1:9")).toBe("http://127.0.0.1:9/confirm?token=second");
    expect(confirmationLinkFor([mail("other@example.test", "http://localhost:1/confirm?token=other")], "a@example.test", "http://127.0.0.1:9")).toBeUndefined();
  });
  it("never turns a link into one that leaves the app's origin, whatever its form (`//`, backslashes, `@`, encoded characters)", () => {
    const app = "http://127.0.0.1:9";
    const forms = [
      "http://localhost//evil.com/confirm?token=a", "http://localhost/\\evil.com/confirm?token=a", "http://localhost\\evil.com/confirm?token=a", "http://localhost\\\\evil.com/confirm?token=a",
      "http://localhost@evil.com/confirm?token=a", "http://localhost:80@evil.com/confirm?token=a", "http://evil.com\\@localhost/confirm?token=a", "http://localhost%2F@evil.com/confirm?token=a",
      "http://127.0.0.1.evil.com/confirm?token=a", "http://localhost.evil.com/confirm?token=a", "http://app.evil.com/confirm?token=a", "http://localhost/%2F%2Fevil.com/confirm?token=a",
      "http://%6Cocalhost/confirm?token=a", "http://user:pw@127.0.0.1:9/confirm?token=a", "http://localhost///evil.com/confirm?token=a", "http://[::1]//evil.com/confirm?token=a", "http://localhost/confirm?token=a&next=//evil.com",
    ];
    for (const form of forms) {
      const found = confirmationLinkFor([`To: a@example.test\n\nConfirm: ${form}\n`], "a@example.test", app);
      if (found === undefined) continue;
      const url = new URL(found);
      expect(url.origin, form).toBe(app);
      expect(url.username, form).toBe("");
      expect(url.hostname, form).not.toContain("evil");
    }
    // The ones a naive rewrite turns into a link on another host are refused outright.
    expect(confirmationLinkFor(["To: a@example.test\n\nConfirm: http://localhost//evil.com/confirm?token=a\n"], "a@example.test", app)).toBeUndefined();
    expect(confirmationLinkFor(["To: a@example.test\n\nConfirm: http://localhost@evil.com/confirm?token=a\n"], "a@example.test", app)).toBeUndefined();
    expect(confirmationLinkFor(["To: a@example.test\n\nConfirm: http://localhost/\\evil.com/confirm?token=a\n"], "a@example.test", app)).toBeUndefined();
  });
  it("reads a quoted-printable mail, as a console mailer prints it", () => {
    const text = "To: a@example.test\n\nConfirm: http://localhost:3000/confirm?token=3Dabc=\n123&amp;x=3D1\n";
    expect(confirmationLinkFor([text], "a@example.test", "http://127.0.0.1:9")).toContain("/confirm?token");
  });
});

describe("the role command", () => {
  const account = { email: "rovara-admin-0a1b2c@example.test", password: "p4ssw0rd-p4ssw0rd-p4ssw0rd" };
  it("fills the run's email and the role into the template", () => {
    expect(fillRoleCommand("bin/rails runner \"User.find_by(email: '{{email}}').update!(role: '{{role}}')\"", account, "admin")).toBe("bin/rails runner \"User.find_by(email: 'rovara-admin-0a1b2c@example.test').update!(role: 'admin')\"");
  });
  it("refuses a template with no email placeholder, with the run's email or password in it, or with control characters", () => {
    expect(fillRoleCommand("rake make_admin_of_everyone", account, "admin")).toBeUndefined();
    expect(fillRoleCommand(`rake make_admin EMAIL={{email}} # ${account.email}`, account, "admin")).toBeUndefined();
    expect(fillRoleCommand(`rake make_admin EMAIL={{email}} PASS=${account.password}`, account, "admin")).toBeUndefined();
    expect(fillRoleCommand("rake make_admin EMAIL={{email}}\u0007", account, "admin")).toBeUndefined();
    expect(fillRoleCommand("x".repeat(1_100) + "{{email}}", account, "admin")).toBeUndefined();
  });
  it("refuses an account whose email is not plain text, so nothing is injected into a shell", () => {
    expect(fillRoleCommand("rake make_admin EMAIL={{email}}", { ...account, email: "a@b.test; rm -rf ~" }, "admin")).toBeUndefined();
  });
});

describe("the mail sources", () => {
  it("reads a mailpit service through its search and message calls", async () => {
    const calls: string[] = [];
    const fake = (async (url: string | URL | Request) => {
      const text = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      calls.push(text);
      return new Response(JSON.stringify(text.includes("/search") ? { messages: [{ ID: "m1" }, { ID: "../etc" }] } : { Text: "Confirm: http://localhost:3000/confirm?token=zz", HTML: "" }));
    }) as typeof fetch;
    const texts = await readMailTexts({ kind: "mailpit", baseUrl: "http://mailpit:8025/", fetch: fake }, "a@example.test");
    expect(texts).toHaveLength(1);
    expect(calls[0]).toContain("http://mailpit:8025/api/v1/search?query=to%3Aa%40example.test");
    expect(calls).toHaveLength(2);
  });
  it("refuses a mail source that is outside the run's network", () => {
    expect(mailSourceIsLocal({ kind: "mailpit", baseUrl: "https://mail.example.com" }, ["mailpit"])).toBe(false);
    expect(mailSourceIsLocal({ kind: "mailpit", baseUrl: "http://mailpit:8025" }, ["mailpit"])).toBe(true);
    expect(mailSourceIsLocal({ kind: "mailpit", baseUrl: "http://mailpit:8025" })).toBe(false);
    expect(mailSourceIsLocal({ kind: "stdout", read: () => "" })).toBe(true);
  });
  it("holds nothing for a source that cannot be read", async () => {
    expect(await readMailTexts({ kind: "dir", dir: join(tmpdir(), "no-such-dir-1210") }, "a@example.test")).toEqual([]);
    expect(await readMailTexts({ kind: "mailpit", baseUrl: "http://127.0.0.1:1", fetch: (async () => { throw new Error("down"); }) }, "a@example.test")).toEqual([]);
  });
});

describe("what the auth scan allows", () => {
  it("allows a sign-up only for an app with its own sign-up that is not hosted", () => {
    expect(signUpAllowedBy({ signUp: true, sessionKind: "db" })).toBe(true);
    expect(signUpAllowedBy({ signUp: false, sessionKind: "db" })).toBe(false);
    expect(signUpAllowedBy({ signUp: true, sessionKind: "hosted" })).toBe(false);
    expect(signUpAllowedBy(undefined)).toBe(false);
  });
});

// ---- the whole check in a real Chromium

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipe: SignedInRecipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "b",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" }, signedInMarker: { path: "/orders", by: { role: "heading", name: "Orders" } }, roles, network: "internal", egress: "none",
});
const exportButton = { role: "button", name: "Export CSV" } as const;
const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton },
  { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } },
  { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const CLAIM = 'Admins see an "Export CSV" button on the orders page and members do not.';
/** The command the setup agent wrote for this app: the app's own admin command. `$DATA_DIR` is the side's data directory. */
const ROLE_COMMAND = "node ../set-role.mjs {{email}} {{role}}";

let browser: Browser | undefined;
const roots: string[] = [];
const servers: Server[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); for (const server of servers) server.close(); await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });

/** A mailpit fake: the app POSTs a mail to /deliver, and the driver searches and reads it through the real API shape. */
async function startMailpitFake(): Promise<{ url: string; delivered: number }> {
  const messages: Array<{ ID: string; to: string; text: string }> = [];
  // The fake listens on a port the OS chooses (listen on 0), and its address is read once it listens.
  const state = { url: "http://127.0.0.1:0", delivered: 0 };
  const server = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (url.pathname === "/deliver") { const parsed = JSON.parse(body) as { to: string; text: string }; messages.push({ ID: `m${String(messages.length + 1)}`, ...parsed }); state.delivered += 1; response.end("{}"); return; }
      if (url.pathname === "/api/v1/search") { const to = (url.searchParams.get("query") ?? "").replace(/^to:/u, ""); response.end(JSON.stringify({ messages: messages.filter((message) => message.to === to).map((message) => ({ ID: message.ID })).reverse() })); return; }
      const found = messages.find((message) => url.pathname === `/api/v1/message/${message.ID}`);
      response.statusCode = found === undefined ? 404 : 200;
      response.end(JSON.stringify(found === undefined ? {} : { Text: found.text, HTML: "" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
  servers.push(server);
  return state;
}

async function runOnce(input: { mailer: "console" | "dir" | "mailpit"; candidate?: "candidate"; mailpitUrl?: string; options?: Partial<SignUpOptions>; mailSource?: MailSource | "none"; roleCommands?: Record<string, string> }) {
  const material = createSignedInRunMaterial(recipe);
  const dir = await mkdtemp(join(tmpdir(), "signed-in-signup-"));
  roots.push(dir);
  let port = 4317; // only the first guess: the app listens on a port the OS chose when it starts
  const origin = `http://127.0.0.1:${String(port)}`;
  const mailOut = join(dir, "stdout.log");
  const mailDir = join(dir, "mails");
  let dataDir = dir;
  const mailer = input.mailer === "console" ? "console" : input.mailer === "dir" ? `dir:${mailDir}` : `mailpit:${input.mailpitUrl ?? ""}`;
  const source: MailSource | undefined = input.mailSource === "none" ? undefined : input.mailSource
    ?? (input.mailer === "console" ? { kind: "stdout", read: async () => readFile(mailOut, "utf8").catch(() => "") } : input.mailer === "dir" ? { kind: "dir", dir: mailDir } : { kind: "mailpit", baseUrl: input.mailpitUrl ?? "" });
  const appEnv = { ...signedInAppEnv(recipe, material, port), MAILER: mailer, MAIL_OUT: mailOut };
  const apps = new Map<string, ProjectApp>();
  const secrets = createSignedInSecrets(material);
  const sandbox = async (command: string) => {
    try { await run(command, { cwd: join(FIXTURE, "base"), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", DATA_DIR: dataDir } }); return { exitCode: 0 }; } catch { return { exitCode: 1 }; }
  };
  const { signUp, record } = createSignUp({ ...(source === undefined ? {} : { mail: source }), roleCommands: input.roleCommands ?? { admin: ROLE_COMMAND }, runCommand: sandbox, mailTimeoutMs: 3_000, mailPollMs: 50, ...input.options });
  const driver = createChromiumSignedInDriver({
    browser: browser!, origin, originOf: () => `http://127.0.0.1:${String(port)}`, signUp, accounts: material.accounts,
    app: {
      async start(side, env) {
        // Each side has its own data directory, as each side has its own database.
        dataDir = join(dir, side);
        await mkdir(dataDir, { recursive: true });
        const started = await startProjectAppOnFreePort({
          command: `exec "${process.execPath}" ../server.mjs > "$MAIL_OUT" 2>&1`, cwd: join(FIXTURE, side === "base" ? "base" : (input.candidate ?? "candidate")), readyPath: "/health", timeoutMs: 15_000,
          env: { ...env, DATA_DIR: dataDir, PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        });
        if (started.status === "ready") { apps.set(side, started.app); port = started.port; }
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
  const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv: { ...appEnv }, secrets, driver });
  return { result, material, secrets, record };
}

describe.skipIf(skipWithoutChromium)("path b in a real Chromium: sign up through the app's own form", () => {
  it("proves it with the confirmation mail read from stdout, and keeps the role command's text in the record", async () => {
    const { result, material, secrets, record } = await runOnce({ mailer: "console" });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(result.output.sides?.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(result.output.sides?.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    // One sign-up per role and side. The admin's record holds the command as written (placeholders unfilled) and its end; the member needs none.
    expect(record.entries()).toHaveLength(4);
    const admin = record.entries().filter((entry) => entry.profileId === "admin");
    expect(admin).toHaveLength(2);
    for (const entry of admin) expect(entry).toMatchObject({ mail: "stdout", confirmed: true, roleCommand: { text: ROLE_COMMAND, exitCode: 0 } });
    for (const entry of record.entries().filter((item) => item.profileId === "member")) expect(entry.roleCommand).toBeUndefined();
    // Nothing of the run is in the record or the output.
    const bytes = Buffer.from(JSON.stringify({ result, record: record.entries() }));
    expect(secrets.scan(bytes)).toBe(false);
    for (const account of material.accounts) { expect(bytes.includes(account.email)).toBe(false); expect(bytes.includes(account.password)).toBe(false); }
  }, 120_000);

  it("tells the register the confirmation link, and the token in it, before the browser opens it (FF rung 3)", async () => {
    const registered: string[] = [];
    const { result } = await runOnce({ mailer: "console", options: { register: (values) => { registered.push(...values.map((value) => value.value)); } } });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    const links = registered.filter((value) => /^http:\/\/127\.0\.0\.1:\d+\//u.test(value));
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => /confirm|verif|activat|token|validate/iu.test(link))).toBe(true);
    // The query's token is registered on its own, so a part printed alone is still caught.
    const token = new URL(links[0]!).searchParams.values().next().value;
    if (token !== undefined && token.length >= 8) expect(registered).toContain(token);
    expect(registered.every((value) => value.length >= 8)).toBe(true);
  }, 120_000);

  it("proves it with the confirmation mail read from a mailpit fake on the run's network", async () => {
    const mailpit = await startMailpitFake();
    const { result, record } = await runOnce({ mailer: "mailpit", mailpitUrl: mailpit.url });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(mailpit.delivered).toBe(4);
    expect(record.entries().every((entry) => entry.mail === "mailpit" && entry.confirmed)).toBe(true);
  }, 120_000);

  it("proves it with the mail read from a delivery directory (letter_opener or :file)", async () => {
    const { result, record } = await runOnce({ mailer: "dir" });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(record.entries().every((entry) => entry.mail === "dir")).toBe(true);
  }, 120_000);

  it("is not proven when no role command is given: the admin stays a member and never sees the button (control)", async () => {
    // No command: the admin stays a member, so the admin never sees the button on the change. The check does not pass.
    const { result } = await runOnce({ mailer: "console", roleCommands: {} });
    expect(result.proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  }, 120_000);

  it("says couldn't check when the confirmation mail never comes", async () => {
    const { result } = await runOnce({ mailer: "console", mailSource: { kind: "stdout", read: () => "" }, options: { mailTimeoutMs: 200 } });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  }, 120_000);

  it("records the role command and what it said, without the run's email, when the runner itself throws", async () => {
    const { result, record } = await runOnce({ mailer: "console", options: { runCommand: async (command) => { throw new Error(`spawn failed: ${command}`); } } });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    const entry = record.entries().find((item) => item.profileId === "admin");
    expect(entry?.roleCommand).toMatchObject({ text: ROLE_COMMAND, exitCode: -1 });
    expect(entry?.roleCommand?.error).toContain("<email>");
    expect(entry?.roleCommand?.error).not.toMatch(/rovara-admin-/u);
  }, 120_000);

  it("says couldn't check when the role command fails", async () => {
    const { result, record } = await runOnce({ mailer: "console", roleCommands: { admin: "node ../no-such-command.mjs {{email}}" } });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    expect(record.entries().find((entry) => entry.profileId === "admin")?.roleCommand).toMatchObject({ exitCode: 1 });
  }, 120_000);

  it("says couldn't check, and reads no mail, when the mail source is outside the run's network", async () => {
    const { result } = await runOnce({ mailer: "console", mailSource: { kind: "mailpit", baseUrl: "https://mail.customer.example" } });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  }, 120_000);

});
