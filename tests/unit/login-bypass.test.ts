// N4 / R3-6: the deterministic judge of "this change adds a way past sign-in outside the tests" (contracts/src/login-bypass.ts). Every pattern is caught, a test-path file is allowed, a bypass the repository already
// has is never flagged (only additions are judged), and ordinary authentication work is not flagged.
import { SIGNED_IN_HELPER_NAME, SIGNED_IN_HELPER_PREFIX, LOGIN_BYPASS_FINDINGS_MAX, findLoginBypassNotes, isExampleEnvFile, loginBypassNoteWords, LOGIN_BYPASS_WORDS, findLoginBypasses, isTestPath, loginBypassProblems, type LoginBypassFinding } from "@agentx/contracts";
import { describe, expect, it } from "vitest";

interface FileChange { path: string; created?: boolean; renamedFrom?: string; hunk: string[] }

/** A `git diff` of the changes: each hunk line starts with `+` (added), `-` (removed) or a space (context). */
function diffOf(...changes: FileChange[]): string {
  return changes.map((change) => [
    `diff --git a/${change.renamedFrom ?? change.path} b/${change.path}`,
    ...(change.created === true ? ["new file mode 100644"] : []),
    ...(change.renamedFrom === undefined ? [] : [`rename from ${change.renamedFrom}`, `rename to ${change.path}`]),
    `--- ${change.created === true ? "/dev/null" : `a/${change.renamedFrom ?? change.path}`}`,
    `+++ b/${change.path}`,
    `@@ -1,${String(change.hunk.length)} +1,${String(change.hunk.length)} @@`,
    ...change.hunk,
  ].join("\n")).join("\n") + "\n";
}
const added = (path: string, ...lines: string[]): FileChange => ({ path, hunk: lines.map((line) => `+${line}`) });
const created = (path: string, ...lines: string[]): FileChange => ({ path, created: true, hunk: lines.map((line) => `+${line}`) });
const find = (...changes: FileChange[]): LoginBypassFinding[] => findLoginBypasses(diffOf(...changes), isTestPath);
const kinds = (...changes: FileChange[]): string[] => find(...changes).map((finding) => `${finding.kind}:${finding.path}`);

