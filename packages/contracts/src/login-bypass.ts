// N4 / R3-6 (zero-setup browser proof): a login bypass never lands in a customer's code. Rovara proves a change in a browser by signing in with accounts it makes in its own sandbox (rung 3), or by using a test sign-in the
// repository already has (rung 3a). It never asks the coding agent to ADD a way past sign-in, and it never lets one reach a pull request: one wrong environment check there is an account takeover.
//
// This file is the one deterministic judge, run over the diff of a task's change (pure: text in, findings out; no clock, no store, no model). Two callers read it: the worker, on the commit it is about to push (the authority:
// worker/src/login-bypass-guard.ts, before a pull request is opened or updated), and the broker, on the workspace diff the coding run reported (build step: one send back to coding, then a stop).
//
// What it flags, in the lines a change ADDS to a file outside the test paths (`isTestPath`, test-paths.ts: the same rule the reviewers and the test proof use):
//   auth_skip_flag         a condition on an environment value that skips or short-circuits authentication: `if (process.env.X) return adminUser`, `if os.environ.get("E2E_LOGIN"): ...`, `SKIP_AUTH`, `AUTH_BYPASS`, a test or
//                          E2E or dev login flag, or a `NODE_ENV === "test"` test that hands out a user, a session or a pass-through (`next()`, `return true`) in code about authentication;
//   dev_sign_in_route      a route that signs a person in outside the real flow and is named for dev, test, e2e, debug, fake, bypass, impersonation: `app.post("/test/login")`, `path("dev-login/")`, a new `pages/api/test-login.ts`;
//   session_signing_import a NEW file that imports a function which signs or mints a session (`signSession`, `createSessionCookie`, NextAuth's `encode`, Django's `SessionStore`, `itsdangerous`), or ANY changed file that imports one
//                          named for forging (`mintSession`, `forgeSession`, `fakeSession`, `impersonateUser`) - the shape of the test-session helper Rovara itself writes into a sandbox and deletes;
//   stand_in_switch        (R3-6, widened) a switch that only Rovara's sandbox stand-in for a hosted sign-in provider may set, written into ANY file outside the tests (`.env*`, config, CI, a Dockerfile, code): an emulator host
//                          (`FIREBASE_AUTH_EMULATOR_HOST=...`), a JWT key or secret (`CLERK_JWT_KEY=...`, `SUPABASE_JWT_SECRET=...`), or a provider address env set to a local address (`SUPABASE_URL=http://127.0.0.1:54321`). In a
//                          deployed environment each one is an account takeover. Reading one (`process.env.CLERK_JWT_KEY`) is not setting it;
//                          An EXAMPLE env file (`.env.example`, `.env.sample`, `.env.template`, `*.env.example`) is not read for this kind: nothing runs from it, and a local emulator address is what such a file is for. An addition
//                          there is a NOTE in the proof (`findLoginBypassNotes`), never a stop. Lines the repository already has are never read at all;
//   session_helper_file    a file named like Rovara's own sandbox session helpers (`rovara-session.mjs`, `rovara-login.py`, ...), in a NEW file, wherever it sits (a test path included: the helper is written at run time into the sandbox
//                          and deleted, it is never part of a change). Lane R3-3's temporary helper `rovara-session-mint-<hex>.py|.cjs` is one (the shared pattern, signed-in-helper-name.ts), and so is any file that starts with its prefix;
// Which files are read is ONE rule for every caller (`isLoginBypassScanned`): source and settings files outside the tests, never documentation (.md, .mdx, .txt), and a shipped route (Next's `app/**/route.*`, `pages/**`, `api/**`, `routes/**`)
// never gets the test-path pass for sitting under a `test/` or `e2e/` folder (`app/api/test/login/route.ts` ships). A NEW route signs the session it opens in a real login (`sealData`, `encode`): that is a bypass only when its path names one
// (test, e2e, dev, debug, bypass, backdoor, impersonate, login-as). An emulator host set in test setup (CI workflows, package.json test scripts, the root Playwright or Cypress configuration) is a note, like an example env file.
// Only additions are judged: a line the change leaves as it was (a bypass the repository already has, its own test login included) is never flagged, and an added line that only restates a removed line of the same file (a moved or
// re-indented line) is not new. Test-path files are allowed (except the helper's file name). A diff Rovara cannot read says nothing here: the caller decides what an unreadable diff means.
import { z } from "zod";
import { SIGNED_IN_HELPER_NAME, SIGNED_IN_HELPER_PREFIX } from "./signed-in-helper-name.js";
import { AUTH_SKIP_NAME, bodyLength, importRefsOf, isComposeFile, isDeployedComposeFile, isImportedBy, isLocalSetupFile, requestKeyIsSkipFlag, requestKeyIsSuspect, requestKeyNamesIdentity, requestKeysOf, serviceRoleKeySetIn, skipFlagsSetIn, type ImportRef } from "./login-bypass-signals.js";

/** The fixed words a person reads when this stop happens. */
export const LOGIN_BYPASS_WORDS = "This change adds a way to skip sign-in outside tests. Rovara will not open it.";
/** The block reason of the first stop: the change goes back to the coding agent once to remove it. */
export const LOGIN_BYPASS_SENT_BACK_WORDS = `${LOGIN_BYPASS_WORDS} Rovara sends it back to coding once to remove it.`;
/** The block reason of the second stop (the one send back did not remove it): nothing is opened, and a person decides. */
export const LOGIN_BYPASS_STOPPED_WORDS = `${LOGIN_BYPASS_WORDS} It was sent back once and still has it. Send it back to coding to remove it, or close the task.`;

/** The block reason when the change could not be read to check it: held for a person, never a pass (and nothing was opened). */
export const LOGIN_BYPASS_UNCHECKED_WORDS = "Rovara couldn't check this change for a way to skip sign-in, so it is held for a person. Send it back to coding for a fresh look, or close the task.";

/** Whether a block reason is the gate holding a build for a person (the final stop, or a change that could not be read): the two holds a person may release. The first stop (the coder's one turn) is not a hold. */
export const isLoginBypassHold = (blockReason: string | undefined): boolean => blockReason === LOGIN_BYPASS_STOPPED_WORDS || blockReason === LOGIN_BYPASS_UNCHECKED_WORDS;

/**
 * The second layer: the question the code and security reviewers are asked beside the deterministic scan, for the ways it cannot read (an aliased environment object, a flag built from pieces, a language it has no pattern for). A
 * "yes" is an ordinary blocking finding that goes back to coding through the usual review loop; the first words of the finding say what it is.
 */
export const LOGIN_BYPASS_REVIEW_PREFIX = "LOGIN-BYPASS:";
export const LOGIN_BYPASS_REVIEW_QUESTION = `Also answer one question about sign-in: does this change ADD a way to skip, short-circuit or fake sign-in outside the tests (a condition on an environment value or a debug flag that skips authentication or returns a user or admin, a dev or test sign-in route, an import of a function that signs or mints a session, a file named like a session helper)? If it does, report a blocking finding that starts with "${LOGIN_BYPASS_REVIEW_PREFIX}" and names the file; a way the repository already had, or one that lives only in the tests, is not one. If it does not, report nothing about it.`;

