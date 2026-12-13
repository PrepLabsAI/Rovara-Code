// R3-3 (RUNG3-SPIKE-1210.md section 4): the path-(c) helpers, one per stack. Each test builds a small app in a temp folder (the app's own libraries are stand-ins that keep the real wire format where the test can check it:
// `jose` verifies the JWTs, the repo's own `cookie-signature` verifies the express-session cookie, real Django is used when the machine has it), runs the helper through the minter, and checks:
//   - the session is valid for that app, minted with the run's secret and for the role's account;
//   - the minted value is a session secret of the run (the register finds it, and `redact` removes it);
//   - the helper is gone after the run, the test folder is as it was, the helper's text holds no value of the run, and nothing was left in the checkout;
//   - a failure reads "couldn't check", with no message from the helper.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { jwtVerify } from "jose";
import type { Browser } from "playwright-core";
import { afterAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_WORDS, SignedInRecipeSchema, type AuthFacts, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { runSignedInCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import {
  createNodeSandboxRunner, createSignedInMinter, externalServiceNames, sessionPathOf, SIGNED_IN_HELPER_NAME, signedInGrantLabel, signedInHelperSource, signedInMinterFor, SignedInMintError, signedInStackOf, SIGNED_IN_STACKS,
  sweepStaleSignedInHelpers, type SandboxRunner, type SignedInSandboxServices, type SignedInStack,
} from "../../packages/verifier/src/executor/signed-in-minters.js";
import { createSignedInRunMaterial, createSignedInSecrets, type SignedInRunMaterial } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";

const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });
const require = createRequire(import.meta.url);
const cookieSignature = require("cookie-signature") as { unsign(value: string, secret: string): string | false };

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const SECRET_ENV: Record<SignedInStack, string> = { "django-session": "SECRET_KEY", "nextauth-jwt": "NEXTAUTH_SECRET", "nextauth-db": "NEXTAUTH_SECRET", "express-jwt": "JWT_SECRET", "express-session-db": "SESSION_SECRET" };
const COOKIE: Record<SignedInStack, string> = { "django-session": "sessionid", "nextauth-jwt": "authjs.session-token", "nextauth-db": "next-auth.session-token", "express-jwt": "token", "express-session-db": "connect.sid" };
const recipeFor = (stack: SignedInStack): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "c", secretEnv: SECRET_ENV[stack], sessionCookieName: COOKIE[stack], roles, network: "internal", egress: "none",
});

type Files = Readonly<Record<string, string>>;
/** A checkout in a temp folder, with a data folder the app and the helper share (`ROVARA_DATA_DIR`). */
async function makeApp(files: Files): Promise<{ cwd: string; data: string }> {
  const root = await mkdtemp(join(tmpdir(), "mint-"));
  roots.push(root);
  const cwd = join(root, "app");
  const data = join(root, "data");
  await mkdir(data, { recursive: true });
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(cwd, path)), { recursive: true }); await writeFile(join(cwd, path), text); }
  return { cwd, data };
}
const tree = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile()).map((item) => join(item.parentPath, item.name).slice(dir.length + 1)).sort();

type Spy = { wrote: { path: string; content: string }[]; ran: { command: string; args: readonly string[]; env: Readonly<Record<string, string>>; existedWhenRun: boolean; listing: string[] }[] };
/** The real runner, watched: what was written, and what the folder held at the moment the helper ran. */
function spyRunner(spy: Spy, over: Partial<SandboxRunner> = {}): SandboxRunner {
  const real = createNodeSandboxRunner();
  return {
    ...real,
    writeFile: async (path, content) => { spy.wrote.push({ path, content }); await real.writeFile(path, content); },
    run: async (input) => { spy.ran.push({ command: input.command, args: input.args, env: input.env, existedWhenRun: existsSync(String(input.args[0])), listing: await readdir(dirname(String(input.args[0]))) }); return real.run(input); },
    ...over,
  };
}

type Mint = { value: string; name: string; material: SignedInRunMaterial; secrets: ReturnType<typeof createSignedInSecrets>; spy: Spy; appDir: string; data: string };
/** What the sandbox recipe gives the helper by default: its own database and settings, on names of the run's own network. */
const sandboxOf = (stack: SignedInStack): SignedInSandboxServices => (stack === "django-session"
  ? { djangoSettingsModule: "proj.settings" }
  : { databaseUrl: "postgres://app:app@db:5432/app", redisUrl: "redis://cache:6379", serviceHosts: ["db", "cache"] });
async function mintFor(stack: SignedInStack, files: Files, input: { role?: "admin" | "member"; roleRef?: string; runner?: Partial<SandboxRunner>; python?: string; extraEnv?: Record<string, string>; sandbox?: SignedInSandboxServices; seed?: (data: string, email: string) => Promise<void> } = {}): Promise<Mint & { minter: ReturnType<typeof createSignedInMinter>; roleRef: string }> {
  const app = await makeApp(files);
  const recipe = recipeFor(stack);
  const material = createSignedInRunMaterial(recipe);
  const secrets = createSignedInSecrets(material);
  const found = recipe.roles.find((item) => item.profileId === (input.role ?? "admin"))!;
  const role = input.roleRef === undefined ? found : { ...found, roleRef: input.roleRef };
  const account = material.accounts.find((item) => item.profileId === role.profileId)!;
  await input.seed?.(app.data, account.email);
  const spy: Spy = { wrote: [], ran: [] };
  const appEnv = { ...signedInAppEnv(recipe, material, 4317), ROVARA_DATA_DIR: app.data, ...input.extraEnv };
  const minter = createSignedInMinter({ stack, cwd: app.cwd, secrets, appEnv, sandbox: input.sandbox ?? sandboxOf(stack), runner: spyRunner(spy, input.runner), ...(input.python === undefined ? {} : { commands: { python: input.python } }) });
  const cookie = await minter({ recipe, role, account, signingSecret: material.signingSecret });
  return { ...cookie, material, secrets, spy, appDir: app.cwd, data: app.data, minter, roleRef: role.roleRef };
}