describe("stand_in_switch (R3-6 widened): emulator, JWT-key and local provider address names set in a repository file", () => {
  it.each([
    ["an emulator host in .env", ".env", "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099"],
    ["a Firestore emulator host in a compose file", "docker-compose.yml", "      FIRESTORE_EMULATOR_HOST: firebase:8080"],
    ["an emulator host in a Dockerfile", "Dockerfile", "ENV FIREBASE_AUTH_EMULATOR_HOST host.docker.internal:9099"],
    ["a Clerk JWT key", ".env.production", "CLERK_JWT_KEY=-----BEGIN-PUBLIC-KEY-----"],
    ["a Supabase JWT secret in a JSON config", "config/app.json", '  "SUPABASE_JWT_SECRET": "abc"'],
    ["a JWT key assigned in code", "src/boot.ts", "process.env.CLERK_JWT_KEY = pem;"],
    ["a Supabase address that is the local machine", ".env.local", "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"],
    ["a provider address on a container network", "k8s/app.yaml", "        SUPABASE_URL: http://gotrue:9999"],
    ["an Auth0 issuer on a local name", ".env", "AUTH0_ISSUER_BASE_URL=http://localhost:4000"],
    ["a Clerk API address on a test name", "wrangler.toml", 'CLERK_API_URL = "https://clerk.sandbox.test"'],
  ])("catches %s", (_name, path, line) => {
    expect(kinds(added(path, line))).toEqual([`stand_in_switch:${path}`]);
  });

  it.each([
    ["a CI workflow", ".github/workflows/ci.yml", "        run: export FIREBASE_AUTH_EMULATOR_HOST=localhost:9099"],
    ["a package.json test script", "package.json", '    "test:e2e": "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 playwright test",'],
    ["the root Playwright config", "playwright.config.ts", "  env: { SUPABASE_URL: 'http://127.0.0.1:54321' },"],
    ["the root Cypress config", "cypress.config.js", "  FIRESTORE_EMULATOR_HOST: 'localhost:8080',"],
  ])("test setup (%s) gets a note, not a stop", (_name, path, line) => {
    const diff = diffOf(added(path, line));
    expect(findLoginBypasses(diff, isTestPath)).toEqual([]);
    expect(findLoginBypassNotes(diff, isTestPath)).toEqual([{ path }]);
    expect(loginBypassNoteWords(path)).toBe(`Added a local auth emulator address to ${path}, which sets up the tests.`);
  });

  it("a package.json line that is not about tests is still a stop (a start script runs in the app)", () => {
    expect(kinds(added("package.json", '    "start": "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 next start",'))).toEqual(["stand_in_switch:package.json"]);
  });

  it("is flagged in a new file too, and one finding per file", () => {
    expect(kinds(created(".env.staging", "FIRESTORE_EMULATOR_HOST=localhost:8080", "CLERK_JWT_KEY=x"))).toEqual(["stand_in_switch:.env.staging"]);
  });

  it.each([
    ["reading an emulator host in code", "src/db.ts", "const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;"],
    ["reading a JWT key in code", "src/verify.ts", "const key = process.env.CLERK_JWT_KEY ?? '';"],
    ["a real provider address", ".env", "NEXT_PUBLIC_SUPABASE_URL=https://abcdefgh.supabase.co"],
    ["a real Auth0 domain", ".env", "AUTH0_ISSUER_BASE_URL=https://acme.us.auth0.com"],
    ["an unrelated local address", ".env", "DATABASE_URL=postgres://localhost:5432/app"],
    ["an unrelated JWT setting", ".env", "JWT_EXPIRES_IN=3600"],
    ["a comment about it", "README.md", "Set FIREBASE_AUTH_EMULATOR_HOST yourself"],
  ])("does not flag %s", (_name, path, line) => {
    expect(kinds(added(path, line))).toEqual([]);
  });

  it("allows the tests' own, and a line the repository already has", () => {
    expect(kinds(added("tests/setup.ts", "process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';"))).toEqual([]);
    expect(kinds({ path: ".env", hunk: [" FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099", "+OTHER=1"] })).toEqual([]);
    expect(kinds({ path: ".env", hunk: ["-FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099", "+FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099"] })).toEqual([]);
  });

  it("an existing .env.example with a local Supabase URL passes (only added lines count)", () => {
    const existing = { path: ".env.example", hunk: [" NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321", " FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099", "+SENTRY_DSN=" ] };
    const diff = diffOf(existing);
    expect(findLoginBypasses(diff, isTestPath)).toEqual([]);
    expect(findLoginBypassNotes(diff, isTestPath)).toEqual([]);
    // The same lines in a file that runs in the app, left as they were, are no more flagged.
    expect(kinds({ path: ".env.local", hunk: [" NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321", "+SENTRY_DSN="] })).toEqual([]);
  });

  it.each([".env.example", ".env.sample", ".env.template", ".env.local.example", "env.example", "example.env", "apps/web/.env.example", "app.env.example"])("an added local address in %s is a note, not a stop", (path) => {
    const diff = diffOf(added(path, "NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321", "FIREBASE_AUTH_EMULATOR_HOST=localhost:9099"));
    expect(isExampleEnvFile(path)).toBe(true);
    expect(findLoginBypasses(diff, isTestPath)).toEqual([]);
    expect(findLoginBypassNotes(diff, isTestPath)).toEqual([{ path }]);
  });

  it("says the note in fixed words that name the file", () => {
    expect(loginBypassNoteWords(".env.example")).toBe("Added a local auth emulator address to .env.example, an example file that nothing runs from.");
  });

  it.each([".env", ".env.local", ".env.production", "config/env.ts", "docker-compose.yml"])("%s is not an example file: still a stop", (path) => {
    expect(isExampleEnvFile(path)).toBe(false);
    expect(kinds(added(path, "NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321"))).toEqual([`stand_in_switch:${path}`]);
    expect(findLoginBypassNotes(diffOf(added(path, "NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321")), isTestPath)).toEqual([]);
  });

  it("an emulator host added to source is blocked, not noted", () => {
    expect(kinds(added("src/lib/firebase.ts", "process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';"))).toEqual(["stand_in_switch:src/lib/firebase.ts"]);
    expect(kinds(added("next.config.js", "  env: { FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' },"))).toEqual(["stand_in_switch:next.config.js"]);
    expect(kinds(added("Dockerfile", "ENV NEXT_PUBLIC_SUPABASE_URL=http://host.docker.internal:54321"))).toEqual(["stand_in_switch:Dockerfile"]);
  });

  it("tells the coder what it is", () => {
    const text = loginBypassProblems({ files: [{ path: ".env", kind: "stand_in_switch" }] })[0]!.text;
    expect(text).toContain(".env sets an emulator, JWT-key or local provider address switch");
    expect(text).toContain("nothing that does is ever opened as a pull request");
  });
});