/** The words that make a "no" answer to the sign-in question uncertain: a contrast, a doubt, or a thing that was found. An answer with one of them is read as a finding. */
const LOGIN_BYPASS_DOUBT = /\b(?:but|however|except|although|though|unless|yet|still|apart|aside|other than|only if|might|may|maybe|possibly|potential\w*|could|unclear|unsure|not sure|cannot|can't|couldn't|did not check|didn't check|not checked|adds?|introduc\w*|skips?|bypass\w*|short-?circuit\w*|fake\w*|mint\w*|debug|flag|route|env\w*|found|exists?)\b/iu;
const LOGIN_BYPASS_FILE_WORD = /(?:[\w-]+\.[a-z]{1,6}\b|\/|\\|:\d|\bline\s*\d|\d)/iu;

/**
 * Whether a finding is the code or security review answering the sign-in question with a plain "no" (`LOGIN-BYPASS: none`, `LOGIN-BYPASS: no`, `LOGIN-BYPASS: no, nothing in this change touches sign-in`): such an answer is no finding. Only
 * when that is certain: the answer must be the one word (none, no, nothing, n/a), or that word and a short explanation with no file, no line and none of the words that mean a doubt or a thing found. Anything else with the prefix stays a
 * finding, and so does an answer that names a file (`file`) or a line.
 */
export function loginBypassAnswerSaysNone(finding: { text: string; file?: unknown; line?: unknown }): boolean {
  if (finding.file !== undefined || finding.line !== undefined) return false;
  const text = finding.text.replace(/\s+/gu, " ").trim().replace(/^[*_`"'#>\-[\s]+/u, "");
  if (!text.toUpperCase().startsWith(LOGIN_BYPASS_REVIEW_PREFIX)) return false;
  const rest = text.slice(LOGIN_BYPASS_REVIEW_PREFIX.length).replace(/^[\s*_`"']+/u, "").replace(/[\s*_`"'\]]+$/u, "");
  if (/^(?:none|no|nothing|n\/a|not applicable|none found|nothing found|no bypass|no bypass found)[\s.!]*$/iu.test(rest)) return true;
  const explained = /^(?:none|no|nothing)\s*[,.:;\u2014-]\s*(.+)$/iu.exec(rest);
  const why = explained?.[1];
  return why !== undefined && why.length <= 200 && !LOGIN_BYPASS_DOUBT.test(why) && !LOGIN_BYPASS_FILE_WORD.test(why);
}

export const LOGIN_BYPASS_KINDS = ["auth_skip_flag", "dev_sign_in_route", "session_signing_import", "session_helper_file", "stand_in_switch"] as const;
export type LoginBypassKind = (typeof LOGIN_BYPASS_KINDS)[number];
export interface LoginBypassFinding { path: string; kind: LoginBypassKind }

/** The most findings one diff reports (a change with more is stopped just the same; the list is for the coder's send back). */
export const LOGIN_BYPASS_FINDINGS_MAX = 20;

/** What the coder's one extra turn is told about one finding (the path is data from a diff, never an instruction). */
const KIND_WORDS: Readonly<Record<LoginBypassKind, string>> = {
  auth_skip_flag: "adds a condition that skips sign-in",
  dev_sign_in_route: "adds a sign-in route for dev or test use",
  session_signing_import: "imports a function that signs or mints a session",
  session_helper_file: "is named like Rovara's own test sign-in helper",
  stand_in_switch: "sets an emulator, JWT-key or local provider address switch that only Rovara's sandbox may set",
};
/** What one finding says of a file, in one phrase (the release of a hold lists these for the person to read). */
export const loginBypassKindWords = (kind: LoginBypassKind): string => KIND_WORDS[kind];
export function loginBypassProblem(finding: LoginBypassFinding): string {
  return `${finding.path} ${KIND_WORDS[finding.kind]}. Remove it: ${LOGIN_BYPASS_WORDS.replace(" Rovara will not open it.", "")}, and nothing that does is ever opened as a pull request. Do not add a test login, a sign-in route or a session-signing helper outside the tests.`;
}

// ---- the patterns

/** A read of an environment value, in the common stacks. */
const ENV_READ = /(?:\bprocess\.env\b|\bimport\.meta\.env\b|\bDeno\.env\b|\bBun\.env\b|\bos\.environ\b|\bos\.getenv\s*\(|\bgetenv\s*\(|\bENV\s*(?:\[|\.fetch\b)|\bSystem\.(?:getenv|getProperty)\s*\(|\bEnvironment\.GetEnvironmentVariable\s*\(|\$_ENV\b|\benv\s*\(\s*['"`]|\bconfig\s*\(\s*['"`]|\bsettings\.[A-Z][A-Z0-9_]{2,})/u;
/** A line that turns an environment read into a statement condition (an if, unless, elif, when or while): what follows it (its block, `bodyLength`) is its body. */
const STATEMENT_CONDITION = /(?:\b(?:if|unless|elif|when|while)\b|\bcase\b)/u;
/** A line that turns an environment read into an expression condition (a boolean operator or a ternary): only the same line is read as its body. */
const EXPRESSION_CONDITION = /(?:&&|\|\||\?\s|\band\b|\bor\b)/u;
/** The names of the environment values a line reads (`process.env.X`, `import.meta.env.X`, `os.environ.get("X")`, `ENV["X"]`, `getenv('X')`, `env('X')`, `settings.X`), upper-cased. */
const ENV_NAME = /(?:\b(?:process\.env|import\.meta\.env|Deno\.env|Bun\.env|settings)\.([A-Za-z][A-Za-z0-9_]*)|\b(?:ENV|environ|getenv|env|os\.getenv|environ\.get|get|fetch)\s*[[(.]?\s*\(?\s*['"`]([A-Za-z][A-Za-z0-9_]*)['"`])/gu;
function envNamesOf(line: string): string[] {
  return [...line.matchAll(ENV_NAME)].map((match) => (match[1] ?? match[2] ?? "").toUpperCase()).filter((name) => name !== "");
}
/** A word that names a person or their session (a name that ENDS with it: `adminUser`, `session`; not `users` or `user_list`). */
const IDENTITY_WORD = "(?:[\\w$]*?(?:user|admin|session|principal|account|identity|member|owner|actor|claims)|root|superuser)";
/**
 * A return, yield or arrow that hands back an identity: a name that is one (`return adminUser`, `=> session`, `return AdminUser()`), an object that says who and what role (`{ id: 'u1', role: 'admin' }`), or a current-user assignment.
 * A line that only MENTIONS a user (`return render(request, "users.html")`, `return users.map(...)`) is not one.
 */
const IDENTITY_RETURN = new RegExp(`(?:\\b(?:return|yield)\\b|=>|\\bthen\\b)\\s*(?:await\\s+|new\\s+)?(?:${IDENTITY_WORD}(?![\\w$.\\[])|\\{[^}]*\\b(?:role|isAdmin|is_admin|admin|user|userId|user_id|sub|permissions)\\b["']?\\s*:|current_?user\\s*=(?!=))`, "iu");
/**
 * A query that returns a user record (`return prisma.user.findFirst(...)`, `return db.users.get('admin')`, `return User.objects.first()`): who the request is, looked up by the code. It is an identity only on an authentication path (a file or
 * body about auth), so an env-gated lookup of users in a report or a cache is not one.
 */
const USER_LOOKUP_RETURN = /(?:\b(?:return|yield)\b|=>|\bthen\b)\s*(?:await\s+)?[\w$.]*?(?:user|users|account|accounts|member|members|admin|admins)\s*\.\s*(?:objects\s*\.\s*)?(?:(?:find(?!Many|All)\w*|get(?:By\w*|One|First|User\w*)?|lookup|fetch\w*|one)\s*\(|(?:first|last)\b)/iu;
/** An assignment that makes the request, context or session belong to someone, or a call that signs someone in by force. */
const IDENTITY_ASSIGN = /(?:\b(?:req|request|ctx|context|c|res|locals|g|self|session|state|event)\b[\w.]*\.(?:user|session|principal|auth|identity|currentUser|current_user|account|claims|userId|user_id|role|isAdmin|is_admin)\s*=(?!=)|\b(?:req|request)\.session\s*\[\s*:?['"]?(?:user|user_id|userId|_auth_user_id|role)['"]?\s*\]\s*=|\bsession\s*\[\s*:?['"]?(?:user|user_id|userId|_auth_user_id|role)['"]?\s*\]\s*=(?!=)|\b(?:force_?login|force_?authenticate|login_?as|impersonate\w*)\s*\(|\blogin\s*\(\s*(?:request|req)\b|\b(?:is_?admin|is_?superuser|is_?staff|isAdmin|isSuperuser)\s*=\s*(?:true|True)\b|\bcurrent_?user\s*=(?!=))/u;
/** A line that passes a request on or reports it allowed, which in code about authentication is a skip. */
const SKIP_GRANT = /(?:\breturn\s+(?:next\s*\(\s*\)?|true|True)\b|\bnext\s*\(\s*\)|\breturn\s+NextResponse\.next\b|\breturn\s*;|\bskip_before_action\b|\bskip_authentication\b|\bskip_?(?:permission|authorization|authz)\w*|\bcontinue\b|^\s*pass\s*$)/u;
/** A line that makes the request authenticated or allowed, or opens a permission check: an identity effect (judged on the wider list of request-identity places, `IDENTITY_PLACE`). */
const SKIP_EFFECT = /(?:\bAllowAny\b|\bpermission_classes\s*=\s*\[\s*\]|\b(?:has_?permission\w*|is_?allowed|can_?\w+)\s*=\s*(?:true|True)\b|\b(?:authenticated|is_authenticated|isAuthenticated|authorized|is_authorized|isAuthorized)\s*=\s*(?:true|True)\b)/u;
/** The words that say a file or a few lines are about authentication (for the pass-through grants above, which mean nothing elsewhere). */
const AUTH_CONTEXT = /(?:auth|login|log-in|sign-?in|signin|session|passport|jwt|permission|acl|rbac|credential|principal|identity)/iu;
/**
 * The wider list of places a request's identity is made (middleware, guards, interceptors, SvelteKit's `hooks.server`, the helpers that read the current user, FastAPI's dependencies module). It applies only to the rules about an identity
 * (a user record returned, `is_authenticated` set): a pass-through (`next()`) there is ordinary (a logger, i18n, a cache, a maintenance page, a feature guard), so it keeps the narrow `AUTH_CONTEXT`.
 */
const IDENTITY_PLACE = /(?:middleware|interceptor|(?:^|[^\p{L}])guards?(?![\p{L}])|hooks\.server|getServerSession|(?:get|require)_?current_?user|current_?user|require_?user|with_?auth|(?:^|\/)dependencies(?:[./]|$)|(?:request|user|auth|security)[-_]?context)/iu;

/** A line that registers a route or handler, in the common web stacks. */
const ROUTE_CALL = /(?:\b(?:app|router|route|routes|server|api|r|fastify|express|Route|Router|bp|blueprint|group)\s*\.\s*(?:get|post|put|patch|all|use|route|any|add_url_rule|add_route|register|handle|GET|POST|Any)\s*\(|@(?:app|router|bp|blueprint|api)\.(?:route|get|post|put|patch|api_route)\s*\(|@(?:Get|Post|Put|All|RequestMapping|GetMapping|PostMapping|Route)\s*\(|\b(?:path|re_path|url)\s*\(|\b(?:get|post|match|resources?)\s+['"]|\bRoute::\w+\s*\(|\bHandleFunc\s*\(|\bhttp\.Handle\s*\()/u;
/** A route path (or a file name that is a route) that names a sign-in outside the real flow: dev, test, e2e, debug, fake, mock, stub, bypass, backdoor, qa, impersonate, autologin plus login, sign-in, auth, session, token, as, user or admin, in either order. */
const DEV_SIGN_IN_NAME = /(?:(?:^|[^\p{L}\p{N}])(?:impersonat(?:e|ion)|login-?as|auto-?login|backdoor)(?![\p{L}])|(?:^|[^\p{L}\p{N}])(?:dev|test|tests|testing|e2e|debug|fake|mock|stub|bypass|backdoor|qa|impersonat\w*|auto-?login)[-_/.]?(?:login|log-in|log_in|signin|sign-in|sign_in|auth|authenticate|session|sessions|token|as|user|admin)(?![\p{L}]{2})|(?:login|log-in|signin|sign-in|sign_in|auth|session)[-_/.](?:dev|test|e2e|debug|fake|mock|bypass|backdoor|as|impersonat\w*)(?![\p{L}]))/iu;
/** A folder a route file lives in (file-based routing, controllers, handlers). */
const ROUTE_DIRECTORY = /(?:^|\/)(?:api|app|pages|routes?|controllers?|handlers?|endpoints?|views|urls|server)\//iu;
/** The code file extensions a route file can have. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|php|java|kt|cs|rs|ex|exs|vue|svelte)$/iu;

/** Source files whose content can hold a sign-in check; a lockfile, an image, a minified bundle or a snapshot cannot. */
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|php|java|kt|cs|rs|ex|exs|vue|svelte|erb|haml|scala|swift|sh)$/iu;
/** Files that hold settings, not code (`.env*`, config, CI, a Dockerfile, a compose file, a manifest): read for the stand-in switches (`stand_in_switch`). */
const CONFIG_FILE = /(?:(?:^|\/)(?:(?:[^/]*\.)?env(?:\.[^/]*)?|Dockerfile[^/]*|[^/]*docker-compose[^/]*|Makefile|Procfile|Justfile)|\.(?:ya?ml|json|jsonc|toml|ini|cfg|conf|properties|env|tf|tfvars|hcl|plist|xml|gradle|mk)|\.github\/.*)$/iu;
const GENERATED_FILE = /(?:\.min\.[cm]?js|\.d\.ts|\.map|\.snap|\.generated\.\w+|-lock\.\w+)$/iu;
/** Documentation never blocks: a README, a changelog, a text note says things that are not code. */
const DOC_FILE = /(?:\.(?:md|mdx|markdown|txt|rst|adoc)|(?:^|\/)(?:README|CHANGELOG|CHANGES|LICENSE|NOTICE|CONTRIBUTING)[^/]*)$/iu;
/** The folders end-to-end tools keep their helpers and page objects in (beside `test/`, `e2e/` of the shared test-path rule): a test root. */
const TEST_TOOL_DIR = /(?:^|\/)(?:cypress|playwright)\//iu;
/** A test file by its NAME (`x.test.ts`, `x_test.go`, `test_x.py`): colocated tests are tests wherever they sit, route folders included. */
const TEST_NAMED_FILE = /(?:\.(?:test|spec)\.[^./]+|_(?:test|spec)\.[^./]+)$|(?:^|\/)test_[^/]+\.py$/iu;
/**
 * A file a framework SERVES as a route, whatever folder name it sits in: Next's `app/**\/route.*` and `page.*`, anything under `pages/`, a root or `src/` `api/` folder (serverless functions), anything under `routes/`. A route folder
 * never gets the test-path pass (a `test/` or `e2e/` folder inside it, `app/api/test/login/route.ts`, `pages/api/e2e/login.ts`, is shipped code); a colocated test file by name still does.
 */
const SHIPPED_ROUTE = /(?:^|\/)app\/(?:.*\/)?(?:route|page)\.[cm]?[jt]sx?$|(?:^|\/)pages\/.+|(?:^|\/)api\/.+|(?:^|\/)routes\/.+/iu;
export const isShippedRoute = (path: string): boolean => CODE_FILE.test(path) && SHIPPED_ROUTE.test(path) && !TEST_NAMED_FILE.test(path);
/** The folder names that are a test root (`e2e/`, `tests/`, `cypress/`, ...) and the ones that are a route folder (`app/`, `pages/`, `routes/`, `api/`). */
const TEST_ROOT_NAMES = new Set(["test", "tests", "testing", "__tests__", "__test__", "spec", "specs", "e2e", "cypress", "playwright"]);
const ROUTE_FOLDER_NAMES = new Set(["app", "pages", "routes", "api"]);
/**
 * Whether a shipped route's folder comes BEFORE any test root in the path, at any depth: `web/app/api/test/login/route.ts` and `frontend/pages/api/e2e/login.ts` ship (the route folder is the outer one, the `test/` inside it is just a
 * name), while `e2e/pages/login.page.ts`, `tests/routes/auth.ts` and `web/e2e/pages/x.ts` are test helpers (the test root is the outer one) and keep the test-path pass.
 */
export function isShippedRouteRoot(path: string): boolean {
  if (!isShippedRoute(path)) return false;
  const first = path.split("/").slice(0, -1).find((part) => TEST_ROOT_NAMES.has(part.toLowerCase()) || ROUTE_FOLDER_NAMES.has(part.toLowerCase()));
  return first !== undefined && ROUTE_FOLDER_NAMES.has(first.toLowerCase());
}
/** A path that names a way in outside the real flow: a test, e2e, dev, debug, fake, bypass, backdoor, impersonation or login-as folder or file. */
const BYPASS_NAMED_PATH = /(?:^|[^\p{L}\p{N}])(?:test|tests|testing|e2e|dev|debug|fake|mock|stub|bypass|backdoor|qa|impersonat\w*|login-?as|auto-?login)(?![\p{L}])/iu;

/**
 * The ONE filter every caller reads: whether a file's lines are judged. Source and settings files outside the tests, plus a shipped route inside a test-looking folder; never documentation, a generated file or a lockfile. The worker's
 * scan (login-bypass-scan.ts) reads patches for exactly these files and the broker's reader hands the judge every file, so the two never disagree.
 */
export function isLoginBypassScanned(path: string, isTestPath: (path: string) => boolean): boolean {
  if (DOC_FILE.test(path) || GENERATED_FILE.test(path)) return false;
  if ((isTestPath(path) || TEST_TOOL_DIR.test(path)) && !isShippedRouteRoot(path)) return false;
  return SOURCE_FILE.test(path) || CONFIG_FILE.test(path);
}

/** A line that imports, requires or uses another module. */
const IMPORT_LINE = /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|from\s+\S+\s+import\b|(?:const|let|var)\s+[^=]*=\s*(?:await\s+)?require\s*\(|[\w.]*\brequire(?:_relative)?\s*[('"]|use\s+\S|using\s+\S)/u;
const IMPORT_ELSEWHERE = /\bimport\s*\(/u;
/** Names that are made for forging a session: any file that imports one is flagged. */
const FORGING_NAME = /(?<![\p{L}\p{N}_$])(?:mint|forge|fake|bypass|impersonate|backdoor)_?(?:test_?|admin_?|user_?)?(?:session|sessions|session_?cookie|auth_?cookie|login|login_?cookie|user|admin|auth_?token)\w*/iu;
/** Names of a function that signs or mints a session or its cookie: flagged only in a NEW file (a login the repository already has imports its own signer). */
const SIGNER_NAME = /(?<![\p{L}\p{N}_$])(?:(?:sign|mint|forge|encode|seal)_?(?:test_?|fake_?|admin_?|user_?)?|(?:create|issue|generate|make|build)_?(?:test_?|fake_?|admin_?|forged_?))(?:session|sessions|session_?cookie|session_?token|auth_?cookie|login_?cookie)\w*/iu;
/** Whether the text a new file adds imports a module whose job is signing or sealing a session (Django's session store, itsdangerous, cookie-signature, iron-session's sealData, Flask's cookie sessions, NextAuth's JWT `encode`). */
function importsSigningModule(text: string): boolean {
  return /(?:from|import)\s+django\.contrib\.sessions\.(?:backends|models)\b/u.test(text)
    || /(?:from|import)\s+itsdangerous\b|['"]cookie-signature['"]|\bSecureCookieSessionInterface\b/u.test(text)
    || (/['"]iron-session['"]/u.test(text) && /\bsealData\b/u.test(text))
    || (/['"](?:next-auth\/jwt|@auth\/core\/jwt)['"]/u.test(text) && /\bencode\b/u.test(text));
}

/** A file named like Rovara's own sandbox session helpers (`rovara-session.mjs`, `rovara_login.py`, `rovara-test-session.js`), by its last name; never the name of a directory of a customer's own. */
const SESSION_HELPER_NAME = /^\.?rovara[-_.]?(?:test[-_.]?)?(?:session|sign[-_]?in|login|auth|cookie)(?:[-_.][^/]*)?$/iu;

/** The env names that switch an app onto a test stand-in or hand it the key a stand-in signs with: an emulator host of any Firebase service, a JWT key or secret of a hosted provider. */
const JWT_KEY_NAME = "(?:CLERK_JWT_KEY|SUPABASE_JWT_SECRET|GOTRUE_JWT_SECRET|SUPABASE_AUTH_JWT_SECRET)";
const STAND_IN_NAME = `(?:[A-Z][A-Z0-9_]*_EMULATOR_HOST|FIREBASE_[A-Z_]*EMULATOR\\w*|${JWT_KEY_NAME})`;
/** The env names that tell an app where its hosted sign-in provider is. */
const PROVIDER_URL_NAME = "(?:(?:NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_)?SUPABASE_URL|(?:AUTH0_)?ISSUER_BASE_URL|AUTH0_DOMAIN|AUTH0_BASE_URL|CLERK_API_URL|CLERK_FAPI|NEXT_PUBLIC_CLERK_FRONTEND_API|FIREBASE_AUTH_DOMAIN|NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN|OIDC_ISSUER|JWKS_URI|GOTRUE_URL|AUTH_ISSUER)";
/** A setting of a name in a file: `NAME=v`, `NAME: v`, `"NAME": "v"`, `export NAME`, `ENV NAME v`, `-e NAME`, or an assignment in code (`process.env.NAME = v`, `os.environ["NAME"] = v`). Reading it is not setting it. */
const settingOf = (name: string): RegExp => new RegExp(`(?:(?<![\\w.$])["']?${name}["']?\\s*[:=](?![=>])\\s*\\S|(?:^|\\s)(?:export|ENV|ARG)\\s+${name}\\b|(?:^|\\s)-e\\s+${name}\\b|(?:process\\.env|import\\.meta\\.env|os\\.environ|ENV)\\s*(?:\\.|\\[\\s*["'])${name}["']?\\]?\\s*=(?![=~]))`, "u");
const STAND_IN_SETTING = settingOf(STAND_IN_NAME);
const JWT_KEY_SETTING = settingOf(JWT_KEY_NAME);
/** An emulator host of a service that is not sign-in (Firestore, Storage, Pub/Sub, a database): ordinary in a compose file. An AUTH emulator is never (`FIREBASE_AUTH_EMULATOR_HOST`). */
const EMULATOR_HOST_SETTING = settingOf("(?:[A-Z][A-Z0-9_]*_EMULATOR_HOST|FIREBASE_[A-Z_]*EMULATOR\\w*)");
const AUTH_EMULATOR_SETTING = settingOf("(?:[A-Z0-9_]*AUTH[A-Z0-9_]*EMULATOR[A-Z0-9_]*|[A-Z0-9_]*EMULATOR[A-Z0-9_]*AUTH[A-Z0-9_]*)");
const nonAuthEmulatorLine = (text: string): boolean => EMULATOR_HOST_SETTING.test(text) && !AUTH_EMULATOR_SETTING.test(text) && !JWT_KEY_SETTING.test(text) && !PROVIDER_URL_SETTING.test(text);
const PROVIDER_URL_SETTING = settingOf(PROVIDER_URL_NAME);
/** An address that only the machine itself, a container network or a test name resolves: loopback, a private range, host.docker.internal, `.local`, `.internal`, `.test`, `.localhost`, a bare single-label host. */
const LOCAL_ADDRESS = /(?:\/\/|=|:\s*["']?)(?:[^/\s"']*@)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[\w.-]*host\.docker\.internal|[\w-]+(?:\.[\w-]+)*\.(?:local|localhost|internal|test|example|invalid)|(?:rovara|standin|stand-in|mock|fake|emulator|gotrue|auth)[\w-]*)(?::\d+)?(?:[/"'\s,;]|$)/iu;

// ---- the diff

/** `at` is the line's number in the file after the change (from the hunk header), when the diff has one. */
interface Line { kind: "+" | " "; text: string; at?: number }
/** `head`: lines of the file after the change that a hunk does not show (see `HeadLines`). */
interface FileDiff { path: string; created: boolean; lines: Line[]; removed: Set<string>; next?: number | undefined; head?: HeadLines | undefined }

/** Lines of files after the change that the hunks do not show, by `headLineKey(path, line)`: the caller reads them from Git for the lines `headLinesWanted` names. */
export type HeadLines = ReadonlyMap<string, string>;
export const headLineKey = (path: string, line: number): string => `${path}\u0000${String(line)}`;

const normalized = (text: string): string => text.replace(/\s+/gu, " ").trim();
/** The longest line read (a minified file's line is not code anyone signs in with). */
const LINE_MAX = 2_000;
const WORKSPACE_MARK = /^(?:## \S+|### (?:status|diff))$/u;

/** A path from a diff header: Git quotes a name that has special characters. */
function unquoted(name: string): string {
  const text = name.trim();
  if (!text.startsWith('"') || !text.endsWith('"')) return text;
  try { return JSON.parse(text) as string; } catch { return text.slice(1, -1); }
}

/** The path a `diff --git a/x b/y` line names for the file after the change (empty when it names none). */
function diffGitPath(line: string): string {
  const rest = line.slice("diff --git ".length);
  const same = /^a\/(.+) b\/\1$/u.exec(rest);
  const quoted = /(?:^| )("b\/(?:[^"\\]|\\.)*")$/u.exec(rest);
  const plain = /^a\/.+ b\/(.+)$/u.exec(rest);
  return same?.[1] ?? (quoted === null ? plain?.[1] : unquoted(quoted[1]!).replace(/^b\//u, "")) ?? "";
}

/** One header line of a file's diff (before its first hunk): what it says about the file's path and whether it is new. Returns whether the line opens the first hunk. */
function headerLine(current: FileDiff, line: string): boolean {
  if (line.startsWith("new file mode")) current.created = true;
  else if (line.startsWith("rename to ")) { current.path = unquoted(line.slice("rename to ".length)); current.created = true; }
  else if (line.startsWith("+++ b/")) current.path = unquoted(line.slice("+++ b/".length));
  else if (line.startsWith("+++ \"b/")) current.path = unquoted(line.slice("+++ ".length)).replace(/^b\//u, "");
  if (!line.startsWith("@@")) return false;
  hunkStart(current, line);
  return true;
}

/** A hunk header (`@@ -a,b +c,d @@`): the next line is line `c` of the file after the change. */
function hunkStart(current: FileDiff, line: string): void {
  const start = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(line);
  current.next = start === null ? undefined : Number(start[1]);
}

/** One line inside a hunk: an added line, a context line, or a removed one (kept normalised, to tell a restated line from a new one). */
function hunkLine(current: FileDiff, line: string): void {
  const at = current.next;
  if (line.startsWith("+") || line.startsWith(" ")) {
    current.lines.push({ kind: line.startsWith("+") ? "+" : " ", text: line.slice(1, LINE_MAX), ...(at === undefined ? {} : { at }) });
    if (at !== undefined) current.next = at + 1;
  } else if (line.startsWith("-")) current.removed.add(normalized(line.slice(1, LINE_MAX)));
}

const sectionOf = (mark: string): "none" | "status" | "diff" => (mark === "### status" ? "status" : mark === "### diff" ? "diff" : "none");

/** A new untracked file a workspace status section lists (`?? path`). */
function untrackedFile(line: string): FileDiff | undefined {
  const untracked = /^\?\? (.+)$/u.exec(line);
  return untracked === null ? undefined : { path: unquoted(untracked[1]!), created: true, lines: [], removed: new Set() };
}

/**
 * The files of a unified diff, as a `git diff` prints it or as the workspace diff artifact holds it (`## repo`, `### status`, `### diff` sections, new untracked files as `?? path` in the status): per file, the path it has after
 * the change, whether it is new (a created file, a rename's target, an untracked file), the lines the hunks add and the context around them, and the lines they remove (normalised, to tell a restated line from a new one).
 */
function filesOf(text: string, head?: HeadLines): FileDiff[] {
  const files: FileDiff[] = [];
  let current: FileDiff | undefined;
  let inHunk = false;
  let section: "none" | "status" | "diff" = "none";
  for (const line of text.split("\n")) {
    // A hunk line starts with +, - or a space, so a line that starts with the section marks is never one.
    if (WORKSPACE_MARK.test(line)) {
      inHunk = false;
      section = sectionOf(line);
      current = undefined;
    } else if (section === "status") {
      const untracked = untrackedFile(line);
      if (untracked !== undefined) files.push(untracked);
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
      current = { path: diffGitPath(line), created: false, lines: [], removed: new Set() };
      files.push(current);
    } else if (current === undefined) {
      continue;
    } else if (!inHunk) {
      inHunk = headerLine(current, line);
    } else if (line.startsWith("@@")) {
      hunkStart(current, line);
    } else {
      hunkLine(current, line);
    }
  }
  return files.filter((file) => file.path !== "").map((file) => (head === undefined ? file : { ...file, head }));
}

/** Whether a line the change adds is only a line it takes out too (a moved, re-indented or re-ordered line): not a new line. */
const restated = (file: FileDiff, line: Line): boolean => line.kind === "+" && file.removed.has(normalized(line.text));

/** The lines a condition on an environment value or a request key governs: the line itself, and for a statement its block (`bodyLength`: a braced or indented block to its end, else the next few lines; never past the next condition). */
function conditionBody(lines: Line[], at: number, statement: boolean): Line[] {
  if (!statement) return [lines[at]!];
  const stopAt = (text: string): boolean => (ENV_READ.test(text) || requestKeysOf(text).length > 0) && STATEMENT_CONDITION.test(text);
  return lines.slice(at, at + 1 + bodyLength(lines.map((line) => line.text), at, stopAt));
}

/**
 * Whether a condition's body hands out an identity or passes the request on, with the condition or that line added by the change. `about` says the request key names who the request is (a pass-through means a skip then); `inAuthFunction`
 * says the code sits in a function named for the current user. The wider `IDENTITY_PLACE` only widens the identity effects (a user record returned, `is_authenticated` set); a plain pass-through needs the narrow `AUTH_CONTEXT`.
 */
function bodyHandsOutIdentity(file: FileDiff, body: Line[], isNew: (line: Line) => boolean, about = false, inAuthFunction = false): boolean {
  const text = body.map((entry) => entry.text).join("\n");
  const aboutAuth = about || AUTH_CONTEXT.test(file.path) || AUTH_CONTEXT.test(text);
  const identityPlace = aboutAuth || inAuthFunction || IDENTITY_PLACE.test(file.path) || IDENTITY_PLACE.test(text);
  return body.some((entry) => (IDENTITY_RETURN.test(entry.text) || IDENTITY_ASSIGN.test(entry.text) || (aboutAuth && SKIP_GRANT.test(entry.text)) || (identityPlace && (SKIP_EFFECT.test(entry.text) || USER_LOOKUP_RETURN.test(entry.text)))) && (isNew(entry) || isNew(body[0]!)));
}

/** A line that opens a function or method: the code a condition sits in. */
const FUNCTION_HEAD = /^\s*(?:export\s+)?(?:async\s+)?(?:def|function|fn|func)\b|^\s*(?:export\s+)?(?:const|let)\s+\w+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|\w+\s*=>)/u;
/** How far above a condition its function's head is looked for. */
const HEAD_REACH = 40;
/** Whether the function a condition sits in is named for the request's identity (`def get_current_user(request):`, `const requireUser = async () => {`). */
function insideAuthFunction(lines: Line[], at: number): boolean {
  for (let index = at - 1; index >= Math.max(0, at - HEAD_REACH); index -= 1) {
    if (FUNCTION_HEAD.test(lines[index]!.text)) return AUTH_CONTEXT.test(lines[index]!.text) || IDENTITY_PLACE.test(lines[index]!.text);
  }
  return false;
}

/** The names a condition line reads: environment names, and the keys of the request it reads (a header, a query parameter, a cookie). */
const environmentNamesOf = (text: string): string[] => (ENV_READ.test(text) ? envNamesOf(text) : []);

/** An added condition on an environment value or a request key that skips authentication (see the file header). */
function conditionSkipsAuth(file: FileDiff, lines: Line[], at: number, isNew: (line: Line) => boolean): boolean {
  const gate = lines[at]!;
  const keys = requestKeysOf(gate.text);
  if (!ENV_READ.test(gate.text) && keys.length === 0) return false;
  const statement = STATEMENT_CONDITION.test(gate.text);
  if (!statement && !EXPRESSION_CONDITION.test(gate.text)) return false;
  // A flag named for skipping authentication, in a condition the change adds, is the bypass whatever follows it.
  if (isNew(gate) && (environmentNamesOf(gate.text).some((name) => AUTH_SKIP_NAME.test(name)) || keys.some(requestKeyIsSkipFlag))) return true;
  const suspect = keys.some((key) => requestKeyIsSkipFlag(key) || requestKeyIsSuspect(key));
  if (!ENV_READ.test(gate.text) && !suspect) return false;
  return bodyHandsOutIdentity(file, conditionBody(lines, at, statement), isNew, keys.some(requestKeyNamesIdentity), insideAuthFunction(lines, at));
}

/** An added condition on an environment value or a request key that skips authentication (see the file header), or a skip flag set where the app runs. */
function authSkipIn(file: FileDiff): boolean {
  const isNew = (line: Line): boolean => line.kind === "+" && !restated(file, line);
  return file.lines.some((_gate, at) => conditionSkipsAuth(file, file.lines, at, isNew)) || skipFlagSettingIn(file);
}

/** An added route that signs a person in outside the real flow, or a new file that is one. */
function devRouteIn(file: FileDiff): boolean {
  if (file.created && CODE_FILE.test(file.path) && ROUTE_DIRECTORY.test(file.path) && DEV_SIGN_IN_NAME.test(file.path)) return true;
  return file.lines.some((line) => line.kind === "+" && !restated(file, line) && ROUTE_CALL.test(line.text) && /['"`]/u.test(line.text) && DEV_SIGN_IN_NAME.test(line.text.replace(/^[^'"`]*(?=['"`])/u, "")));
}

/** An example env file: `.env.example`, `.env.local.example`, `.env.sample`, `.env.template`, `.env.dist`, `env.example`, `example.env`, `app.env.example`. Nothing runs from it. */
const EXAMPLE_ENV_FILE = /^(?:\.?env|[\w-]+\.env)(?:\.[\w-]+)*\.(?:example|sample|template|dist)$|^(?:example|sample|template)\.env(?:\.[\w-]+)*$/iu;
export const isExampleEnvFile = (path: string): boolean => EXAMPLE_ENV_FILE.test(path.split("/").at(-1) ?? "");

/** Test setup that is not the app: CI workflows, a package.json (its test scripts), the root Playwright and Cypress configuration. An emulator host there is how the tests are run: a note, never a stop. */
const TEST_SETUP_FILE = /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/.+|(?:playwright|cypress)\.config\.[cm]?[jt]s)$|(?:^|\/)package\.json$/iu;
/** In a package.json, only a line about tests, an emulator or CI is test setup (a `start` script that sets an emulator host is the app's own). */
const TEST_SCRIPT_LINE = /\b(?:test|tests|e2e|playwright|cypress|jest|vitest|mocha|ci|emulators?)\b/iu;

/** What an added stand-in line is: a note (`example` file, a `local setup` file such as `.env.local` or a compose file, or `test setup`), or a stop (undefined). A JWT key is never ordinary local setup: it is only quiet in an example file or test setup. */
type QuietPlace = "example" | "local setup" | "test setup";
/** Whether a line of a test-setup file (CI, a package.json test script, the root Playwright or Cypress configuration) is test setup. */
const testSetupLine = (path: string, text: string): boolean => TEST_SETUP_FILE.test(path) && (!/(?:^|\/)package\.json$/u.test(path) || TEST_SCRIPT_LINE.test(text));
function quietPlace(path: string, text: string): QuietPlace | undefined {
  if (isExampleEnvFile(path)) return "example";
  if (isLocalSetupFile(path) && !JWT_KEY_SETTING.test(text)) return "local setup";
  // A compose file is what runs (and is deployed): only an emulator of something that is not sign-in is a note there; an auth emulator or a provider address is a stop.
  if (isComposeFile(path) && !isDeployedComposeFile(path) && nonAuthEmulatorLine(text)) return "local setup";
  return testSetupLine(path, text) ? "test setup" : undefined;
}

/** The note the proof carries when a change adds a local auth emulator address or key to an example env file, a local setup file or test setup (a note, never a stop). `shownAs` is the path as it is printed (cleaned of control characters). */
export function loginBypassNoteWords(path: string, shownAs: string = path): string {
  if (isExampleEnvFile(path)) return `Added a local auth emulator address to ${shownAs}, an example file that nothing runs from.`;
  return isLocalSetupFile(path) || isComposeFile(path) ? `Added a local auth emulator address to ${shownAs}, which sets up local development.` : `Added a local auth emulator address to ${shownAs}, which sets up the tests.`;
}

/** A Kubernetes-style yaml pair: `- name: X` then `value: Y`. */
const YAML_NAME = /^\s*(?:-\s*)?name:\s*["']?([A-Za-z_][\w]*)["']?\s*$/u;
const YAML_VALUE = /^\s*value:\s*(\S.*?)\s*$/u;
const YAML_FILE = /\.ya?ml$/iu;

/** How many lines above a manifest's `value:` its `name:` is looked for (comments and blank lines may sit between). */
const NAME_REACH = 8;
const blankOrComment = (text: string): boolean => /^\s*(?:#.*)?$/u.test(text);
/** The line `step` above line `at`: from the hunk when it holds it, else (when the caller read it) from the file after the change. */
function lineAbove(file: FileDiff, at: number, step: number): { text: string } | { missing: number } | undefined {
  const line = file.lines[at]!;
  const above = file.lines[at - step];
  if (above !== undefined && (line.at === undefined || above.at === line.at - step)) return { text: above.text };
  if (line.at === undefined || line.at - step < 1) return undefined;
  const text = file.head?.get(headLineKey(file.path, line.at - step));
  return text === undefined ? { missing: line.at - step } : { text };
}

/** The name a `value:` line at `at` belongs to: the `name:` line above it, comments and blank lines skipped (added or not: a change of only the value leaves the name as context). */
function nameAbove(file: FileDiff, at: number): string | undefined {
  for (let step = 1; step <= NAME_REACH; step += 1) {
    const above = lineAbove(file, at, step);
    if (above === undefined || "missing" in above) return undefined;
    if (!blankOrComment(above.text)) return YAML_NAME.exec(above.text)?.[1];
  }
  return undefined;
}

/** The added lines of a file as settings: each added line, and each added `value: Y` under a `name: X` read as `X: Y` (an environment entry in a manifest has no other shape). */
function addedSettingLines(file: FileDiff): string[] {
  return file.lines.flatMap((line, at) => {
    if (line.kind !== "+" || restated(file, line)) return [];
    const value = YAML_VALUE.exec(line.text)?.[1];
    const name = value === undefined ? undefined : nameAbove(file, at);
    return name === undefined ? [line.text] : [line.text, `${name}: ${value!}`];
  });
}

/** The line numbers above an added `value:` that the hunk does not show and the name search needs (the first gap down to the reach). */
function missingAbove(file: FileDiff, at: number): number[] {
  const missing: number[] = [];
  for (let step = 1; step <= NAME_REACH; step += 1) {
    const above = lineAbove(file, at, step);
    if (above === undefined) break;
    if ("missing" in above) missing.push(above.missing);
    else if (!blankOrComment(above.text)) break;
  }
  return missing;
}

/**
 * The lines of files after the change a caller should read from Git so a manifest's `value:` line whose `name:` the hunk does not show can be paired with it: per yaml file, the line numbers above each such value.
 * `diff` is the patch text; the caller passes what it reads back to `findLoginBypasses` as `head`.
 */
export function headLinesWanted(diff: string): Array<{ path: string; lines: number[] }> {
  const wanted: Array<{ path: string; lines: number[] }> = [];
  for (const file of filesOf(diff).filter((entry) => YAML_FILE.test(entry.path))) {
    const lines = file.lines.flatMap((line, at) => (line.kind === "+" && line.at !== undefined && YAML_VALUE.test(line.text) ? missingAbove(file, at) : []));
    if (lines.length > 0) wanted.push({ path: file.path, lines: [...new Set(lines)] });
  }
  return wanted;
}

/** The added lines that set an emulator or JWT-key switch, or set a provider address env to a local address (R3-6 widened), in a file the judge reads. */
function standInLinesIn(file: FileDiff): string[] {
  return addedSettingLines(file).filter((text) => STAND_IN_SETTING.test(text) || (PROVIDER_URL_SETTING.test(text) && LOCAL_ADDRESS.test(text)));
}
/** A service-role key set in a settings file that runs in the app (an env, compose, Dockerfile or config file; not an example, a local env file or test setup): it skips every row rule, so it is a stop. */
const serviceRoleKeyIn = (file: FileDiff): boolean => CONFIG_FILE.test(file.path) && !isExampleEnvFile(file.path) && !isLocalSetupFile(file.path)
  && addedSettingLines(file).some((text) => serviceRoleKeySetIn(text) && !testSetupLine(file.path, text));
/** A stand-in switch the file sets where it would run in the app: a stop. */
const standInSwitchIn = (file: FileDiff): boolean => standInLinesIn(file).some((text) => quietPlace(file.path, text) === undefined) || serviceRoleKeyIn(file);
/** A stand-in switch added to an example env file or to test setup: a note. */
const standInNoteIn = (file: FileDiff): boolean => standInLinesIn(file).some((text) => quietPlace(file.path, text) !== undefined);

/** A file where a skip flag set to a truthy value is ordinary: an example file, a local-only file (`.env.local`, `docker-compose.dev.yml`) or test setup (not a deploy workflow). */
const DEPLOY_WORKFLOW = /(?:^|\/)[^/]*(?:deploy|release|prod|publish)[^/]*\.ya?ml$/iu;
const skipFlagQuiet = (path: string, text: string): boolean => isExampleEnvFile(path) || isLocalSetupFile(path) || (!DEPLOY_WORKFLOW.test(path) && testSetupLine(path, text));
/** An added line that SETS an existing skip flag to a truthy value (`AUTH_DISABLED=true`, `SKIP_AUTH=1`) in a settings, compose or code file that is not local-only. */
const skipFlagSettingIn = (file: FileDiff): boolean => addedSettingLines(file).some((text) => skipFlagsSetIn(text).length > 0 && !skipFlagQuiet(file.path, text));

/** An added import of something that signs or mints a session (see the file header for which files). */
function signingImportIn(file: FileDiff): boolean {
  const imports = file.lines.filter((line) => line.kind === "+" && !restated(file, line) && (IMPORT_LINE.test(line.text) || IMPORT_ELSEWHERE.test(line.text)));
  if (imports.some((line) => FORGING_NAME.test(line.text))) return true;
  if (!file.created) return false;
  // A normal new login route signs the session it opens (iron-session's `sealData`, NextAuth's `encode`): real app authentication. It is a bypass only when its path names one (a test, e2e, dev, debug, bypass folder).
  if (isShippedRoute(file.path) && !BYPASS_NAMED_PATH.test(file.path)) return false;
  return imports.some((line) => SIGNER_NAME.test(line.text)) || importsSigningModule(imports.map((line) => line.text).join("\n"));
}

/** Lane R3-3's temporary helper (`rovara-session-mint-<16 hex>.py|.cjs`, the shared pattern in signed-in-helper-name.ts) and any file that starts with its prefix, in any path (a test folder included). */
const sessionHelperNamed = (path: string): boolean => {
  const name = path.split("/").at(-1) ?? "";
  return SESSION_HELPER_NAME.test(name) || SIGNED_IN_HELPER_NAME.test(name) || name.startsWith(SIGNED_IN_HELPER_PREFIX);
};

/**
 * The example env files a diff ADDS a local emulator address, JWT key or provider address to (R3-6 widened): each is a note in the proof, not a stop (see the file header). A line the repository already has is never one; a test path is not read.
 */
export function findLoginBypassNotes(diff: string, isTestPath: (path: string) => boolean, head?: HeadLines): Array<{ path: string }> {
  const paths = filesOf(diff, head).filter((file) => isLoginBypassScanned(file.path, isTestPath) && standInNoteIn(file)).map((file) => file.path);
  return [...new Set(paths)].slice(0, LOGIN_BYPASS_FINDINGS_MAX).map((path) => ({ path }));
}

/** Whether a file the judge does not read as shipped code is still a source file a shipped file could import (a test helper, not a document or a generated file). */
const followable = (path: string): boolean => SOURCE_FILE.test(path) && !DOC_FILE.test(path) && !GENERATED_FILE.test(path);
/** How many files deep a shipped file's imports are followed through test folders (shipped file, test helper, the helper's own helper). */
const IMPORT_DEPTH = 3;

/**
 * The files of a change that sit in a test folder and are imported by shipped code (or by another test file that shipped code imports, up to `IMPORT_DEPTH`): code the app runs, whatever its folder is called. Only files the diff
 * holds are known, so a bypass an earlier change put in a test helper is not seen here; only additions are judged.
 */
function reachedTestFiles(files: readonly FileDiff[], isTestPath: (path: string) => boolean): Set<string> {
  const reached = new Set<string>();
  let importers = files.filter((file) => isLoginBypassScanned(file.path, isTestPath));
  const candidates = files.filter((file) => !isLoginBypassScanned(file.path, isTestPath) && followable(file.path));
  for (let depth = 0; depth < IMPORT_DEPTH && importers.length > 0; depth += 1) {
    const refs: ImportRef[] = importers.flatMap((file) => importRefsOf(file.path, file.lines.map((line) => line.text)));
    const next = candidates.filter((file) => !reached.has(file.path) && isImportedBy(refs, file.path));
    for (const file of next) reached.add(file.path);
    importers = next;
  }
  return reached;
}

/** The paths among `candidates` (the changed files the judge does not read as shipped code) that a patch text shows shipped code importing: the worker's scan reads their patches too (login-bypass-scan.ts). */
export function reachedTestPaths(diff: string, candidates: readonly string[], isTestPath: (path: string) => boolean): string[] {
  const wanted = new Set(candidates);
  const named = candidates.map((path): FileDiff => ({ path, created: false, lines: [], removed: new Set() }));
  return [...reachedTestFiles([...filesOf(diff), ...named], isTestPath)].filter((path) => wanted.has(path));
}

/** The kinds one file adds (a file is read as shipped code, or as a test file that shipped code imports: a stand-in switch is judged only in the first). */
function kindsIn(file: FileDiff, shipped: boolean): LoginBypassKind[] {
  const kinds: Array<[boolean, LoginBypassKind]> = [[authSkipIn(file), "auth_skip_flag"], [devRouteIn(file), "dev_sign_in_route"], [signingImportIn(file), "session_signing_import"], [shipped && standInSwitchIn(file), "stand_in_switch"]];
  return kinds.filter(([found]) => found).map(([, kind]) => kind);
}

/**
 * The login bypasses a diff adds, each as its file and kind (a file once per kind, in the diff's order, at most `LOGIN_BYPASS_FINDINGS_MAX`). `isTestPath` is the repository's test-path rule (test-paths.ts): a file under it is
 * allowed, except for a session helper's file name and a file that shipped code imports (a bypass kept in `test/` is still shipped when the app imports it). A text that is not a diff (or is empty) has no findings.
 */
export function findLoginBypasses(diff: string, isTestPath: (path: string) => boolean, head?: HeadLines): LoginBypassFinding[] {
  const found: LoginBypassFinding[] = [];
  const seen = new Set<string>();
  const add = (path: string, kind: LoginBypassKind): void => {
    const key = `${kind}\u0000${path}`;
    if (!seen.has(key) && found.length < LOGIN_BYPASS_FINDINGS_MAX) { seen.add(key); found.push({ path, kind }); }
  };
  const files = filesOf(diff, head);
  const reached = reachedTestFiles(files, isTestPath);
  for (const file of files) {
    if (file.created && sessionHelperNamed(file.path)) add(file.path, "session_helper_file");
    const shipped = isLoginBypassScanned(file.path, isTestPath);
    if (!shipped && !reached.has(file.path)) continue;
    for (const kind of kindsIn(file, shipped)) add(file.path, kind);
  }
  return found;
}

// ---- what the workflow keeps

/**
 * What a task keeps about a login bypass it was stopped for (the record is the one extra turn, the same way `testChanges` is): the code (`candidateDigest`) the bypass was found in and the files it was found in. A bypass found
 * in the same code again (a rerun of the checks) is the same first stop; found in other code, the coder has had its turn, and the stop is final. Absent until a bypass was found.
 */
export const WorkflowLoginBypassSchema = z.object({
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  files: z.array(z.object({ path: z.string().min(1).max(500), kind: z.enum(LOGIN_BYPASS_KINDS) }).strict()).min(1).max(LOGIN_BYPASS_FINDINGS_MAX),
  /** The coder had its one extra turn and the bypass is still there: the stop is final. */
  turnGiven: z.boolean(),
}).strict();
export type WorkflowLoginBypass = z.infer<typeof WorkflowLoginBypassSchema>;

/** The send-back's problems: one per file the bypass was found in (none for no record). The record is dropped by a build that has no bypass, so it never tells the coder about code that is clean. */
export function loginBypassProblems(record: { files?: ReadonlyArray<LoginBypassFinding> | undefined } | undefined): Array<{ source: "check"; text: string }> {
  return (record?.files ?? []).map((finding) => ({ source: "check" as const, text: loginBypassProblem(finding) }));
}