/** Everything the three checks have in common, after any run that got as far as a helper. */
async function expectNothingLeft(mint: { spy: Spy; appDir: string }, before: string[]) {
  expect(mint.spy.wrote).toHaveLength(1);
  const written = mint.spy.wrote[0]!;
  expect(SIGNED_IN_HELPER_NAME.test(written.path.split("/").at(-1)!)).toBe(true);
  expect(existsSync(written.path)).toBe(false);
  expect(await tree(mint.appDir)).toEqual(before);
  expect(existsSync(join(mint.appDir, "test"))).toBe(false);
}
function expectRegistered(mint: Pick<Mint, "secrets" | "value">) {
  expect(mint.secrets.scan(Buffer.from(mint.value))).toBe(true);
  expect(mint.secrets.redact(`Cookie: ${mint.value}; extra`)).not.toContain(mint.value);
}
function expectHelperHoldsNoValueOfTheRun(mint: Pick<Mint, "spy" | "material" | "value">) {
  const text = mint.spy.wrote[0]!.content;
  for (const value of [mint.material.signingSecret!, mint.value, ...mint.material.accounts.flatMap((account) => [account.password, account.email])]) expect(text.includes(value)).toBe(false);
  // The values travel in the environment of the process, never in its arguments.
  const ran = mint.spy.ran[0]!;
  expect(ran.args).toHaveLength(1);
  expect(ran.env[SECRET_ENV_OF(ran.env)]).toBe(mint.material.signingSecret);
  expect(ran.existedWhenRun).toBe(true);
  expect(ran.listing.filter((name) => SIGNED_IN_HELPER_NAME.test(name))).toHaveLength(1);
}
const SECRET_ENV_OF = (env: Readonly<Record<string, string>>) => env["ROVARA_MINT_SECRET_ENV"]!;

// ---- stand-ins for the app's own libraries -------------------------------------------------------------------------------------------------------------
/** The files without the connect-pg-simple store. */
const withoutPgStore = (files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).filter(([name]) => name !== "node_modules/connect-pg-simple/index.js" && name !== "node_modules/connect-pg-simple/package.json"));
const JWT_STAND_IN = String.raw`const crypto = require("node:crypto");
const b64 = (data) => Buffer.from(data).toString("base64url");
function sign(payload, secret, options) {
  const now = Math.floor(Date.now() / 1000);
  const body = Object.assign({ iat: now, exp: now + 3600 }, payload);
  const head = b64(JSON.stringify({ alg: options && options.algorithm || "HS256", typ: "JWT" }));
  const text = head + "." + b64(JSON.stringify(body));
  return text + "." + crypto.createHmac("sha256", secret).update(text).digest("base64url");
}
module.exports = { sign };
`;
const nextAuthJwtStandIn = JWT_STAND_IN.replace("module.exports = { sign };", 'module.exports = { encode: async ({ token, secret, salt, maxAge }) => sign(Object.assign({}, token, { saltSeen: salt, exp: Math.floor(Date.now() / 1000) + maxAge }), secret) };');
const DATA_FILE = String.raw`const fs = require("node:fs");
const path = require("node:path");
const file = path.join(process.env.ROVARA_DATA_DIR, "db.json");
const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return { users: [], sessions: [], pg: [], redis: {} }; } };
const write = (db) => fs.writeFileSync(file, JSON.stringify(db));
`;
const PRISMA_STAND_IN = DATA_FILE + String.raw`class PrismaClient {
  constructor() {
    this.user = {
      findUnique: async ({ where }) => read().users.find((u) => u.email === where.email) || null,
      create: async ({ data }) => { const db = read(); const row = Object.assign({ id: "u" + (db.users.length + 1) }, data); db.users.push(row); write(db); return row; },
    };
    this.session = { create: async ({ data }) => { const db = read(); db.sessions.push(data); write(db); return data; } };
  }
  async $disconnect() {}
}
module.exports = { PrismaClient };
`;
const PG_STAND_IN = DATA_FILE + String.raw`class Pool {
  constructor(options) { this.url = options.connectionString; }
  async query(text, values) {
    const db = read();
    if (/^SELECT id FROM/.test(text)) return { rows: db.users.filter((u) => u.email === values[0]).map((u) => ({ id: u.id })) };
    if (/^INSERT INTO/.test(text)) { db.pg.push({ text, sid: values[0], sess: JSON.parse(values[1]), expire: values[2] }); write(db); return { rows: [] }; }
    throw new Error("unexpected query");
  }
  async end() {}
}
module.exports = { Pool };
`;
const IOREDIS_STAND_IN = DATA_FILE + String.raw`class Redis {
  constructor(url) { this.url = url; }
  async set(key, value, mode, ttl) { const db = read(); db.redis[key] = { value: JSON.parse(value), mode, ttl }; write(db); return "OK"; }
  disconnect() {}
}
module.exports = Redis;
`;
const seedUser = (id: string) => async (data: string, email: string) => { await writeFile(join(data, "db.json"), JSON.stringify({ users: [{ id, email }], sessions: [], pg: [], redis: {} })); };
const readDb = async (data: string) => JSON.parse(await readFile(join(data, "db.json"), "utf8")) as { users: { id: string; email: string; role?: string }[]; sessions: { sessionToken: string; userId: string; expires: string }[]; pg: { sid: string; sess: { passport: { user: string } } }[]; redis: Record<string, { value: { passport: { user: string } }; mode: string; ttl: number }> };
const pkg = (name: string) => JSON.stringify({ name, version: "0.0.0", main: "index.js" });

// ---- the five stacks -----------------------------------------------------------------------------------------------------------------------------------

describe("express-jwt", () => {
  const files = { "package.json": "{}", "node_modules/jsonwebtoken/package.json": pkg("jsonwebtoken"), "node_modules/jsonwebtoken/index.js": JWT_STAND_IN, "src/server.js": "// the app" };
  it("mints a JWT the app's secret verifies, for the role's account, registered and cleaned up", async () => {
    const before = ["node_modules/jsonwebtoken/index.js", "node_modules/jsonwebtoken/package.json", "package.json", "src/server.js"];
    for (const role of ["admin", "member"] as const) {
      const mint = await mintFor("express-jwt", files, { role });
      expect(mint.name).toBe("token");
      const verified = await jwtVerify(mint.value, new TextEncoder().encode(mint.material.signingSecret), { algorithms: ["HS256"] });
      expect(verified.payload).toMatchObject({ email: mint.material.accounts.find((a) => a.profileId === role)!.email, role, roles: [role] });
      expect(typeof verified.payload.sub).toBe("string");
      await expect(jwtVerify(mint.value, new TextEncoder().encode("another-secret-0123456789abcdef0123"))).rejects.toThrow();
      expectRegistered(mint);
      expectHelperHoldsNoValueOfTheRun(mint);
      await expectNothingLeft(mint, before);
    }
  });
});

