// R3-3 (RUNG3-SPIKE-1210.md section 4): the SOURCE of the path-(c) helpers, one per stack. Each is a small program that runs in the sandbox, in the app's own checkout, with the app's own libraries: it mints the signed-in
// session a person's browser would hold, with the run's signing secret, and prints one line `ROVARA_MINT_OK {"value": "..."}`. Everything else it prints is dropped by the caller; on a failure it prints only a code word
// (`ROVARA_MINT_ERR:<code>`), never a message, because a library's own message can carry a value of the run.
//
// These are text, not files of the repo: `signed-in-minters.ts` writes one into the test folder with a random name at run time, runs it, and deletes it. No secret is in the text. Everything the helper needs arrives in its
// environment (`ROVARA_MINT_*`, and the signing secret under the app's own env name, which `ROVARA_MINT_SECRET_ENV` names).
//
// What each stack needs from the app (a stack that lacks it ends as "couldn't check", never as a pass):
//   django-session     DJANGO_SETTINGS_MODULE in the env; the app's own SESSION_ENGINE (database, cache-less files, or signed cookies). The user is found by email or created through the user model. Flags: admin and staff are
//                      `is_staff`; owner has none; `is_superuser` only for an explicit superuser role or an app whose admin role is the superuser. The flags the user ends with are printed (`flags`). A database whose HOST is not
//                      the sandbox's own (`ROVARA_MINT_ALLOWED_HOSTS`) ends the helper with `external_database`.
//   nextauth-jwt       `next-auth/jwt` (v4) or `@auth/core/jwt` (v5): the app's own `encode`, salted with the cookie name for v5 (v4 takes no salt). The token carries `role`, which the app's `jwt` callback usually reads.
//   nextauth-db        `@prisma/client` with the default adapter model names (`user`, `session`). The user is found by email or created.
//   express-jwt        `jsonwebtoken`, HS256, the claims `sub`, `id`, `userId`, `email`, `role`, `roles`.
//   express-session-db `connect-pg-simple` (`pg`, DATABASE_URL, table `session`) or `connect-redis` (`ioredis` or `redis`, REDIS_URL, prefix `sess:`). The user must exist: its id is read from the app's users table.
//                      The cookie is `s:` plus the HMAC of the session id with the run's secret (what `cookie-signature` makes), URL-encoded.
// MemoryStore, `cookie-session` and the Rails cookie store cannot be minted from outside the app's process: they have no helper, and the run falls back to path (b), the app's own sign-up.

export const SIGNED_IN_STACKS = ["django-session", "nextauth-jwt", "nextauth-db", "express-jwt", "express-session-db"] as const;
export type SignedInStack = (typeof SIGNED_IN_STACKS)[number];

/** What a helper's output looks like on its one good line. */
export const MINT_OK_MARKER = "ROVARA_MINT_OK ";
/** What a failing helper prints on stderr, before a short code word. */
export const MINT_ERR_MARKER = "ROVARA_MINT_ERR:";

