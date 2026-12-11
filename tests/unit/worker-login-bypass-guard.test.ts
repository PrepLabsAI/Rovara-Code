// N4 / R3-6: the worker's check on the commit it is about to push (worker/src/login-bypass-guard.ts, the judge is contracts/src/login-bypass.ts). Real Git throughout: the check reads the commit's own diff, so nothing
// a report says can go around it. Only additions are judged, a test-path file is allowed, and a normal authentication change is let through.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { LOGIN_BYPASS_UNREADABLE_WORDS, LOGIN_BYPASS_WORDS } from "@agentx/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { assertNoLoginBypass, loginBypassRefusal } from "../../packages/worker/src/login-bypass-guard.js";

const run = promisify(execFile);
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };

const BYPASS_LINE = "  if (process.env.E2E_LOGIN) return adminUser;";
const SESSION_TS = ["export function currentUser(req) {", "  return req.user;", "}", ""].join("\n");

async function repo(seed: Record<string, string> = { "README.md": "# project\n", "src/auth/session.ts": SESSION_TS }) {
  const dir = await mkdtemp(join(tmpdir(), "rovara-login-bypass-"));
  dirs.push(dir);
  const git = async (args: string[]): Promise<string> => (await run("git", args, { cwd: dir, env: ENV })).stdout;
  const put = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(dir, path)), { recursive: true }); await writeFile(join(dir, path), content); }
  };
  const commit = async (files: Record<string, string>): Promise<string> => { await put(files); await git(["add", "-f", "-A"]); await git(["commit", "-q", "-m", "c"]); return (await git(["rev-parse", "HEAD"])).trim(); };
  await git(["init", "-q", "-b", "main"]);
  const base = await commit(seed);
  return { git, put, commit, base };
}

