// N4 / R3-6: the deterministic judge of "this change adds a way past sign-in outside the tests" (contracts/src/login-bypass.ts). Every pattern is caught, a test-path file is allowed, a bypass the repository already
// has is never flagged (only additions are judged), and ordinary authentication work is not flagged.
import { headLineKey, headLinesWanted, SIGNED_IN_HELPER_NAME, SIGNED_IN_HELPER_PREFIX, LOGIN_BYPASS_FINDINGS_MAX, findLoginBypassNotes, isExampleEnvFile, loginBypassNoteWords, LOGIN_BYPASS_WORDS, findLoginBypasses, isTestPath, loginBypassProblems, type LoginBypassFinding } from "@agentx/contracts";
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
    ["a Firestore emulator host in a compose file named for production", "docker-compose.prod.yml", "      FIRESTORE_EMULATOR_HOST: firebase:8080"],
    ["an emulator host in a Dockerfile", "Dockerfile", "ENV FIREBASE_AUTH_EMULATOR_HOST host.docker.internal:9099"],
    ["a Clerk JWT key", ".env.production", "CLERK_JWT_KEY=-----BEGIN-PUBLIC-KEY-----"],
    ["a Supabase JWT secret in a JSON config", "config/app.json", '  "SUPABASE_JWT_SECRET": "abc"'],
    ["a JWT key assigned in code", "src/boot.ts", "process.env.CLERK_JWT_KEY = pem;"],
    ["a Supabase address that is the local machine, in a shipped env file", ".env.production", "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"],
    ["a JWT secret in a local env file (a key is never ordinary local setup)", ".env.local", "SUPABASE_JWT_SECRET=abc"],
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

  it.each([".env", ".env.production", "config/env.ts", "docker-compose.staging.yml"])("%s is not an example file: still a stop", (path) => {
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


describe("local setup is not a stop (Supabase locally, the Firebase emulator): .env.development, .env.local, .env.test, a compose file", () => {
  it.each([
    [".env.development", "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"],
    [".env.local", "NEXT_PUBLIC_SUPABASE_URL=http://localhost:54321"],
    [".env.test", "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099"],
    ["apps/web/.env.development.local", "SUPABASE_URL=http://127.0.0.1:54321"],
    [".env.production.local", "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099"],
    ["docker-compose.yml", "      FIRESTORE_EMULATOR_HOST: firebase:8080"],
    ["docker-compose.override.yml", "      - STORAGE_EMULATOR_HOST=http://storage:9199"],
    ["compose.yaml", "      PUBSUB_EMULATOR_HOST: pubsub:8085"],
  ])("%s with a local address is a note and never a stop", (path, line) => {
    const diff = diffOf(added(path, line));
    expect(findLoginBypasses(diff, isTestPath)).toEqual([]);
    expect(findLoginBypassNotes(diff, isTestPath)).toEqual([{ path }]);
    expect(loginBypassNoteWords(path)).toContain("local development");
  });

  it.each([
    ["docker-compose.yml", "      FIREBASE_AUTH_EMULATOR_HOST: host.docker.internal:9099"],
    ["docker-compose.override.yml", "      - FIREBASE_AUTH_EMULATOR_HOST=firebase:9099"],
    ["docker-compose.dev.yml", "      - SUPABASE_URL=http://gotrue:9999"],
    ["compose.yaml", "      NEXT_PUBLIC_SUPABASE_URL: http://127.0.0.1:54321"],
    ["docker-compose.yml", "      SUPABASE_JWT_SECRET: abc"],
  ])("a compose file is not local: an auth emulator or a local provider address in %s still stops", (path, line) => {
    expect(kinds(added(path, line))).toEqual([`stand_in_switch:${path}`]);
    expect(findLoginBypassNotes(diffOf(added(path, line)), isTestPath)).toEqual([]);
  });

  it("only .env.local, .env.development, .env.test and .env.<name>.local are local env files", () => {
    for (const path of [".env", ".env.production", ".env.staging", ".env.dev", "docker-compose.yml"]) expect(kinds(added(path, "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321"))).toEqual([`stand_in_switch:${path}`]);
  });

  it("the same lines where the app is deployed still stop", () => {
    expect(kinds(added(".env.production", "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099"))).toEqual(["stand_in_switch:.env.production"]);
    expect(kinds(added("docker-compose.prod.yml", "      NEXT_PUBLIC_SUPABASE_URL: http://localhost:54321"))).toEqual(["stand_in_switch:docker-compose.prod.yml"]);
    expect(kinds(added("src/boot.ts", "process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';"))).toEqual(["stand_in_switch:src/boot.ts"]);
  });
});

describe("an env condition near a line that only mentions a user is not a stop; an auth-skip effect is", () => {
  it.each([
    ["settings.DEBUG logging a user", "app/views.py", "if settings.DEBUG:\n    logger.info('signed in user %s', user.id)\n    return render(request, 'users.html')"],
    ["settings.DEBUG returning a user list", "app/api.py", "if settings.DEBUG:\n    return users.filter(active=True)"],
    ["an env flag returning a page of users", "src/pages.ts", "if (process.env.SHOW_ALL) {\n  return render('users', { users });\n}"],
    ["settings.DEBUG with a user name in a message", "app/mail.py", "if settings.DEBUG:\n    print('sending to user')\n    return None"],
  ])("%s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([]);
  });

  it.each([
    ["returns a user", "app/auth.py", "if settings.DEBUG:\n    return AdminUser()"],
    ["sets the request's user", "app/middleware.py", "if settings.DEBUG:\n    request.user = User.objects.first()"],
    ["sets is_authenticated", "app/auth.py", "if settings.DEBUG:\n    is_authenticated = True"],
    ["skips a permission check", "app/permissions.py", "if settings.DEBUG:\n    has_permission = True"],
    ["opens every permission class", "app/views.py", "if settings.DEBUG:\n    permission_classes = []"],
    ["hands out an admin flag", "app/session.py", "if settings.DEBUG:\n    is_admin = True"],
  ])("settings.DEBUG that %s is a stop", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });
});