describe("nextauth-jwt", () => {
  const filesOf = (version: string) => ({ "package.json": "{}", "node_modules/next-auth/package.json": JSON.stringify({ name: "next-auth", version, main: "index.js" }), "node_modules/next-auth/jwt.js": nextAuthJwtStandIn });
  it("mints a token with the app's own encode, salted with the cookie name for Auth.js v5, carrying the role", async () => {
    const mint = await mintFor("nextauth-jwt", filesOf("5.0.0-beta.25"), { role: "admin" });
    expect(mint.name).toBe("authjs.session-token");
    const verified = await jwtVerify(mint.value, new TextEncoder().encode(mint.material.signingSecret));
    expect(verified.payload).toMatchObject({ email: mint.material.accounts[0]!.email, role: "admin", saltSeen: "authjs.session-token" });
    expectRegistered(mint);
    expectHelperHoldsNoValueOfTheRun(mint);
    await expectNothingLeft(mint, ["node_modules/next-auth/jwt.js", "node_modules/next-auth/package.json", "package.json"]);
  });
  it("uses no salt for next-auth v4, whose own getToken decodes with none", async () => {
    const mint = await mintFor("nextauth-jwt", filesOf("4.24.11"), { role: "member" });
    const verified = await jwtVerify(mint.value, new TextEncoder().encode(mint.material.signingSecret));
    expect(verified.payload).toMatchObject({ role: "member", saltSeen: "" });
  });
});

describe("nextauth-db", () => {
  const files = { "package.json": "{}", "node_modules/@prisma/client/package.json": pkg("@prisma/client"), "node_modules/@prisma/client/index.js": PRISMA_STAND_IN };
  const before = ["node_modules/@prisma/client/index.js", "node_modules/@prisma/client/package.json", "package.json"];
  it("creates the user and a Session row through the app's own Prisma client; the cookie is the session token", async () => {
    const mint = await mintFor("nextauth-db", files, { role: "admin" });
    expect(mint.name).toBe("next-auth.session-token");
    const db = await readDb(mint.data);
    const user = db.users.find((item) => item.email === mint.material.accounts[0]!.email)!;
    expect(user).toMatchObject({ role: "admin" });
    expect(db.sessions).toEqual([{ sessionToken: mint.value, userId: user.id, expires: expect.any(String) as unknown }]);
    expect(new Date(db.sessions[0]!.expires).getTime()).toBeGreaterThan(Date.now());
    expectRegistered(mint);
    expectHelperHoldsNoValueOfTheRun(mint);
    await expectNothingLeft(mint, before);
  });
  it("uses the user the seed already made", async () => {
    const mint = await mintFor("nextauth-db", files, { role: "member", seed: seedUser("seeded-7") });
    const db = await readDb(mint.data);
    expect(db.users).toHaveLength(1);
    expect(db.sessions[0]).toMatchObject({ userId: "seeded-7", sessionToken: mint.value });
  });
});

describe("express-session-db", () => {
  const pgFiles = { "package.json": "{}", "node_modules/pg/package.json": pkg("pg"), "node_modules/pg/index.js": PG_STAND_IN, "node_modules/connect-pg-simple/package.json": pkg("connect-pg-simple"), "node_modules/connect-pg-simple/index.js": "module.exports = {};" };
  const env = {};
  it("inserts the session row and sets the cookie `s:` plus the HMAC of the id, as cookie-signature reads it (connect-pg-simple)", async () => {
    const mint = await mintFor("express-session-db", pgFiles, { role: "admin", seed: seedUser("42"), extraEnv: env });
    expect(mint.name).toBe("connect.sid");
    const decoded = decodeURIComponent(mint.value);
    expect(decoded.startsWith("s:")).toBe(true);
    const sid = cookieSignature.unsign(decoded.slice(2), mint.material.signingSecret!);
    expect(sid).not.toBe(false);
    expect(cookieSignature.unsign(decoded.slice(2), "another-secret-0123456789abcdef0123")).toBe(false);
    const db = await readDb(mint.data);
    expect(db.pg).toHaveLength(1);
    expect(db.pg[0]).toMatchObject({ sid, sess: { passport: { user: "42" } } });
    expectRegistered(mint);
    // The URL-encoded and the decoded spelling are both registered.
    expect(mint.secrets.scan(Buffer.from(decoded))).toBe(true);
    expectHelperHoldsNoValueOfTheRun(mint);
    await expectNothingLeft(mint, ["node_modules/connect-pg-simple/index.js", "node_modules/connect-pg-simple/package.json", "node_modules/pg/index.js", "node_modules/pg/package.json", "package.json"]);
  });
  it("writes the session to Redis for connect-redis", async () => {
    const files = { ...pgFiles, "node_modules/connect-redis/package.json": pkg("connect-redis"), "node_modules/connect-redis/index.js": "module.exports = {};", "node_modules/ioredis/package.json": pkg("ioredis"), "node_modules/ioredis/index.js": IOREDIS_STAND_IN };
    const redisFiles = withoutPgStore(files);
    const mint = await mintFor("express-session-db", redisFiles, { role: "member", seed: seedUser("9"), extraEnv: env });
    const sid = cookieSignature.unsign(decodeURIComponent(mint.value).slice(2), mint.material.signingSecret!);
    const db = await readDb(mint.data);
    expect(Object.keys(db.redis)).toEqual([`sess:${String(sid)}`]);
    expect(db.redis[`sess:${String(sid)}`]).toMatchObject({ value: { passport: { user: "9" } }, mode: "EX", ttl: 3600 });
  });
  it("is couldn't check when the user is not in the app's users table, and when the store is one it cannot write", async () => {
    await expect(mintFor("express-session-db", pgFiles, { extraEnv: env })).rejects.toMatchObject({ code: "helper_failed", helperCode: "no_user" });
    const noStore = withoutPgStore(pgFiles);
    await expect(mintFor("express-session-db", noStore, { seed: seedUser("1"), extraEnv: env })).rejects.toMatchObject({ code: "helper_failed", helperCode: "store_not_supported" });
  });
});