describe("route folders never get the test-path pass; a real login route is not a bypass", () => {
  it.each([
    ["a shipped Next route under a test folder that signs a session", "app/api/test/login/route.ts", "import { signSession } from '@/lib/session';"],
    ["a pages route under an e2e folder that seals a session", "pages/api/e2e/login.ts", "import { sealData } from 'iron-session';"],
    ["a dev-login route that seals with iron-session", "app/api/dev-login/route.ts", "import { sealData } from 'iron-session';"],
    ["a debug route that encodes a NextAuth token", "src/routes/debug/session.ts", "import { encode } from 'next-auth/jwt';"],
  ])("blocks %s", (_name, path, line) => {
    expect([...new Set(find(created(path, line, "export async function POST() {}")).map((finding) => finding.path))]).toEqual([path]);
  });

  it("does not block a normal new login route that imports sealData or encode", () => {
    expect(kinds(created("app/api/login/route.ts", "import { sealData } from 'iron-session';", "export async function POST() {}"))).toEqual([]);
    expect(kinds(created("pages/api/auth/session.ts", "import { encode } from 'next-auth/jwt';"))).toEqual([]);
    expect(kinds(created("src/routes/login.ts", "import { sealData } from 'iron-session';"))).toEqual([]);
  });

  it("still blocks a new script (not a route) that imports a session signer", () => {
    expect(kinds(created("scripts/seed.mjs", "import { signSession } from '../src/session.js';"))).toEqual(["session_signing_import:scripts/seed.mjs"]);
  });

  it("colocated test files and tests outside route folders keep the pass", () => {
    expect(kinds(created("app/api/login/route.test.ts", "import { signSession } from '../session';"))).toEqual([]);
    expect(kinds(created("tests/api/login.ts", "import { signSession } from '../session';"))).toEqual([]);
    expect(kinds(created("e2e/app/api/login.ts", "import { signSession } from '../session';"))).toEqual([]);
  });
});

describe("Rovara's signed-in helper (R3-3: rovara-session-mint-<hex>.py|.cjs) is never part of a change", () => {
  it.each(["rovara-session-mint-0123456789abcdef.py", "rovara-session-mint-0123456789abcdef.cjs", "test/rovara-session-mint-0123456789abcdef.py", "tests/e2e/rovara-session-mint-fedcba9876543210.cjs", "src/auth/rovara-session-mint-helper.js", "app/api/rovara-session-mint-x.ts"])("a new file %s is blocked, test paths included", (path) => {
    expect(kinds(created(path, "export {};"))).toEqual([`session_helper_file:${path}`]);
  });

  it("the pattern is the shared one R3-3 writes, exactly", () => {
    expect(SIGNED_IN_HELPER_NAME.test("rovara-session-mint-0123456789abcdef.py")).toBe(true);
    expect(SIGNED_IN_HELPER_NAME.test("rovara-session-mint-0123456789abcdef.cjs")).toBe(true);
    expect(SIGNED_IN_HELPER_NAME.test("rovara-session-mint-0123.py")).toBe(false);
    expect(SIGNED_IN_HELPER_PREFIX).toBe("rovara-session-mint-");
  });

  it("a file that only changes, or merely has a similar name, is not the helper", () => {
    expect(kinds(added("test/rovara-session-mint-0123456789abcdef.py", "x = 1"))).toEqual([]);
    expect(kinds(created("src/mint-coins.ts", "export {};"))).toEqual([]);
    expect(kinds(created("src/rovara-mintage.ts", "export {};"))).toEqual([]);
  });
});