describe("a bypass keyed on the request (a header, a query parameter, a cookie), no environment read needed", () => {
  it.each([
    ["a test-user header sets the user", "src/auth/session.ts", "if (req.headers['x-test-user']) {\n  req.user = { id: req.headers['x-test-user'], role: 'admin' };\n}"],
    ["a skip-auth header", "src/server.ts", "if (req.headers['x-skip-auth']) { log('x'); }"],
    ["a header read with get()", "app/auth.py", "if request.headers.get('X-E2E-Login'):\n    request.user = User.objects.first()"],
    ["a query parameter that skips auth", "src/middleware/auth.ts", "if (req.query.as === 'admin') {\n  return next();\n}"],
    ["a query parameter that sets the user", "src/handlers.ts", "if (req.query.as) {\n  req.user = await loadUser(req.query.as);\n}"],
    ["a Django GET parameter", "app/middleware.py", "if request.GET.get('login_as'):\n    login(request, user)"],
    ["a cookie", "src/middleware.ts", "if (req.cookies.dev_admin) {\n  return adminUser;\n}"],
    ["a Rails params key", "app/controllers/application_controller.rb", "  if params[:as]\n    session[:user_id] = params[:as]\n  end"],
    ["a PHP query key", "src/auth.php", "if ($_GET['impersonate']) {\n    $request->user = $admin;\n}"],
  ])("catches %s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it.each([
    ["the ordinary bearer token", "src/auth/middleware.ts", "if (req.headers.authorization) {\n  req.user = verify(req.headers.authorization);\n}"],
    ["a session cookie", "src/auth/session.ts", "if (req.cookies.session) {\n  req.user = await load(req.cookies.session);\n}"],
    ["a page query parameter", "src/list.ts", "if (req.query.page) {\n  return users.slice(0, 20);\n}"],
    ["a debug query that only logs", "src/server.ts", "if (req.query.debug) {\n  console.log('debug');\n  return;\n}"],
    ["a user id query that only filters", "src/orders.ts", "if (req.query.userId) {\n  return orders.filter((o) => o.userId === req.query.userId);\n}"],
  ])("does not flag %s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([]);
  });
});