// A stand-in for Django, small, in the shape of the calls the helper makes. The real Django is tested below when this machine has it.
const FAKE_DJANGO: Files = {
  "django/__init__.py": "def setup():\n    pass\n",
  "django/conf/__init__.py": "import os\nclass _S:\n    SESSION_ENGINE = 'session_engine'\n    AUTHENTICATION_BACKENDS = ['app.backends.ModelBackend']\n    DATABASES = {'default': {'HOST': os.environ.get('FAKE_SETTINGS_TARGET', '')}}\n\nsettings = _S()\n",
  "django/contrib/__init__.py": "",
  "django/contrib/auth/__init__.py": [
    "import hashlib, hmac, json, os", "SESSION_KEY = '_auth_user_id'", "BACKEND_SESSION_KEY = '_auth_user_backend'", "HASH_SESSION_KEY = '_auth_user_hash'",
    "_FILE = os.path.join(os.environ['ROVARA_DATA_DIR'], 'users.json')",
    "class _Pk:", "    def value_to_string(self, user): return str(user.id)",
    "class _Meta:", "    pk = _Pk()", "    def get_fields(self): return [type('F', (), {'name': n})() for n in ('id', 'email', 'username', 'password', 'is_staff', 'is_superuser')]",
    "class User:", "    USERNAME_FIELD = 'username'", "    EMAIL_FIELD = 'email'", "    _meta = _Meta()",
    "    def __init__(self, **row): self.__dict__.update(row); self._meta = _Meta(); self.groups = type('G', (), {'add': lambda *a: None})()",
    "    def get_session_auth_hash(self): return hmac.new(os.environ['SECRET_KEY'].encode(), (self.password or '').encode(), hashlib.sha256).hexdigest()",
    "    def save(self):", "        rows = [r for r in _rows() if r['id'] != self.id] + [{k: v for k, v in self.__dict__.items() if k in ('id', 'email', 'username', 'password', 'is_staff', 'is_superuser')}]",
    "        open(_FILE, 'w').write(json.dumps(rows))",
    "def _rows():", "    try: return json.loads(open(_FILE).read())", "    except Exception: return []",
    "class _Manager:", "    def filter(self, **where):", "        rows = [User(**r) for r in _rows() if all(r.get(k) == v for k, v in where.items())]", "        return type('Q', (), {'first': lambda s: rows[0] if rows else None})()",
    "    def create_user(self, **kw):", "        u = User(id=len(_rows()) + 1, is_staff=False, is_superuser=False, **kw); u.save(); return u",
    "User._default_manager = _Manager()", "def get_user_model(): return User",
  ].join("\n"),
  "django/contrib/auth/models.py": "class Group:\n    class objects:\n        @staticmethod\n        def filter(**kw): return type('Q', (), {'first': lambda s: None})()\n",
  "session_engine.py": [
    "import json, os, secrets", "class SessionStore(dict):", "    session_key = None",
    "    def save(self):", "        self.session_key = secrets.token_hex(16)", "        os.makedirs(os.path.join(os.environ['ROVARA_DATA_DIR'], 'sessions'), exist_ok=True)",
    "        open(os.path.join(os.environ['ROVARA_DATA_DIR'], 'sessions', self.session_key), 'w').write(json.dumps(dict(self)))",
  ].join("\n"),
};
const havePython = (() => { try { execFileSync("python3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const realPython = process.env["ROVARA_TEST_DJANGO_PYTHON"] ?? "python3";
const haveDjango = (() => { try { execFileSync(realPython, ["-c", "import django"], { stdio: "ignore" }); return true; } catch { return false; } })();

describe.skipIf(!havePython)("django-session", () => {
  const before = Object.keys(FAKE_DJANGO).map((path) => path).sort();
  it("creates the user through the user model and saves a session with the three auth keys, through the app's own SESSION_ENGINE", async () => {
    const mint = await mintFor("django-session", FAKE_DJANGO, { role: "admin" });
    expect(mint.name).toBe("sessionid");
    const session = JSON.parse(await readFile(join(mint.data, "sessions", mint.value), "utf8")) as Record<string, string>;
    const users = JSON.parse(await readFile(join(mint.data, "users.json"), "utf8")) as { id: number; username: string; email: string; password: string; is_staff: boolean; is_superuser: boolean }[];
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ username: mint.material.accounts[0]!.email, email: mint.material.accounts[0]!.email, is_staff: true, is_superuser: false });
    expect(mint.minter.flagsOf("admin")).toEqual(["is_staff"]);
    expect(mint.minter.grantLabelOf("admin", "admin")).toBe("admin (Django staff)");
    expect(session).toMatchObject({ _auth_user_id: String(users[0]!.id), _auth_user_backend: "app.backends.ModelBackend" });
    expect(session["_auth_user_hash"]).toBe(createHashHmac(mint.material.signingSecret!, users[0]!.password));
    expectRegistered(mint);
    expectHelperHoldsNoValueOfTheRun(mint);
    await expectNothingLeft(mint, before);
  });
  it("is couldn't check, with only a code word, when the app cannot start", async () => {
    const broken = { ...FAKE_DJANGO, "django/__init__.py": "def setup():\n    raise RuntimeError('SECRET_KEY=hunter2-in-a-message')\n" };
    const error = await mintFor("django-session", broken).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SignedInMintError);
    expect(error).toMatchObject({ code: "helper_failed", helperCode: "app_not_ready" });
    expect(JSON.stringify(error)).not.toContain("hunter2");
    expect((error as Error).message).toBe("couldn't check: the sign-in helper could not make a session");
  });
});
// In process, never a `node -e ... <key>` child: a generated key that starts with "-" would be read as a node flag.
const createHashHmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");

describe("the test's own HMAC helper", () => {
  it("takes a key that starts with a dash, as a random signing secret sometimes does (it was once passed to `node -e` and read as a node flag)", () => {
    expect(createHashHmac("-e", "text")).toMatch(/^[0-9a-f]{64}$/);
    expect(createHashHmac("--inspect=1", "text")).toBe(createHmac("sha256", "--inspect=1").update("text").digest("hex"));
  });
});

/** Real Django (6.x here), a project with the auth, contenttypes and sessions apps and a SQLite file: the helper's session must be accepted by Django's own `get_user`. */
describe.skipIf(!haveDjango)("django-session, with the real Django", () => {
  const project: Files = {
    "proj/__init__.py": "",
    "proj/settings.py": [
      "import os", "SECRET_KEY = os.environ['SECRET_KEY']", "INSTALLED_APPS = ['django.contrib.contenttypes', 'django.contrib.auth', 'django.contrib.sessions']",
      "DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.path.join(os.environ['ROVARA_DATA_DIR'], 'db.sqlite3')}}",
      "SESSION_ENGINE = os.environ.get('DJ_ENGINE', 'django.contrib.sessions.backends.db')", "DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'", "USE_TZ = True",
    ].join("\n"),
  };
  const check = `import sys, django\ndjango.setup()\nfrom importlib import import_module\nfrom django.conf import settings\nfrom django.contrib.auth import get_user\nclass R: pass\nr = R()\nr.session = import_module(settings.SESSION_ENGINE).SessionStore(sys.argv[1])\nu = get_user(r)\nprint(u.is_authenticated, getattr(u, 'email', ''), getattr(u, 'is_staff', False))\n`;
  for (const engine of ["django.contrib.sessions.backends.db", "django.contrib.sessions.backends.signed_cookies"]) {
    it(`is accepted by Django's own get_user (${engine.split(".").at(-1)!})`, async () => {
      const app = await makeApp(project);
      const recipe = recipeFor("django-session");
      const material = createSignedInRunMaterial(recipe);
      const secrets = createSignedInSecrets(material);
      const appEnv = { ...signedInAppEnv(recipe, material, 4317), ROVARA_DATA_DIR: app.data, DJANGO_SETTINGS_MODULE: "proj.settings", DJ_ENGINE: engine };
      const run = (args: string[]) => execFileSync(realPython, args, { cwd: app.cwd, env: { PATH: process.env["PATH"]!, PYTHONPATH: app.cwd, ...appEnv, SECRET_KEY: material.signingSecret! } }).toString();
      run(["-m", "django", "migrate", "-v", "0"]);
      const minter = createSignedInMinter({ stack: "django-session", cwd: app.cwd, secrets, appEnv, commands: { python: realPython }, runner: createNodeSandboxRunner() });
      const before = await tree(app.cwd);
      for (const role of recipe.roles) {
        const account = material.accounts.find((item) => item.profileId === role.profileId)!;
        const cookie = await minter({ recipe, role, account, signingSecret: material.signingSecret });
        await writeFile(join(app.data, "check.py"), check);
        const out = run([join(app.data, "check.py"), cookie.value]).trim();
        expect(out).toBe(`True ${account.email} ${role.roleRef === "admin" ? "True" : "False"}`);
        expect(secrets.scan(Buffer.from(cookie.value))).toBe(true);
      }
      expect(await tree(app.cwd)).toEqual(before);
      // A key that is not the run's key does not make the session valid.
      const wrong = execFileSync(realPython, [join(app.data, "check.py"), "x"], { cwd: app.cwd, env: { PATH: process.env["PATH"]!, PYTHONPATH: app.cwd, ...appEnv, SECRET_KEY: "another-secret-0123456789abcdef0123" } }).toString().trim();
      expect(wrong.startsWith("False")).toBe(true);
    }, 60_000);
  }
});

// ---- the shared rules ---------------------------------------------------------------------------------------------------------------------------------

describe("the minter's rules, on the express-jwt helper", () => {
  const files = { "package.json": "{}", "node_modules/jsonwebtoken/package.json": pkg("jsonwebtoken"), "node_modules/jsonwebtoken/index.js": JWT_STAND_IN };
  const secretCheck = (error: unknown, mint?: { material: SignedInRunMaterial }) => { if (mint) expect(JSON.stringify(error)).not.toContain(mint.material.signingSecret!); };

  it("removes the helper and the test folder it made when the helper fails, and keeps a test folder the app already had", async () => {
    const withTests = { ...files, "test/app.test.js": "// the app's own test", "node_modules/jsonwebtoken/index.js": "module.exports = { sign() { throw new Error('boom ' + process.env.JWT_SECRET); } };" };
    const spy: Spy = { wrote: [], ran: [] };
    const app = await makeApp(withTests);
    const recipe = recipeFor("express-jwt");
    const material = createSignedInRunMaterial(recipe);
    const secrets = createSignedInSecrets(material);
    const before = await tree(app.cwd);
    const minter = createSignedInMinter({ stack: "express-jwt", cwd: app.cwd, secrets, appEnv: { ...signedInAppEnv(recipe, material, 4317), ROVARA_DATA_DIR: app.data }, runner: spyRunner(spy) });
    const error = await minter({ recipe, role: roles[0]!, account: material.accounts[0]!, signingSecret: material.signingSecret }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "SignedInMintError", code: "helper_failed", helperCode: "mint_failed" });
    expect((error as Error).message).not.toContain("boom");
    secretCheck(error, { material });
    expect(existsSync(spy.wrote[0]!.path)).toBe(false);
    expect(await tree(app.cwd)).toEqual(before);
    expect(await readdir(join(app.cwd, "test"))).toEqual(["app.test.js"]);
  });

  it("fails the mint when the helper cannot be removed", async () => {
    const error = await mintFor("express-jwt", files, { runner: { removeFile: async () => { throw new Error("EPERM"); } } }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "cleanup_failed" });
  });

  it("is couldn't check for a helper that does not answer in time, one that answers with no session, and a run with no secret", async () => {
    const slow = { ...files, "node_modules/jsonwebtoken/index.js": "module.exports = { sign() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); } };" };
    const app = await makeApp(slow);
    const recipe = recipeFor("express-jwt");
    const material = createSignedInRunMaterial(recipe);
    const secrets = createSignedInSecrets(material);
    const minter = createSignedInMinter({ stack: "express-jwt", cwd: app.cwd, secrets, appEnv: {}, timeoutMs: 1_000, runner: createNodeSandboxRunner() });
    await expect(minter({ recipe, role: roles[0]!, account: material.accounts[0]!, signingSecret: material.signingSecret })).rejects.toMatchObject({ code: "timeout" });
    await expect(mintFor("express-jwt", files, { runner: { run: async () => ({ code: 0, timedOut: false, stdout: "ROVARA_MINT_OK {\"value\":\"has a space in it\"}\n", stderr: "" }) } })).rejects.toMatchObject({ code: "bad_output" });
    await expect(mintFor("express-jwt", files, { runner: { run: async () => ({ code: 0, timedOut: false, stdout: "some log line\n", stderr: "" }) } })).rejects.toMatchObject({ code: "bad_output" });
    await expect(minter({ recipe, role: roles[0]!, account: material.accounts[0]!, signingSecret: undefined })).rejects.toMatchObject({ code: "no_secret" });
  });

  it("drops what the app prints around the helper's line, and never lets a helper's own words into an error", async () => {
    const noisy = { ...files, "node_modules/jsonwebtoken/index.js": JWT_STAND_IN + "\nconsole.log('app log that holds ' + process.env.JWT_SECRET);\n" };
    const mint = await mintFor("express-jwt", noisy);
    expect(mint.value.split(".")).toHaveLength(3);
    const failing = { ...files, "node_modules/jsonwebtoken/index.js": "console.error('ROVARA_MINT_ERR:Bad words with the secret ' + process.env.JWT_SECRET); process.exit(3);" };
    const error = await mintFor("express-jwt", failing).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "helper_failed", helperCode: undefined });
  });

  it("refuses a stack that has no helper, and has no minter for one", () => {
    expect(() => createSignedInMinter({ stack: "rails-cookie" as SignedInStack, cwd: "/x", secrets: createSignedInSecrets({ signingSecret: "s", accounts: [] }), appEnv: {}, runner: createNodeSandboxRunner() })).toThrow();
    expect(signedInMinterFor({ library: "express-session", stack: "express", sessionKind: "memory" }, { cwd: "/x", secrets: createSignedInSecrets({ signingSecret: "s", accounts: [] }), appEnv: {}, runner: createNodeSandboxRunner() })).toBeUndefined();
  });
});