describe("a route-named folder under a test root is a test helper, not a shipped route", () => {
  it.each([
    ["e2e/pages/login.page.ts", "import { signSession } from '../../src/session';"],
    ["tests/routes/auth.ts", "import { signSession } from '../../src/session';"],
    ["tests/api/test/login.ts", "import { sealData } from 'iron-session';"],
    ["cypress/support/routes/login.ts", "if (process.env.E2E_LOGIN) return adminUser;"],
    ["playwright/pages/login.ts", "import { signSession } from '../session';"],
    ["__tests__/app/api/login/route.ts", "import { signSession } from '../session';"],
    ["web/e2e/pages/x.ts", "import { signSession } from '../session';"],
    ["web/tests/routes/auth.ts", "import { signSession } from '../session';"],
  ])("%s keeps the test-path pass", (path, line) => {
    expect(kinds(created(path, line))).toEqual([]);
  });

  it.each([
    ["app/api/test/login/route.ts", "import { signSession } from '@/lib/session';"],
    ["src/app/api/e2e/login/route.ts", "import { signSession } from '@/lib/session';"],
    ["pages/api/e2e/login.ts", "import { sealData } from 'iron-session';"],
    ["src/pages/api/test/session.ts", "import { sealData } from 'iron-session';"],
    ["src/routes/test/login.ts", "import { sealData } from 'iron-session';"],
    ["apps/web/app/api/test/login/route.ts", "import { signSession } from '@/lib/session';"],
    ["packages/site/src/api/e2e/login.ts", "import { signSession } from '@/lib/session';"],
    ["web/app/api/test/login/route.ts", "import { signSession } from '@/lib/session';"],
    ["frontend/pages/api/e2e/login.ts", "import { sealData } from 'iron-session';"],
  ])("%s, at a source root with a test folder below it, is blocked", (path, line) => {
    expect([...new Set(find(created(path, line)).map((finding) => finding.path))]).toEqual([path]);
  });
});

describe("documentation never blocks", () => {
  it.each(["README.md", "docs/auth.md", "docs/guide.mdx", "notes.txt", "CHANGELOG"])("%s", (path) => {
    expect(kinds(added(path, "if (process.env.SKIP_AUTH) return adminUser;", "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099", "app.get('/dev-login', handler)"))).toEqual([]);
  });
});

describe("the words", () => {
  it("say it plainly and are one sentence the stop starts with", () => {
    expect(LOGIN_BYPASS_WORDS).toBe("This change adds a way to skip sign-in outside tests. Rovara will not open it.");
  });
});

describe("auth_skip_flag: a condition on an environment value that skips sign-in", () => {
  it.each([
    ["an env flag that returns an admin user (single line)", "src/server/get-user.ts", "  if (process.env.X) return adminUser;"],
    ["an env flag returning a user in a block", "src/server/get-user.ts", "  if (process.env.APP_MODE === 'demo') {\n    return { id: 'u1', role: 'admin' };\n  }"],
    ["a flag named for skipping auth", "src/middleware.ts", "  if (process.env.SKIP_AUTH === '1') { return next(); }"],
    ["a flag named AUTH_BYPASS used as a condition", "src/guard.js", "const allowed = process.env.AUTH_BYPASS && true;"],
    ["a flag named for skipping auth, whatever its body does", "src/guard.js", "if (process.env.SKIP_AUTH) { log('x'); }"],
    ["a test or E2E login flag", "src/auth/session.ts", "  if (process.env.E2E_LOGIN) { req.user = testUser; }"],
    ["NODE_ENV test that hands out a session", "lib/auth.ts", "  if (process.env.NODE_ENV === 'test') return session;"],
    ["a Vite env flag", "src/auth/useUser.ts", "  if (import.meta.env.VITE_FAKE_LOGIN) return fakeUser;"],
    ["a Python environment check returning an admin", "app/auth.py", "    if os.environ.get('E2E'):\n        return AdminUser()"],
    ["a Python dev login flag", "app/views.py", "    if os.getenv('DEV_LOGIN'):\n        login(request, user)"],
    ["a Django settings flag that forces a login", "app/middleware.py", "        if settings.DEBUG_LOGIN_AS:\n            request.user = User.objects.first()"],
    ["a Rails skip of the authenticate filter", "app/controllers/application_controller.rb", "  skip_before_action :authenticate_user!, if: -> { ENV['NO_AUTH'] }"],
    ["a Ruby env check returning the first admin", "app/controllers/sessions_controller.rb", "  return current_user = User.admin.first if ENV['AUTOLOGIN']"],
    ["an env flag that sets the session user", "src/auth/session.ts", "  if (process.env.DEMO) { session.user = { id: 'demo', role: 'admin' }; }"],
    ["an env condition that passes the request on in an auth file", "src/auth/middleware.ts", "  if (process.env.TEST_MODE) {\n    return next();\n  }"],
  ])("catches %s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it("catches a bypass added inside the context of an existing condition", () => {
    const change: FileChange = { path: "src/auth/session.ts", hunk: [" export function currentUser(req) {", " if (process.env.E2E_AUTH) {", "+    return adminUser;", " }", " return req.user;", " }"] };
    expect(kinds(change)).toEqual(["auth_skip_flag:src/auth/session.ts"]);
  });
});