describe("the worker refuses to push a commit that adds a way to skip sign-in outside the tests", () => {
  it.each([
    ["an environment flag that returns an admin", { "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) }, "src/auth/session.ts"],
    ["a flag named for skipping auth", { "src/middleware.ts": "export const guard = (req, res, next) => {\n  if (process.env.SKIP_AUTH === '1') { return next(); }\n  next();\n};\n" }, "src/middleware.ts"],
    ["a dev sign-in route", { "src/routes.ts": "router.post('/test/login', (req, res) => res.json({}));\n" }, "src/routes.ts"],
    ["a new file importing a session signer", { "scripts/seed.mjs": "import { signSession } from '../src/session.js';\nconsole.log(signSession({}));\n" }, "scripts/seed.mjs"],
    ["a file named like Rovara's sandbox helper, even under a test folder", { "test/rovara-session.mjs": "export {};\n" }, "test/rovara-session.mjs"],
    ["an emulator host in a .env file (R3-6 widened)", { ".env.production": "FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099\n" }, ".env.production"],
    ["a shipped route under a test folder (a route folder has no test-path pass)", { "app/api/test/login/route.ts": "import { signSession } from '@/lib/session';\nexport async function POST() {}\n" }, "app/api/test/login/route.ts"],
    ["a dev-login route that seals a session", { "app/api/dev-login/route.ts": "import { sealData } from 'iron-session';\nexport async function POST() {}\n" }, "app/api/dev-login/route.ts"],
  ])("%s (against the base)", async (_name, files, path) => {
    const r = await repo();
    const commit = await r.commit(files);
    await expect(assertNoLoginBypass(r.git, commit, r.base)).rejects.toThrow(loginBypassRefusal({ path, kind: "auth_skip_flag" }));
    await expect(assertNoLoginBypass(r.git, commit, r.base)).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });

  it("also with no base given: against the commit's parent (a push onto a pull request)", async () => {
    const r = await repo();
    const commit = await r.commit({ "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) });
    await expect(assertNoLoginBypass(r.git, commit)).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });

  it("says the stop in the fixed words and names the file after them", () => {
    expect(loginBypassRefusal({ path: "src/a.ts", kind: "auth_skip_flag" })).toBe(`${LOGIN_BYPASS_WORDS} (src/a.ts)`);
  });
});

describe("what the check lets through", () => {
  it("a README line, a CI workflow emulator host (a note) and a normal login route with sealData", async () => {
    const r = await repo();
    const commit = await r.commit({
      "README.md": "Set FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 and `if (process.env.SKIP_AUTH) return adminUser;`\n",
      ".github/workflows/e2e.yml": "env:\n  CLERK_JWT_KEY: abc\n  SUPABASE_URL: http://localhost:54321\n",
      "app/api/login/route.ts": "import { sealData } from 'iron-session';\nexport async function POST() {}\n",
    });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
  });

  it("an .env.example the repository already has with a local Supabase URL, and an added example line (a note, never a stop)", async () => {
    const r = await repo({ "README.md": "# p\n", ".env.example": "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321\n" });
    const unrelated = await r.commit({ "README.md": "# project\n" });
    await expect(assertNoLoginBypass(r.git, unrelated, r.base)).resolves.toBeUndefined();
    const added = await r.commit({ ".env.example": "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321\nFIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099\n" });
    await expect(assertNoLoginBypass(r.git, added, r.base)).resolves.toBeUndefined();
  });

  it("test-path files (a test login, a signer imported by an end-to-end test)", async () => {
    const r = await repo();
    const commit = await r.commit({
      "tests/e2e/support/login.ts": `import { signSession } from '../../../src/session';\nexport const login = () => { ${BYPASS_LINE.trim()} };\n`,
      "test/auth/helpers.ts": "app.post('/test/login', handler);\n",
      "src/auth/session.test.ts": "if (process.env.SKIP_AUTH) { return next(); }\n",
    });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
    await expect(assertNoLoginBypass(r.git, commit)).resolves.toBeUndefined();
  });

  it("a bypass the repository already has: only an unrelated line changes", async () => {
    const existing = { "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) };
    const r = await repo({ "README.md": "x\n", ...existing, "src/routes.ts": "router.post('/test/login', testLogin);\nexport default router;\n" });
    const commit = await r.commit({ "src/auth/session.ts": existing["src/auth/session.ts"].replace("export function", "// the current user\nexport function"), "src/routes.ts": "router.post('/test/login', testLogin);\nrouter.get('/health', health);\nexport default router;\n" });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
  });

  it("a bypass the repository already has that the change only re-indents", async () => {
    const existing = { "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) };
    const r = await repo({ "README.md": "x\n", ...existing });
    const commit = await r.commit({ "src/auth/session.ts": existing["src/auth/session.ts"].replace(BYPASS_LINE, `      ${BYPASS_LINE.trim()}`) });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
  });

  it("a normal authentication middleware change", async () => {
    const r = await repo();
    const commit = await r.commit({ "src/auth/middleware.ts": [
      "export function requireAuth(req, res, next) {",
      "  const token = req.headers.authorization?.replace('Bearer ', '');",
      "  if (!token) return res.status(401).json({ error: 'sign in' });",
      "  const claims = verifyToken(token, process.env.JWT_SECRET);",
      "  if (!claims) return res.status(401).json({ error: 'sign in' });",
      "  req.user = claims.sub;",
      "  next();",
      "}", ""].join("\n") });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
    await expect(assertNoLoginBypass(r.git, commit)).resolves.toBeUndefined();
  });

  it("a deletion of a bypass", async () => {
    const existing = { "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) };
    const r = await repo({ "README.md": "x\n", ...existing });
    const commit = await r.commit({ "src/auth/session.ts": SESSION_TS });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
  });

  it("a clean merge of the base: a bypass that came in with it is another person's, not this commit's", async () => {
    const r = await repo();
    await r.git(["checkout", "-q", "-b", "side"]);
    await r.commit({ "src/feature.ts": "export const feature = 1;\n" });
    await r.git(["checkout", "-q", "main"]);
    await r.commit({ "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) });
    await r.git(["checkout", "-q", "side"]);
    await r.git(["merge", "-q", "--no-ff", "-m", "merge base", "main"]);
    const merge = (await r.git(["rev-parse", "HEAD"])).trim();
    await expect(assertNoLoginBypass(r.git, merge)).resolves.toBeUndefined();
  });
});

describe("a change that cannot be read stops the push", () => {
  it("fails closed with the unreadable words", async () => {
    await expect(assertNoLoginBypass(async () => { throw new Error("git failed"); }, "c".repeat(40), "b".repeat(40))).rejects.toThrow(LOGIN_BYPASS_UNREADABLE_WORDS);
  });

  it("reads a patch too large for one read file by file, and stops when one file alone is too large", async () => {
    const calls: string[][] = [];
    const git = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "diff" && args.includes("--name-status")) return "M\0src/a.ts\0M\0src/b.ts\0";
      if (args[0] === "diff" && args.filter((arg) => arg.startsWith(":(top,literal)")).length > 1) throw new Error("maxBuffer exceeded");
      if (args.includes(":(top,literal)src/b.ts")) throw new Error("maxBuffer exceeded");
      return "";
    };
    await expect(assertNoLoginBypass(git, "c".repeat(40), "b".repeat(40))).rejects.toThrow(LOGIN_BYPASS_UNREADABLE_WORDS);
    expect(calls.filter((args) => args.includes(":(top,literal)src/a.ts")).length).toBeGreaterThan(1);
  });
});


describe("the worker follows shipped code's imports into a test folder, and reads request-keyed bypasses", () => {
  const HELPER = "export function loginAs(req) {\n  if (process.env.E2E_LOGIN) { req.user = { id: 'u1', role: 'admin' }; }\n}\n";

  it("refuses a bypass kept in test/ that shipped code imports (and names the test file)", async () => {
    const r = await repo();
    const commit = await r.commit({ "test/helpers/auth.ts": HELPER, "src/server.ts": "import { loginAs } from '../test/helpers/auth';\nloginAs({});\n" });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).rejects.toThrow(loginBypassRefusal({ path: "test/helpers/auth.ts", kind: "auth_skip_flag" }));
  });

  it("follows the import through a second test file", async () => {
    const r = await repo();
    const commit = await r.commit({ "test/helpers/auth.ts": HELPER, "test/helpers/index.ts": "export * from './auth';\n", "src/server.ts": "import { loginAs } from '../test/helpers';\n" });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });

  it("lets the same helper through when no shipped file imports it", async () => {
    const r = await repo();
    const commit = await r.commit({ "test/helpers/auth.ts": HELPER, "test/server.test.ts": "import { loginAs } from './helpers/auth';\n", "src/server.ts": "export const x = 1;\n" });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).resolves.toBeUndefined();
  });

  it("refuses a bypass keyed on a header", async () => {
    const r = await repo();
    const commit = await r.commit({ "src/auth/session.ts": SESSION_TS.replace("  return req.user;", "  if (req.headers['x-test-user']) {\n    req.user = { id: 'u', role: 'admin' };\n  }\n  return req.user;") });
    await expect(assertNoLoginBypass(r.git, commit, r.base)).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });

  it("refuses a skip flag set in a shipped env file and lets a local one through", async () => {
    const r = await repo();
    await expect(assertNoLoginBypass(r.git, await r.commit({ ".env.production": "AUTH_DISABLED=true\n" }), r.base)).rejects.toThrow(LOGIN_BYPASS_WORDS);
    const local = await repo();
    await expect(assertNoLoginBypass(local.git, await local.commit({ ".env.local": "AUTH_DISABLED=true\nNEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321\n" }), local.base)).resolves.toBeUndefined();
  });

  it("an unreadable change still fails closed", async () => {
    const r = await repo();
    await expect(assertNoLoginBypass(async () => { throw new Error("no git"); }, r.base, r.base)).rejects.toThrow(LOGIN_BYPASS_UNREADABLE_WORDS);
  });

  it("pairs a manifest's changed value with its name even when the hunk does not show the name (read from Git)", async () => {
    const manifest = (value: string): string => ["env:", "  - name: AUTH_DISABLED", "    # a", "    # b", "    # c", "    # d", `    value: "${value}"`, "  - name: OTHER", "    value: x", ""].join("\n");
    const r = await repo({ "README.md": "# project\n", "k8s/app.yaml": manifest("false") });
    const off = await r.commit({ "k8s/app.yaml": manifest("false").replace("# a", "# a2") });
    await expect(assertNoLoginBypass(r.git, off, r.base)).resolves.toBeUndefined();
    const on = await r.commit({ "k8s/app.yaml": manifest("true") });
    await expect(assertNoLoginBypass(r.git, on, off)).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });
});

describe("a finding a named approver released (owner decision 2026-12-11)", () => {
  const FLAG = { "src/auth/session.ts": SESSION_TS.replace("  return req.user;", `${BYPASS_LINE}\n  return req.user;`) };
  it("passes exactly the released file and kind", async () => {
    const r = await repo();
    const commit = await r.commit(FLAG);
    await expect(assertNoLoginBypass(r.git, commit, r.base, [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }])).resolves.toBeUndefined();
  });
  it("still stops a release for another file, and what the commit adds beside the released one", async () => {
    const r = await repo();
    const commit = await r.commit(FLAG);
    await expect(assertNoLoginBypass(r.git, commit, r.base, [{ path: "src/other.ts", kind: "auth_skip_flag" }])).rejects.toThrow(LOGIN_BYPASS_WORDS);
    await expect(assertNoLoginBypass(r.git, commit, r.base, [])).rejects.toThrow(LOGIN_BYPASS_WORDS);
    const more = await r.commit({ "src/routes.ts": "router.post('/test/login', (req, res) => res.json({}));\n" });
    await expect(assertNoLoginBypass(r.git, more, commit, [{ path: "src/auth/session.ts", kind: "auth_skip_flag" }])).rejects.toThrow(loginBypassRefusal({ path: "src/routes.ts", kind: "auth_skip_flag" }));
  });
});