const DJANGO = String.raw`import json
import os
import sys

sys.path.insert(0, os.getcwd())
E = os.environ


def fail(code):
    sys.stderr.write("ROVARA_MINT_ERR:" + code + "\n")
    sys.exit(1)


email = E.get("ROVARA_MINT_EMAIL", "")
password = E.get("ROVARA_MINT_PASSWORD", "")
role = E.get("ROVARA_MINT_ROLE", "")
if not email:
    fail("no_account")
try:
    import django
    from importlib import import_module

    django.setup()
    from django.conf import settings
    allowed = [item.strip().lower() for item in E.get("ROVARA_MINT_ALLOWED_HOSTS", "").split(",") if item.strip()]
    for config in settings.DATABASES.values():
        host = str(config.get("HOST") or "").lower()
        if host and not host.startswith("/") and host not in allowed:
            fail("external_database")
    from django.contrib.auth import get_user_model, SESSION_KEY, BACKEND_SESSION_KEY, HASH_SESSION_KEY
except Exception:
    fail("app_not_ready")

try:
    User = get_user_model()
    username_field = User.USERNAME_FIELD
    email_field = getattr(User, "EMAIL_FIELD", "email")
    names = [f.name for f in User._meta.get_fields()]
    user = None
    if email_field in names:
        user = User._default_manager.filter(**{email_field: email}).first()
    if user is None and username_field in names:
        user = User._default_manager.filter(**{username_field: email}).first()
    if user is None:
        kwargs = {username_field: email}
        if email_field in names and email_field != username_field:
            kwargs[email_field] = email
        kwargs["password"] = password
        user = User._default_manager.create_user(**kwargs)
    # The flags a role gets, and no more: admin is a staff user, staff is a staff user, owner has no flag. A superuser skips every
    # permission check, so a role check could pass for the wrong reason: only an explicit superuser role, or an app whose own admin
    # role IS the superuser (ROVARA_MINT_ADMIN_IS_SUPERUSER=1, from the profile), gets that flag.
    wanted = {"admin": ["is_staff"], "administrator": ["is_staff"], "staff": ["is_staff"], "superuser": ["is_staff", "is_superuser"]}.get(role, [])
    if os.environ.get("ROVARA_MINT_ADMIN_IS_SUPERUSER") == "1" and role in ("admin", "administrator"):
        wanted = ["is_staff", "is_superuser"]
    if wanted:
        for flag in wanted:
            if flag in names:
                setattr(user, flag, True)
        user.save()
    try:
        from django.contrib.auth.models import Group

        group = Group.objects.filter(name=role).first()
        if group is not None:
            user.groups.add(group)
    except Exception:
        pass
    engine = import_module(settings.SESSION_ENGINE)
    store = engine.SessionStore()
    store[SESSION_KEY] = user._meta.pk.value_to_string(user)
    store[BACKEND_SESSION_KEY] = settings.AUTHENTICATION_BACKENDS[0]
    store[HASH_SESSION_KEY] = user.get_session_auth_hash()
    store.save()
    value = store.session_key
except Exception:
    fail("mint_failed")
if not value:
    fail("mint_failed")
flags = [flag for flag in ("is_staff", "is_superuser") if getattr(user, flag, False)]
sys.stdout.write("ROVARA_MINT_OK " + json.dumps({"value": value, "flags": flags}) + "\n")
`;

/** The shared start of every Node helper: the app's own modules, the run's values from env, and the two ways to end. */
const NODE_PRELUDE = String.raw`"use strict";
const nodePath = require("node:path");
const nodeCrypto = require("node:crypto");
const { createRequire } = require("node:module");
const appRequire = createRequire(nodePath.join(process.cwd(), "package.json"));
const E = process.env;
const email = E.ROVARA_MINT_EMAIL || "";
const role = E.ROVARA_MINT_ROLE || "";
const cookieName = E.ROVARA_MINT_COOKIE || "";
const secret = E[E.ROVARA_MINT_SECRET_ENV || ""] || "";
const subject = "rovara-" + nodeCrypto.createHash("sha256").update(email).digest("hex").slice(0, 16);
function fail(code) { process.stderr.write("ROVARA_MINT_ERR:" + code + "\n"); process.exit(1); }
function finish(value) {
  if (typeof value !== "string" || value.length === 0) fail("mint_failed");
  process.stdout.write("ROVARA_MINT_OK " + JSON.stringify({ value: value }) + "\n");
  process.exit(0);
}
function load(name) { try { return appRequire(name); } catch (_) { return undefined; } }
if (!email) fail("no_account");
`;

const NEXTAUTH_JWT = String.raw`
(async () => {
  if (!secret) fail("no_secret");
  let encode;
  for (const name of ["next-auth/jwt", "@auth/core/jwt"]) {
    const loaded = load(name);
    if (loaded && typeof loaded.encode === "function") { encode = loaded.encode; break; }
    try { const esm = await import(name); if (typeof esm.encode === "function") { encode = esm.encode; break; } } catch (_) { /* try the next library */ }
  }
  if (!encode) fail("app_not_ready");
  // Auth.js v5 salts the key with the cookie name; next-auth v4 uses an empty salt (its own getToken decodes with none).
  const meta = load("next-auth/package.json");
  const v5 = meta ? /^5\./.test(String(meta.version)) : !load("next-auth/jwt");
  const token = { name: email, email: email, picture: null, sub: subject, id: subject, role: role, roles: [role] };
  finish(await encode({ token: token, secret: secret, salt: v5 ? cookieName : "", maxAge: 3600 }));
})().catch(() => fail("mint_failed"));
`;