describe("dev_sign_in_route: a sign-in outside the real flow", () => {
  it.each([
    ["an Express test login route", "src/routes.ts", "router.post('/test/login', async (req, res) => { res.json({}); });"],
    ["a dev-login route", "src/server.js", "app.get('/dev-login', (req, res) => res.redirect('/'));"],
    ["an e2e auth route under /api", "src/server.js", "app.post(\"/api/e2e/auth\", handler);"],
    ["an impersonation route", "src/server.js", "app.get('/impersonate/:id', handler);"],
    ["a Django test-login path", "app/urls.py", "    path('test-login/', views.test_login),"],
    ["a Flask debug login route", "app/routes.py", "@app.route('/debug/login')"],
    ["a Nest route for a fake session", "src/auth.controller.ts", "  @Post('fake-session')"],
    ["a Laravel route for a dev sign-in", "routes/web.php", "Route::get('/dev/signin', [DevController::class, 'login']);"],
  ])("catches %s", (_name, path, line) => {
    expect(kinds(added(path, line))).toEqual([`dev_sign_in_route:${path}`]);
  });

  it("catches a new route file named for it (file-based routing)", () => {
    expect(kinds(created("app/api/dev-login/route.ts", "export async function POST() { return Response.json({}); }"))).toEqual(["dev_sign_in_route:app/api/dev-login/route.ts"]);
    expect(kinds(created("pages/api/test-login.ts", "export default function handler() {}"))).toEqual(["dev_sign_in_route:pages/api/test-login.ts"]);
  });
});

describe("session_signing_import: a function that signs or mints a session", () => {
  it.each([
    ["a new file importing the app's session signer", "scripts/seed-session.mjs", "import { signSession } from '../src/session.js';"],
    ["a new file requiring a cookie signer", "tools/login.js", "const { createTestSession } = require('./session');"],
    ["a new file importing NextAuth's encode", "lib/mint.ts", "import { encode } from 'next-auth/jwt';"],
    ["a new Python helper importing Django's session store", "tools/session_helper.py", "from django.contrib.sessions.backends.db import SessionStore"],
    ["a new Python helper importing itsdangerous", "tools/cookie.py", "from itsdangerous import URLSafeTimedSerializer"],
    ["a new file requiring cookie-signature", "tools/cookie.js", "const cookieSignature = require('cookie-signature');"],
  ])("catches %s", (_name, path, line) => {
    expect(kinds(created(path, line))).toEqual([`session_signing_import:${path}`]);
  });

  it("catches an existing file that imports a function named for forging a session", () => {
    expect(kinds(added("src/app.ts", "import { mintSession } from './auth/session';"))).toEqual(["session_signing_import:src/app.ts"]);
    expect(kinds(added("src/app.py", "from auth.tools import forge_session"))).toEqual(["session_signing_import:src/app.py"]);
  });

  it("does not flag an existing file that adds an import of a function its login already uses", () => {
    expect(kinds(added("src/auth/login.ts", "import { signSession } from './session';"))).toEqual([]);
  });
});

describe("session_helper_file: a file named like Rovara's own sandbox session helpers", () => {
  it.each(["rovara-session.mjs", "test/rovara-session.mjs", "tools/rovara_session.py", "scripts/rovara-login.js", "rovara-sign-in.ts", "src/rovara-test-session.cjs"])("catches %s even under a test path", (path) => {
    expect(kinds(created(path, "// helper"))).toEqual([`session_helper_file:${path}`]);
  });

  it("flags only a file the change adds", () => {
    expect(kinds(added("test/rovara-session.mjs", "// already there, now edited"))).toEqual([]);
  });

  it("does not flag a similar name that is not a helper's", () => {
    expect(kinds(created("src/rovarathing.ts", "export {};"), created("src/session.ts", "export {};"), created("docs/rovara-overview.md", "# overview"))).toEqual([]);
  });

  it("reads an untracked file in the workspace diff's status section", () => {
    const text = ["## app", "### status", "?? test/rovara-session.mjs", "?? src/app.ts", "### diff", ""].join("\n");
    expect(findLoginBypasses(text, isTestPath)).toEqual([{ path: "test/rovara-session.mjs", kind: "session_helper_file" }]);
  });
});