describe.skipIf(!havePython)("django-session: the flags a role gets", () => {
  const flagsFor = async (roleRef: string, sandbox: SignedInSandboxServices = sandboxOf("django-session")) => {
    const mint = await mintFor("django-session", FAKE_DJANGO, { roleRef, role: "admin", sandbox });
    const users = JSON.parse(await readFile(join(mint.data, "users.json"), "utf8")) as { is_staff: boolean; is_superuser: boolean }[];
    return { flags: mint.minter.flagsOf("admin"), user: users[0]!, label: mint.minter.grantLabelOf("admin", roleRef) };
  };
  it("admin and staff are staff users and not superusers; owner has no flag", async () => {
    expect(await flagsFor("admin")).toMatchObject({ flags: ["is_staff"], user: { is_staff: true, is_superuser: false }, label: "admin (Django staff)" });
    expect(await flagsFor("staff")).toMatchObject({ flags: ["is_staff"], user: { is_staff: true, is_superuser: false } });
    expect(await flagsFor("owner")).toMatchObject({ flags: [], user: { is_staff: false, is_superuser: false }, label: "owner (Django no staff or superuser flag)" });
    expect(await flagsFor("member")).toMatchObject({ flags: [] });
  });
  it("makes a superuser only for an explicit superuser role, or an app whose admin role is the superuser", async () => {
    expect(await flagsFor("superuser")).toMatchObject({ flags: ["is_staff", "is_superuser"], label: "superuser (Django staff and superuser)" });
    expect(await flagsFor("admin", { ...sandboxOf("django-session"), adminIsSuperuser: true })).toMatchObject({ flags: ["is_staff", "is_superuser"] });
    expect(await flagsFor("staff", { ...sandboxOf("django-session"), adminIsSuperuser: true })).toMatchObject({ flags: ["is_staff"] });
  });
  it("words the grant for a stack that sets no flag as a role claim", () => {
    expect(signedInGrantLabel("express-jwt", "admin", [])).toBe("admin (role claim)");
  });
});