const NEXTAUTH_DB = String.raw`
(async () => {
  const prismaModule = load("@prisma/client");
  if (!prismaModule || !prismaModule.PrismaClient) fail("app_not_ready");
  const prisma = new prismaModule.PrismaClient();
  try {
    let user = await prisma.user.findUnique({ where: { email: email } });
    if (!user) {
      try { user = await prisma.user.create({ data: { email: email, name: email, emailVerified: new Date(), role: role } }); }
      catch (_) { user = await prisma.user.create({ data: { email: email, name: email, emailVerified: new Date() } }); }
    }
    const sessionToken = nodeCrypto.randomBytes(32).toString("hex");
    await prisma.session.create({ data: { sessionToken: sessionToken, userId: user.id, expires: new Date(Date.now() + 3600 * 1000) } });
    finish(sessionToken);
  } finally { await prisma.$disconnect().catch(() => undefined); }
})().catch(() => fail("mint_failed"));
`;

const EXPRESS_JWT = String.raw`
(async () => {
  if (!secret) fail("no_secret");
  const jwt = load("jsonwebtoken");
  if (!jwt || typeof jwt.sign !== "function") fail("app_not_ready");
  const claims = { sub: subject, id: subject, userId: subject, email: email, role: role, roles: [role] };
  finish(jwt.sign(claims, secret, { algorithm: "HS256", expiresIn: "1h" }));
})().catch(() => fail("mint_failed"));
`;

const EXPRESS_SESSION_DB = String.raw`
(async () => {
  if (!secret) fail("no_secret");
  const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
  const usersTable = E.ROVARA_MINT_USER_TABLE || "users";
  const sessionTable = E.ROVARA_MINT_SESSION_TABLE || "session";
  if (!identifier.test(usersTable) || !identifier.test(sessionTable)) fail("bad_table");
  const pgPackage = load("pg");
  if (!pgPackage || !E.DATABASE_URL) fail("app_not_ready");
  const sid = nodeCrypto.randomBytes(24).toString("base64url");
  const sess = { cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600 * 1000).toISOString(), httpOnly: true, path: "/" } };
  const pool = new pgPackage.Pool({ connectionString: E.DATABASE_URL });
  try {
    const found = await pool.query('SELECT id FROM "' + usersTable + '" WHERE email = $1 LIMIT 1', [email]);
    if (!found.rows.length) fail("no_user");
    sess.passport = { user: found.rows[0].id };
    if (load("connect-pg-simple")) {
      await pool.query('INSERT INTO "' + sessionTable + '" (sid, sess, expire) VALUES ($1, $2, $3)', [sid, JSON.stringify(sess), new Date(Date.now() + 3600 * 1000)]);
    } else if (load("connect-redis")) {
      const prefix = E.ROVARA_MINT_REDIS_PREFIX || "sess:";
      const url = E.REDIS_URL || "";
      if (!url) fail("app_not_ready");
      const ioredis = load("ioredis");
      if (ioredis) {
        const client = new (ioredis.default || ioredis)(url);
        try { await client.set(prefix + sid, JSON.stringify(sess), "EX", 3600); } finally { client.disconnect(); }
      } else {
        const redis = load("redis");
        if (!redis) fail("app_not_ready");
        const client = redis.createClient({ url: url });
        await client.connect();
        try { await client.set(prefix + sid, JSON.stringify(sess), { EX: 3600 }); } finally { await client.quit().catch(() => undefined); }
      }
    } else { fail("store_not_supported"); }
  } finally { await pool.end().catch(() => undefined); }
  const mac = nodeCrypto.createHmac("sha256", secret).update(sid).digest("base64").replace(/=+$/, "");
  finish(encodeURIComponent("s:" + sid + "." + mac));
})().catch(() => fail("mint_failed"));
`;

export type SignedInHelperSource = Readonly<{ runtime: "python" | "node"; extension: "py" | "cjs"; source: string }>;

/** The text of the helper for a stack. Pure: the same text every time, with no value of any run in it. */
export function signedInHelperSource(stack: SignedInStack): SignedInHelperSource {
  switch (stack) {
    case "django-session": return { runtime: "python", extension: "py", source: DJANGO };
    case "nextauth-jwt": return { runtime: "node", extension: "cjs", source: NODE_PRELUDE + NEXTAUTH_JWT };
    case "nextauth-db": return { runtime: "node", extension: "cjs", source: NODE_PRELUDE + NEXTAUTH_DB };
    case "express-jwt": return { runtime: "node", extension: "cjs", source: NODE_PRELUDE + EXPRESS_JWT };
    case "express-session-db": return { runtime: "node", extension: "cjs", source: NODE_PRELUDE + EXPRESS_SESSION_DB };
  }
}