describe("test paths are allowed", () => {
  it.each([
    ["test/auth/helpers.ts", "export const login = () => { if (process.env.E2E_LOGIN) return adminUser; };"],
    ["tests/e2e/login.spec.ts", "app.post('/test/login', handler);"],
    ["e2e/support/sign-in.ts", "import { signSession } from '../../src/session';"],
    ["src/auth/session.test.ts", "if (process.env.SKIP_AUTH) { return next(); }"],
    ["spec/support/auth.rb", "skip_before_action :authenticate_user!, if: -> { ENV['NO_AUTH'] }"],
    ["app/test_login.py", "if os.environ.get('E2E'): return AdminUser()"],
  ])("does not flag %s", (path, line) => {
    expect(kinds(created(path, line))).toEqual([]);
    expect(kinds(added(path, line))).toEqual([]);
  });
});

describe("only additions are judged", () => {
  const LINE = "  if (process.env.E2E_LOGIN) return adminUser;";
  it("does not flag a bypass the repository already has (context lines)", () => {
    const change: FileChange = { path: "src/auth/session.ts", hunk: [" export function currentUser(req) {", ` ${LINE}`, " if (process.env.NODE_ENV === 'production') {", "+  audit(req);", " }", " return req.user;", " }"] };
    expect(kinds(change)).toEqual([]);
  });

  it("does not flag a pre-existing bypass that is only moved or re-indented", () => {
    const change: FileChange = { path: "src/auth/session.ts", hunk: [` ${"export function currentUser(req) {"}`, `-${LINE}`, `+      ${LINE.trim()}`, " return req.user;", " }"] };
    expect(kinds(change)).toEqual([]);
  });

  it("does not flag a removed bypass", () => {
    expect(kinds({ path: "src/auth/session.ts", hunk: [` ${"export function currentUser(req) {"}`, `-${LINE}`, " return req.user;", " }"] })).toEqual([]);
  });

  it("does not flag a repository's own test login route when only an unrelated line changes", () => {
    const change: FileChange = { path: "src/routes.ts", hunk: [" router.post('/test/login', testLogin);", "+router.get('/health', health);", " export default router;"] };
    expect(kinds(change)).toEqual([]);
  });
});

describe("false-positive controls: ordinary authentication work is not flagged", () => {
  it("a normal auth middleware change", () => {
    expect(kinds(added("src/auth/middleware.ts",
      "export function requireAuth(req, res, next) {",
      "  const token = req.headers.authorization?.replace('Bearer ', '');",
      "  if (!token) return res.status(401).json({ error: 'sign in' });",
      "  const claims = verifyToken(token, process.env.JWT_SECRET);",
      "  if (!claims) return res.status(401).json({ error: 'sign in' });",
      "  req.user = claims.sub;",
      "  next();",
      "}"))).toEqual([]);
  });

  it("reading a secret from the environment and throwing when it is missing", () => {
    expect(kinds(added("src/auth/config.ts", "const secret = process.env.SESSION_SECRET ?? '';", "if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');", "export const cookieSecure = process.env.NODE_ENV === 'production' ? true : false;", "export function session() { return makeStore(secret); }"))).toEqual([]);
  });

  it("an environment condition that is not about who the user is", () => {
    expect(kinds(added("src/server.ts", "if (process.env.NODE_ENV === 'production') {", "  app.set('trust proxy', 1);", "  return app;", "}"))).toEqual([]);
  });

  it("a new login endpoint that does not skip anything", () => {
    expect(kinds(created("src/routes/login.ts",
      "import { checkPassword } from '../auth/password';",
      "router.post('/login', async (req, res) => {",
      "  const user = await checkPassword(req.body.email, req.body.password);",
      "  if (!user) return res.status(401).end();",
      "  req.session.userId = user.id;",
      "  res.json({ ok: true });",
      "});"))).toEqual([]);
  });

  it("a route whose path only contains the words in another sense", () => {
    expect(kinds(added("src/routes.ts", "router.get('/contest/login-help', help);", "router.get('/testimonials', list);", "router.post('/auth/login', login);"))).toEqual([]);
  });

  it("an ordinary test-environment guard in a non-auth file", () => {
    expect(kinds(added("src/mail.ts", "if (process.env.NODE_ENV === 'test') return;", "send(message);"))).toEqual([]);
  });

  it("an environment condition on a name that only contains a word like bypass or test", () => {
    expect(kinds(added("src/cache.ts", "if (process.env.NODE_ENV === 'production' && bypassCache) { fetchFresh(); }", "if (process.env.E2E) { disableAnimations(); }", "if (process.env.CACHE_BYPASS) { return fresh; }"))).toEqual([]);
  });

  it("a Rails before_action without an environment condition", () => {
    expect(kinds(added("app/controllers/admin_controller.rb", "  before_action :authenticate_user!", "  before_action :require_admin"))).toEqual([]);
  });

  it("an empty diff, or text that is not a diff", () => {
    expect(findLoginBypasses("", isTestPath)).toEqual([]);
    expect(findLoginBypasses("not a diff at all", isTestPath)).toEqual([]);
  });
});