describe("the sandbox's own services only", () => {
  const jwtFiles = { "package.json": "{}", "node_modules/jsonwebtoken/package.json": pkg("jsonwebtoken"), "node_modules/jsonwebtoken/index.js": JWT_STAND_IN };
  const dbFiles = { "package.json": "{}", "node_modules/@prisma/client/package.json": pkg("@prisma/client"), "node_modules/@prisma/client/index.js": PRISMA_STAND_IN };

  it("sets DATABASE_URL, REDIS_URL and the Django settings from the sandbox recipe, over anything else", async () => {
    const mint = await mintFor("nextauth-db", dbFiles, { extraEnv: { DATABASE_URL: "postgres://localhost/ambient", REDIS_URL: "redis://localhost:6379" } });
    expect(mint.spy.ran[0]!.env["DATABASE_URL"]).toBe("postgres://app:app@db:5432/app");
    expect(mint.spy.ran[0]!.env["REDIS_URL"]).toBe("redis://cache:6379");
    expect(mint.spy.ran[0]!.env["ROVARA_MINT_ALLOWED_HOSTS"]).toBe("app,localhost,127.0.0.1,::1,[::1],db,cache");
    const django = await mintFor("django-session", FAKE_DJANGO, {});
    expect(django.spy.ran[0]!.env["DJANGO_SETTINGS_MODULE"]).toBe("proj.settings");
  });

  it.each([
    ["a database URL", { DATABASE_URL: "postgres://u:p@prod-db.example.com:5432/app" }],
    ["a bare database host", { PGHOST: "db.eu-west-1.rds.amazonaws.com" }],
    ["a redis URL", { REDIS_URL: "rediss://cache.example.net:6380" }],
    ["a service URL of another name", { API_URL: "https://api.thirdparty.io/v1" }],
  ])("refuses the mint, writing nothing, when the env names %s outside the sandbox", async (_name, extra) => {
    const spy: Spy = { wrote: [], ran: [] };
    const app = await makeApp(jwtFiles);
    const recipe = recipeFor("express-jwt");
    const material = createSignedInRunMaterial(recipe);
    const secrets = createSignedInSecrets(material);
    const minter = createSignedInMinter({ stack: "express-jwt", cwd: app.cwd, secrets, appEnv: { ...signedInAppEnv(recipe, material, 4317), ...extra }, runner: spyRunner(spy) });
    const error = await minter({ recipe, role: roles[0]!, account: material.accounts[0]!, signingSecret: material.signingSecret }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "SignedInMintError", code: "external_service", message: "couldn't check: the sign-in helper would reach a database or service outside Rovara's sandbox, which is not allowed" });
    expect(spy.wrote).toEqual([]);
    expect(spy.ran).toEqual([]);
    expect(await tree(app.cwd)).toEqual(["node_modules/jsonwebtoken/index.js", "node_modules/jsonwebtoken/package.json", "package.json"]);
  });

  it("refuses an external database named only in the checkout's own env file, but not a value the sandbox already overrides", async () => {
    await expect(mintFor("nextauth-db", { ...dbFiles, ".env": "DATABASE_URL=postgres://u:p@prod.example.com/app\nDIRECT_URL=\"postgres://u:p@prod.example.com/app\"\n" }, {})).resolves.toBeDefined();
    await expect(mintFor("nextauth-db", { ...dbFiles, ".env.local": "# comment\nREPLICA_DATABASE_URL=postgres://u:p@prod.example.com/app\n" }, {})).rejects.toMatchObject({ code: "external_service" });
    await expect(mintFor("nextauth-db", { ...dbFiles, ".env": "DB_HOST=prod.example.com\n" }, {})).rejects.toMatchObject({ code: "external_service" });
    await expect(mintFor("nextauth-db", { ...dbFiles, ".env": "STRIPE_API_URL=https://api.stripe.com\nDATABASE_URL=postgres://db/app\n" }, {})).resolves.toBeDefined();
  });

  it("is couldn't check, not a guess, when a stack that writes to a database is not told which one", async () => {
    await expect(mintFor("nextauth-db", dbFiles, { sandbox: {} })).rejects.toMatchObject({ code: "no_sandbox_service" });
    await expect(mintFor("django-session", FAKE_DJANGO, { sandbox: {} })).rejects.toMatchObject({ code: "no_sandbox_service" });
  });

  it("refuses a Django whose own settings name a database host outside the sandbox", async () => {
    await expect(mintFor("django-session", FAKE_DJANGO, { extraEnv: { FAKE_SETTINGS_TARGET: "prod-db.example.com" } })).rejects.toMatchObject({ code: "helper_failed", helperCode: "external_database" });
    await expect(mintFor("django-session", FAKE_DJANGO, { extraEnv: { FAKE_SETTINGS_TARGET: "db" }, sandbox: { djangoSettingsModule: "proj.settings", serviceHosts: ["db"] } })).resolves.toBeDefined();
    await expect(mintFor("django-session", FAKE_DJANGO, { extraEnv: { FAKE_SETTINGS_TARGET: "/var/run/postgresql" } })).resolves.toBeDefined();
  });

  it("names hosts the way the egress rule does, plus bare database hosts", () => {
    expect(externalServiceNames({ PGHOST: "pg.example.com", DB_HOST: "db", REDIS_HOST: "127.0.0.1", MY_URL: "http://app:4317/x" }, ["db"])).toEqual(["PGHOST"]);
  });
});