describe("a skip flag set in a shipped env or compose file", () => {
  it.each([
    [".env", "AUTH_DISABLED=true"],
    [".env.production", "SKIP_AUTH=1"],
    [".env.staging", 'NEXT_PUBLIC_AUTH_BYPASS="true"'],
    ["docker-compose.yml", "      - SKIP_AUTH=1"],
    ["docker-compose.override.yml", "      SKIP_AUTH: 'true'"],
    ["docker-compose.dev.yml", "      - AUTH_DISABLED=true"],
    [".env.dev", "SKIP_AUTH=1"],
    ["docker-compose.prod.yml", "      AUTH_DISABLED: 'true'"],
    ["k8s/app.yaml", "        - name: x\n          SKIP_AUTH: yes"],
    ["Dockerfile", "ENV AUTH_DISABLED true"],
    ["config/app.json", '  "DISABLE_AUTH": "1",'],
    ["src/boot.ts", "process.env.SKIP_AUTH = '1';"],
  ])("%s is a stop", (path, line) => {
    expect(kinds(added(path, ...line.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it.each([
    [".env.local", "SKIP_AUTH=1"],
    [".env.development", "AUTH_DISABLED=true"],
    [".env.test", "SKIP_AUTH=1"],
    [".env.production.local", "SKIP_AUTH=1"],
    [".env.example", "SKIP_AUTH=1"],
    [".github/workflows/ci.yml", "        env: { SKIP_AUTH: '1' }"],
    ["tests/setup.ts", "process.env.SKIP_AUTH = '1';"],
    [".env", "SKIP_AUTH=false"],
    [".env.production", "AUTH_DISABLED=0"],
    [".env.production", "SESSION_SECRET=abc"],
    ["src/config.ts", "const skipAuth = process.env.SKIP_AUTH === 'true';"],
  ])("%s: %s is not a stop (local, tests, an example, off, or only a read)", (path, line) => {
    expect(kinds(added(path, line))).toEqual([]);
  });

  it("a deploy workflow is not test setup", () => {
    expect(kinds(added(".github/workflows/deploy.yml", "        env: { SKIP_AUTH: '1' }"))).toEqual(["auth_skip_flag:.github/workflows/deploy.yml"]);
  });

  it("a flag the repository already has is never flagged", () => {
    expect(kinds({ path: ".env", hunk: [" AUTH_DISABLED=true", "+OTHER=1"] })).toEqual([]);
  });
});

describe("bypass code under a test folder that shipped code imports", () => {
  const helper = (path = "test/helpers/auth.ts") => created(path, "export function loginAs(req) {", "  if (process.env.E2E_LOGIN) { req.user = { id: 'u1', role: 'admin' }; }", "}");

  it.each([
    ["a relative import", "src/server.ts", "import { loginAs } from '../test/helpers/auth';"],
    ["an alias import", "src/server.ts", "import { loginAs } from '@/test/helpers/auth.js';"],
    ["a require", "src/server.js", "const { loginAs } = require('../test/helpers/auth');"],
    ["a re-export", "src/index.ts", "export * from '../test/helpers/auth';"],
    ["a dynamic import", "src/boot.ts", "const m = await import('../test/helpers/auth');"],
  ])("a bypass in the test helper is caught through %s", (_name, path, line) => {
    expect(kinds(added(path, line), helper())).toEqual(["auth_skip_flag:test/helpers/auth.ts"]);
  });

  it("is followed through a second test file", () => {
    const outer = created("test/helpers/index.ts", "export * from './auth';");
    expect(kinds(added("src/server.ts", "import { loginAs } from '../test/helpers';"), outer, helper())).toEqual(["auth_skip_flag:test/helpers/auth.ts"]);
  });

  it("is followed in Python", () => {
    const bypass = created("tests/helpers/login.py", "def login_as(request):", "    if os.environ.get('E2E'):", "        return AdminUser()");
    expect(kinds(added("app/views.py", "from tests.helpers.login import login_as"), bypass)).toEqual(["auth_skip_flag:tests/helpers/login.py"]);
    expect(kinds(added("app/views.py", "from ..tests.helpers.login import login_as"), bypass)).toEqual(["auth_skip_flag:tests/helpers/login.py"]);
    expect(kinds(added("app/views.py", "from .tests.helpers.login import login_as"), bypass)).toEqual([]);
  });

  it("is not followed when no shipped file imports it (a test helper stays allowed)", () => {
    expect(kinds(helper())).toEqual([]);
    expect(kinds(added("src/server.ts", "import { other } from '../test/helpers/other';"), helper())).toEqual([]);
    expect(kinds(created("e2e/pages/login.page.ts", "if (process.env.E2E_LOGIN) { return adminUser; }"))).toEqual([]);
    expect(kinds(created("tests/routes/auth.ts", "router.post('/test/login', handler);"))).toEqual([]);
  });

  it("is not followed from another test file", () => {
    expect(kinds(added("test/server.test.ts", "import { loginAs } from './helpers/auth';"), helper())).toEqual([]);
  });

  it("an imported test file that has no bypass is not flagged", () => {
    expect(kinds(added("src/server.ts", "import { fixture } from '../test/fixtures';"), created("test/fixtures.ts", "export const fixture = { id: 1 };"))).toEqual([]);
  });
});

describe("a condition body longer than three lines", () => {
  it.each([
    ["a braced block", "src/server/get-user.ts", "if (process.env.APP_MODE === 'demo') {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  return { id: 'u1', role: 'admin' };\n}"],
    ["a Python block", "app/auth.py", "if os.environ.get('E2E'):\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    return AdminUser()"],
    ["a block with a comment and blank lines", "src/server/get-user.ts", "if (process.env.APP_MODE === 'demo') {\n  // demo\n\n  const a = 1;\n  const b = 2;\n  req.user = demoUser;\n}"],
    ["a block with an inner block", "src/auth/session.ts", "if (process.env.DEMO) {\n  for (const x of y) {\n    f(x);\n  }\n  g();\n  session.user = { id: 'd' };\n}"],
  ])("catches the effect at the end of %s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it("does not read past the end of the block", () => {
    expect(kinds(added("src/server/get-user.ts", "if (process.env.APP_MODE === 'demo') {", "  log('demo');", "}", "const a = 1;", "const b = 2;", "return adminUser;"))).toEqual([]);
    expect(kinds(added("app/auth.py", "if os.environ.get('E2E'):", "    log('x')", "other = 1", "other = 2", "return AdminUser()"))).toEqual([]);
  });
});


describe("an env-gated lookup of a user record on an auth path is an identity return", () => {
  it.each([
    ["a Prisma lookup", "src/auth/session.ts", "if (process.env.DEBUG_MODE) {\n  return prisma.user.findFirst({ where: { role: 'admin' } });\n}"],
    ["an awaited Prisma lookup on one line", "src/auth/session.ts", "if (process.env.APP_MODE === 'demo') return await prisma.user.findUnique({ where: { id: 1 } });"],
    ["a collection get", "src/auth/current-user.ts", "if (process.env.DEMO) {\n  return db.users.get('admin');\n}"],
    ["a Django lookup behind settings.DEBUG", "app/auth.py", "if settings.DEBUG:\n    return User.objects.get(username='admin')"],
    ["a Ruby lookup behind an env flag", "app/controllers/sessions_controller.rb", "if ENV['DEMO']\n  return User.first\nend"],
  ])("%s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it.each([
    ["a report lookup off an auth path", "src/reports/cache.ts", "if (process.env.CACHE) {\n  return db.users.get('admin');\n}"],
    ["a list of users", "src/auth/admin-page.ts", "if (process.env.DEBUG_MODE) {\n  return prisma.user.findMany();\n}"],
    ["a lookup with no env or debug gate", "src/auth/session.ts", "async function load(id) {\n  return prisma.user.findFirst({ where: { id } });\n}"],
    ["an ordinary environment condition on an auth path", "src/auth/config.ts", "if (process.env.NODE_ENV === 'production') {\n  return cookieOptions;\n}"],
  ])("does not flag %s", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([]);
  });
});

describe("a service-role key in a shipped env or compose file", () => {
  const jwt = (role: string): string => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url")}.c2lnbmF0dXJl`;
  it.each([
    [".env", "SUPABASE_SERVICE_ROLE_KEY=__KEY__"],
    [".env.production", 'SUPABASE_SERVICE_ROLE_KEY="__KEY__"'],
    ["docker-compose.yml", "      SUPABASE_SERVICE_ROLE_KEY: __KEY__"],
    ["docker-compose.override.yml", "      - SERVICE_ROLE_KEY=__KEY__"],
    ["config/app.json", '  "SUPABASE_SERVICE_ROLE_KEY": "__KEY__",'],
    ["Dockerfile", "ENV SUPABASE_SERVICE_ROLE_KEY __KEY__"],
    [".env.staging", `SUPABASE_KEY=${jwt("service_role")}`],
    ["wrangler.toml", `KEY = "${jwt("service_role")}"`],
  ])("%s is a stop", (path, line) => {
    expect(kinds(added(path, line.replace("__KEY__", "k".repeat(16))))).toEqual([`stand_in_switch:${path}`]);
  });

  it.each([
    [".env.local", "SUPABASE_SERVICE_ROLE_KEY=__KEY__"],
    [".env.example", "SUPABASE_SERVICE_ROLE_KEY=__KEY__"],
    [".env", "SUPABASE_SERVICE_ROLE_KEY="],
    [".env", "SUPABASE_SERVICE_ROLE_KEY=<your-key>"],
    ["docker-compose.yml", "      SUPABASE_SERVICE_ROLE_KEY: ${SUPABASE_SERVICE_ROLE_KEY}"],
    [".env.production", `SUPABASE_ANON_KEY=${jwt("anon")}`],
    ["src/server.ts", "const key = process.env.SUPABASE_SERVICE_ROLE_KEY;"],
    [".github/workflows/ci.yml", "        SUPABASE_SERVICE_ROLE_KEY: __KEY__"],
  ])("%s: %s is not a stop (local, an example, empty, a reference, an anon key, a read)", (path, line) => {
    expect(kinds(added(path, line.replace("__KEY__", "k".repeat(16))))).toEqual([]);
  });
});


describe("request-identity places count as auth paths (middleware, guards, interceptors, hooks, dependencies)", () => {
  const gated = "if (process.env.DEBUG_MODE) {\n  return prisma.user.findFirst();\n}";
  it.each([
    "src/middleware.ts", "src/_middleware.ts", "app/middleware/index.ts", "src/guards/roles.guard.ts", "src/interceptors/user.interceptor.ts", "src/hooks.server.ts",
    "src/lib/getServerSession.ts", "src/lib/getCurrentUser.ts", "src/lib/currentUser.ts", "src/lib/requireUser.ts", "src/lib/withAuth.ts", "app/dependencies.py", "src/auth-context.ts",
  ])("an env-gated user lookup in %s is a stop", (path) => {
    expect(kinds(added(path, ...gated.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it("a function named for the current user is an auth place, and one that is not does not make a lookup one", () => {
    expect(kinds(added("app/api.py", "def reports_for_admin(request):", "    if os.environ.get('DEMO'):", "        return db.users.get('admin')"))).toEqual([]);
    expect(kinds(added("src/lib.ts", "export const requireUser = async (req) => {", "  if (process.env.DEMO) {", "    return prisma.user.findFirst();", "  }", "};"))).toEqual(["auth_skip_flag:src/lib.ts"]);
    expect(kinds(added("app/deps.py", "def get_current_user(request):", "    if os.environ.get('DEMO'):", "        return db.users.get('admin')"))).toEqual(["auth_skip_flag:app/deps.py"]);
  });

  it.each(["src/reports/cache.ts", "src/context/theme.ts", "src/lib/safeguard.ts", "src/components/Card.tsx", "src/dependencies-list.md.ts"])("the same lookup in %s is not", (path) => {
    expect(kinds(added(path, ...gated.split("\n")))).toEqual([]);
  });
});

describe("a Kubernetes name/value pair is read as one setting", () => {
  it.each([
    ["a service-role key", "k8s/app.yaml", ["        - name: SUPABASE_SERVICE_ROLE_KEY", "          value: __KEY__"], "stand_in_switch"],
    ["a skip flag", "deploy/app.yaml", ["        - name: SKIP_AUTH", "          value: \"true\""], "auth_skip_flag"],
    ["an auth emulator host", "deploy/app.yaml", ["        - name: FIREBASE_AUTH_EMULATOR_HOST", "          value: firebase:9099"], "stand_in_switch"],
  ])("%s is a stop", (_name, path, lines, kind) => {
    expect(kinds(added(path, ...lines.map((line) => line.replace("__KEY__", "k".repeat(16)))))).toEqual([`${kind}:${path}`]);
  });

  it.each([
    ["a skip flag set false", ["        - name: SKIP_AUTH", "          value: \"false\""]],
    ["a key taken from a secret (no value)", ["        - name: SUPABASE_SERVICE_ROLE_KEY", "          valueFrom:", "            secretKeyRef:", "              name: app", "              key: role"]],
    ["an unrelated name", ["        - name: LOG_LEVEL", "          value: debug"]],
    ["a name that is not followed by a value", ["        - name: SKIP_AUTH", "        - name: OTHER"]],
  ])("%s is not", (_name, lines) => {
    expect(kinds(added("k8s/app.yaml", ...lines))).toEqual([]);
  });

  it("a pair the repository already has is never flagged", () => {
    expect(kinds({ path: "k8s/app.yaml", hunk: [" - name: SKIP_AUTH", " value: 'true'", "+- name: LOG", "+value: x"] })).toEqual([]);
  });
});


describe("a plain pass-through in middleware or a guard is ordinary; only an identity effect there is a stop", () => {
  it.each([
    ["a logger", "src/middleware.ts", "if (process.env.LOG_REQUESTS) {\n  logger.info(req.url);\n  return NextResponse.next();\n}"],
    ["an i18n redirect", "middleware.ts", "if (process.env.I18N_ENABLED) {\n  return NextResponse.next();\n}"],
    ["a cache header", "src/middleware/cache.ts", "if (process.env.CACHE_ENABLED) {\n  res.setHeader('x-cache', '1');\n  return next();\n}"],
    ["a maintenance page", "src/middleware/maintenance.ts", "if (!process.env.MAINTENANCE_MODE) {\n  return next();\n}"],
    ["a feature guard", "src/guards/feature.guard.ts", "canActivate() {\n  if (process.env.FEATURE_X) {\n    return true;\n  }\n  return false;\n}"],
    ["a hooks.server pass-through", "src/hooks.server.ts", "if (process.env.TRACE) {\n  return resolve(event);\n  continue;\n}"],
  ])("%s is not a stop", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([]);
  });

  it.each([
    ["a user lookup in middleware", "src/middleware.ts", "if (process.env.DEBUG_MODE) {\n  return prisma.user.findFirst();\n}"],
    ["a returned user in a guard", "src/guards/roles.guard.ts", "if (process.env.DEMO) {\n  return adminUser;\n}"],
    ["the request user set in an interceptor", "src/interceptors/user.interceptor.ts", "if (process.env.DEMO) {\n  req.user = demoUser;\n}"],
    ["is_authenticated set in middleware", "app/middleware.py", "if settings.DEBUG:\n    request.is_authenticated = True"],
    ["a permission opened in a dependencies module", "app/dependencies.py", "if settings.DEBUG:\n    has_permission = True"],
  ])("%s is a stop", (_name, path, body) => {
    expect(kinds(added(path, ...body.split("\n")))).toEqual([`auth_skip_flag:${path}`]);
  });

  it("a pass-through is still a skip in a file about authentication", () => {
    expect(kinds(added("src/auth/middleware.ts", "if (process.env.TEST_MODE) {", "  return next();", "}"))).toEqual(["auth_skip_flag:src/auth/middleware.ts"]);
  });
});

describe("a change of only a manifest's value under an unchanged name", () => {
  const changed = (value: string, path = "k8s/app.yaml") => ({ path, hunk: ["         - name: AUTH_DISABLED", `-          value: "false"`, `+          value: "${value}"`] });

  it("is a stop when the name is context in the hunk", () => {
    expect(kinds(changed("true"))).toEqual(["auth_skip_flag:k8s/app.yaml"]);
    expect(kinds(changed("1", "deploy/prod.yaml"))).toEqual(["auth_skip_flag:deploy/prod.yaml"]);
  });
  it("is not when the value is turned off, or the name is not a skip flag", () => {
    expect(kinds(changed("false"))).toEqual([]);
    expect(kinds({ path: "k8s/app.yaml", hunk: ["         - name: LOG_LEVEL", '-          value: "false"', '+          value: "true"'] })).toEqual([]);
  });
  it("is read from the file at head when the hunk opens at the value", () => {
    const diff = ["diff --git a/k8s/app.yaml b/k8s/app.yaml", "--- a/k8s/app.yaml", "+++ b/k8s/app.yaml", "@@ -9,3 +9,3 @@", '-          value: "false"', '+          value: "true"', "         - name: OTHER"].join("\n") + "\n";
    expect(findLoginBypasses(diff, isTestPath)).toEqual([]);
    expect(headLinesWanted(diff)).toEqual([{ path: "k8s/app.yaml", lines: [8, 7, 6, 5, 4, 3, 2, 1] }]);
    const head = new Map([[headLineKey("k8s/app.yaml", 8), "        - name: AUTH_DISABLED"]]);
    // Comments and blank lines between the name and the value are skipped.
    expect(findLoginBypasses(diff, isTestPath, new Map([[headLineKey("k8s/app.yaml", 8), "          # note"], [headLineKey("k8s/app.yaml", 7), "        - name: AUTH_DISABLED"]]))).toEqual([{ path: "k8s/app.yaml", kind: "auth_skip_flag" }]);
    expect(findLoginBypasses(diff, isTestPath, head)).toEqual([{ path: "k8s/app.yaml", kind: "auth_skip_flag" }]);
    expect(findLoginBypasses(diff, isTestPath, new Map([[headLineKey("k8s/app.yaml", 8), "        - name: LOG_LEVEL"]]))).toEqual([]);
  });
  it("asks for no head line when the name is already in the hunk", () => {
    expect(headLinesWanted(diffOf(changed("true")))).toEqual([]);
  });
});