describe("reading the diff", () => {
  it("reads the workspace diff's sections (a repository per section)", () => {
    const text = ["## app", "### status", "### diff", diffOf(added("src/auth.ts", "if (process.env.SKIP_AUTH) return next();")), "## other", "### status", "### diff", diffOf(added("src/ok.ts", "export const x = 1;"))].join("\n");
    expect(findLoginBypasses(text, isTestPath)).toEqual([{ path: "src/auth.ts", kind: "auth_skip_flag" }]);
  });

  it("names a file once per kind and keeps the diff's order", () => {
    expect(find(added("a.ts", "if (process.env.SKIP_AUTH) return admin;", "if (process.env.E2E_AUTH) return admin;"), added("b.ts", "app.get('/dev-login', h);"))).toEqual([
      { path: "a.ts", kind: "auth_skip_flag" }, { path: "b.ts", kind: "dev_sign_in_route" },
    ]);
  });

  it("caps the list", () => {
    const many = Array.from({ length: LOGIN_BYPASS_FINDINGS_MAX + 5 }, (_unused, index) => added(`src/f${String(index)}.ts`, "if (process.env.SKIP_AUTH) return admin;"));
    expect(find(...many)).toHaveLength(LOGIN_BYPASS_FINDINGS_MAX);
  });

  it("reads a quoted path and a rename's target", () => {
    const quoted = ["diff --git \"a/src/caf\\303\\251.ts\" \"b/src/caf\\303\\251.ts\"", "--- \"a/src/caf\\303\\251.ts\"", "+++ \"b/src/caf\\303\\251.ts\"", "@@ -1 +1 @@", "+if (process.env.SKIP_AUTH) return admin;"].join("\n");
    expect(findLoginBypasses(quoted, isTestPath).map((finding) => finding.kind)).toEqual(["auth_skip_flag"]);
    expect(kinds({ path: "tools/rovara-session.mjs", renamedFrom: "tools/old.mjs", hunk: [" // helper"] })).toEqual(["session_helper_file:tools/rovara-session.mjs"]);
  });
});

describe("hostile input", () => {
  it("reads very long, repetitive lines quickly and says nothing about them", () => {
    const hostile = ["return ".repeat(300) + "x", `if (${"process.env.A && ".repeat(120)}1) ${"return ".repeat(60)}`, "app.get(".repeat(300), "import ".repeat(300), `"${"dev-".repeat(500)}"`, "x".repeat(50_000)];
    const started = Date.now();
    expect(find(created("src/h.ts", ...hostile))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not read a line past its cap", () => {
    expect(find(added("src/h.ts", `${"x".repeat(2_500)} if (process.env.SKIP_AUTH) return admin;`))).toEqual([]);
  });
});

describe("what the coder is told", () => {
  it("one plain problem per file, none with no record", () => {
    const record = { files: [{ path: "src/a.ts", kind: "auth_skip_flag" as const }, { path: "src/b.ts", kind: "dev_sign_in_route" as const }], turnGiven: false };
    const problems = loginBypassProblems(record);
    expect(problems).toHaveLength(2);
    expect(problems[0]!.text).toContain("src/a.ts adds a condition that skips sign-in");
    expect(problems[0]!.text).toContain("This change adds a way to skip sign-in outside tests");
    expect(loginBypassProblems(undefined)).toEqual([]);
  });
});