describe("helpers left behind by a stopped run", () => {
  const files = { "package.json": "{}", "node_modules/jsonwebtoken/package.json": pkg("jsonwebtoken"), "node_modules/jsonwebtoken/index.js": JWT_STAND_IN };
  const stale = "rovara-session-mint-0123456789abcdef.cjs";

  it("the name pattern is the one the login-bypass guard's own helper-name rule also matches, and is exact", () => {
    expect(SIGNED_IN_HELPER_NAME.test(stale)).toBe(true);
    expect(SIGNED_IN_HELPER_NAME.test("rovara-session-mint-0123456789abcdef.py")).toBe(true);
    for (const name of ["rovara-session-mint-xyz.cjs", "rovara-session-mint-0123456789abcdef.js", "rovara-mint-0123456789abcdef.cjs", "my-session-mint-0123456789abcdef.cjs"]) expect(SIGNED_IN_HELPER_NAME.test(name)).toBe(false);
    // N4's SESSION_HELPER_NAME (login-bypass guard): /^\.?rovara[-_.]?(?:test[-_.]?)?(?:session|sign[-_]?in|login|auth|cookie)(?:[-_.][^/]*)?$/iu
    expect(/^\.?rovara[-_.]?(?:test[-_.]?)?(?:session|sign[-_]?in|login|auth|cookie)(?:[-_.][^/]*)?$/iu.test(stale)).toBe(true);
  });

  it("the first mint of a run removes stale helpers, keeps the app's own test files, and removes a folder that held only helpers", async () => {
    const withStale = { ...files, [`test/${stale}`]: "// left by a killed run", "test/rovara-session-mint-fedcba9876543210.py": "# left by a killed run", "test/app.test.js": "// the app's own test" };
    const mint = await mintFor("express-jwt", withStale, {});
    expect(await readdir(join(mint.appDir, "test"))).toEqual(["app.test.js"]);
    const only = await mintFor("express-jwt", { ...files, [`test/${stale}`]: "// left by a killed run" }, {});
    expect(existsSync(join(only.appDir, "test"))).toBe(false);
  });

  it("sweeps on its own, for the caller to run before it publishes; a folder without helpers is left as it was", async () => {
    const app = await makeApp({ ...files, [`test/${stale}`]: "x", "test/other.js": "y" });
    expect(await sweepStaleSignedInHelpers({ cwd: app.cwd, runner: createNodeSandboxRunner() })).toBe(1);
    expect(await readdir(join(app.cwd, "test"))).toEqual(["other.js"]);
    expect(await sweepStaleSignedInHelpers({ cwd: app.cwd, runner: createNodeSandboxRunner() })).toBe(0);
    const empty = await makeApp({ ...files, "test/.gitkeep": "" });
    expect(await sweepStaleSignedInHelpers({ cwd: empty.cwd, runner: createNodeSandboxRunner() })).toBe(0);
    expect(await readdir(join(empty.cwd, "test"))).toEqual([".gitkeep"]);
    expect(await sweepStaleSignedInHelpers({ cwd: join(app.cwd, "nowhere"), runner: createNodeSandboxRunner() })).toBe(0);
  });

  it("a stale helper that cannot be removed fails the mint as couldn't check", async () => {
    await expect(mintFor("express-jwt", { ...files, [`test/${stale}`]: "x" }, { runner: { removeFile: async () => { throw new Error("EPERM"); } } })).rejects.toMatchObject({ code: "cleanup_failed" });
  });
});

