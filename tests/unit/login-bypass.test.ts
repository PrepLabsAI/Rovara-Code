// N4 / R3-6: the deterministic judge of "this change adds a way past sign-in outside the tests" (contracts/src/login-bypass.ts). Every pattern is caught, a test-path file is allowed, a bypass the repository already
// has is never flagged (only additions are judged), and ordinary authentication work is not flagged.
import { LOGIN_BYPASS_FINDINGS_MAX, LOGIN_BYPASS_WORDS, findLoginBypasses, isTestPath, loginBypassProblems, type LoginBypassFinding } from "@agentx/contracts";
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