describe("helper texts", () => {
  it("are plain text with no value of any run in them, and the same text every time", () => {
    for (const stack of SIGNED_IN_STACKS) {
      const one = signedInHelperSource(stack);
      expect(one).toEqual(signedInHelperSource(stack));
      expect(one.source).toContain("ROVARA_MINT_ERR:");
      expect(one.source).not.toMatch(/process\.env\.(?:NEXTAUTH_SECRET|JWT_SECRET|SESSION_SECRET|AUTH_SECRET)\b/u);
      expect(one.source).not.toMatch(/(?:console\.log|print)\(/u);
      expect(one.source).not.toMatch(/https?:\/\//u);
    }
  });
});

// ---- choosing the path ---------------------------------------------------------------------------------------------------------------------------------

describe("which stack and which session path", () => {
  const auth = (library: string, stack: string, sessionKind: AuthFacts["sessionKind"], signUp = false): AuthFacts => ({ library, stack, sessionKind, env: [], signUp, repoLogin: [], confirmed: true });
  const table: [string, AuthFacts, SignedInStack | undefined, "b" | "c" | undefined][] = [
    ["Django, database sessions", auth("django.contrib.auth", "django", "db"), "django-session", "c"],
    ["Django, signed cookies", auth("django.contrib.auth", "django", "cookie-store"), "django-session", "c"],
    ["Django, in-memory cache sessions, with allauth sign-up", auth("django-allauth", "django", "memory", true), undefined, "b"],
    ["NextAuth, JWT", auth("next-auth", "nextjs", "jwt"), "nextauth-jwt", "c"],
    ["NextAuth, database adapter", auth("next-auth", "nextjs", "db"), "nextauth-db", "c"],
    ["Express, JWT", auth("jsonwebtoken", "express", "jwt"), "express-jwt", "c"],
    ["Express with Passport, JWT", auth("passport", "express", "jwt"), "express-jwt", "c"],
    ["Express with express-session and a database store", auth("express-session", "express", "db"), "express-session-db", "c"],
    ["Express with Passport and a database store", auth("passport", "node", "db"), "express-session-db", "c"],
    ["Express, MemoryStore, with a sign-up", auth("express-session", "express", "memory", true), undefined, "b"],
    ["Express, MemoryStore, no sign-up", auth("express-session", "express", "memory"), undefined, undefined],
    ["Express, cookie-session", auth("cookie-session", "express", "cookie-store", true), undefined, "b"],
    ["Rails with Devise, cookie store", auth("devise", "rails", "cookie-store", true), undefined, "b"],
    ["Rails with Devise, database store", auth("devise", "rails", "db", true), undefined, "b"],
    ["a hosted provider", auth("clerk", "nextjs", "hosted", true), undefined, undefined],
  ];
  it.each(table)("%s", (_name, facts, stack, path) => {
    expect(signedInStackOf(facts)).toBe(stack);
    expect(sessionPathOf(facts)).toBe(path);
  });
  it("has no stack and no path for an app whose auth was not read", () => {
    expect(signedInStackOf(undefined)).toBeUndefined();
    expect(sessionPathOf(undefined)).toBeUndefined();
  });
});

// ---- the run's own words ------------------------------------------------------------------------------------------------------------------------------

describe("a mint that fails reads as couldn't check, through R3-2's driver and run", () => {
  it("is `sign_in_failed` with the fixed sentence, and nothing of the helper or the run in the output", async () => {
    const recipe = recipeFor("express-jwt");
    const material = createSignedInRunMaterial(recipe);
    const secrets = createSignedInSecrets(material);
    const app = await makeApp({ "package.json": "{}" }); // no jsonwebtoken here: the helper cannot start
    const minter = createSignedInMinter({ stack: "express-jwt", cwd: app.cwd, secrets, appEnv: { ...signedInAppEnv(recipe, material, 4317), ROVARA_DATA_DIR: app.data }, runner: createNodeSandboxRunner() });
    const context = { route: async () => undefined, addCookies: async () => undefined, close: async () => undefined, storageState: async () => ({ cookies: [], origins: [] }) };
    const browser = { newContext: async () => context } as unknown as Browser;
    const driver = createChromiumSignedInDriver({ browser, origin: "http://app:4317", app: { start: async () => "ready", stop: async () => undefined }, accounts: material.accounts, signingSecret: material.signingSecret, minter });
    const exportButton = { role: "button", name: "Export CSV" } as const;
    const assertions: SignedInPageAssertion[] = [
      { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton }, { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
      { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } }, { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
    ];
    const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
    const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: 'Admins see an "Export CSV" button on the orders page and members do not.', appEnv: signedInAppEnv(recipe, material, 4317), secrets, driver });
    expect(result.proof).toEqual({ status: "couldnt_check", reason: "sign_in_failed", sentence: SIGNED_IN_WORDS.sign_in_failed });
    expect(result.proof.sentence.startsWith("Couldn't check")).toBe(true);
    expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "failed", assertions: {} });
    expect(secrets.scan(Buffer.from(JSON.stringify(result)))).toBe(false);
    expect(await tree(app.cwd)).toEqual(["package.json"]);
  });
});
