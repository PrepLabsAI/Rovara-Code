// ONE-PLAN 1210, RUNG 3, R3-1: the auth scan, from a fixture repository of each stack. The scan reads files and names; it never runs anything and never keeps a value. A hosted provider is recorded as data like any other.
import { describe, expect, it } from "vitest";
import { ProjectProfileSchema, type AuthFacts, type CapabilityEvidence } from "@agentx/contracts";
import { boundedReader, profileProject, readAuth, readAppEnv, scanRepository, withAuthEnv, type UnitRun } from "@agentx/environment";

type Files = Record<string, string>;
const reader = (files: Files) => boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader;
const authOf = async (files: Files): Promise<AuthFacts | undefined> => {
  const r = reader(files);
  return readAuth(r, await readAppEnv(r));
};
const pkg = (dependencies: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ scripts: { start: "node server.js" }, dependencies, ...extra });
const names = (auth: AuthFacts | undefined) => (auth?.env ?? []).map((entry) => entry.name);
const kindOf = (auth: AuthFacts | undefined, name: string) => auth?.env.find((entry) => entry.name === name)?.kind;

/** Values that must never appear anywhere in a profile. */
// Built from pieces so no key-shaped literal sits in the source (the secret scanners read added lines).
const REAL_VALUES = [["sk", "_live_REALLYSECRET0123456789"], ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"], ["AK", "IAABCDEFGHIJKLMNOP"], ["hunter2-", "super-secret-password"], ["s3cr3t-", "hardcoded-django-key-9f8e7d"], ["dotenv-only-", "value-77c1e0a4b9"]].map((parts) => parts.join(""));

const FIXTURES: Record<string, { files: Files; expect: Partial<AuthFacts> & { envHas?: string[] } }> = {
  "NextAuth JWT": {
    files: {
      "package.json": pkg({ next: "14.2.0", "next-auth": "4.24.5", react: "18" }),
      "app/api/auth/[...nextauth]/route.ts": 'import NextAuth from "next-auth";\nimport GitHub from "next-auth/providers/github";\nexport const authOptions = { providers: [GitHub({ clientId: process.env.GITHUB_ID!, clientSecret: process.env.GITHUB_SECRET! })], session: { strategy: "jwt" }, secret: process.env.NEXTAUTH_SECRET };\n',
      ".env.example": "NEXTAUTH_SECRET=changeme\nNEXTAUTH_URL=http://localhost:3000\nGITHUB_ID=\nGITHUB_SECRET=\nDATABASE_URL=postgres://localhost/app\n",
    },
    expect: { library: "next-auth", stack: "nextjs", sessionKind: "jwt", secretEnv: "NEXTAUTH_SECRET", signUp: false, envHas: ["NEXTAUTH_SECRET", "NEXTAUTH_URL", "GITHUB_ID", "GITHUB_SECRET"] },
  },
  "NextAuth with a DB adapter": {
    files: {
      "package.json": pkg({ next: "15.0.0", "next-auth": "5.0.0-beta.25", "@auth/prisma-adapter": "2", "@prisma/client": "5" }),
      "auth.ts": 'import NextAuth from "next-auth";\nimport { PrismaAdapter } from "@auth/prisma-adapter";\nexport const { auth, handlers } = NextAuth({ adapter: PrismaAdapter(prisma), providers: [] });\n',
      "prisma/schema.prisma": "model Session { id String @id }\n",
      "prisma/seed.ts": "// seed users\n",
      ".env.example": "AUTH_SECRET=\nAUTH_GITHUB_ID=\nDATABASE_URL=postgres://localhost/app\n",
    },
    expect: { library: "next-auth", stack: "nextjs", sessionKind: "db", secretEnv: "AUTH_SECRET", repoLogin: ["seed"], envHas: ["AUTH_SECRET", "AUTH_GITHUB_ID"] },
  },
  "Django": {
    files: {
      "requirements.txt": "Django==4.2\npsycopg2-binary\n",
      "manage.py": "# django",
      "mysite/settings.py": "import os\nINSTALLED_APPS = ['django.contrib.auth', 'django.contrib.sessions']\nSECRET_KEY = os.environ['DJANGO_SECRET_KEY']\nSESSION_ENGINE = 'django.contrib.sessions.backends.db'\n",
      "mysite/urls.py": "from django.urls import path\nurlpatterns = [path('signup/', views.signup)]\n",
      "accounts/fixtures/users.json": "[]",
      ".env.example": "DJANGO_SECRET_KEY=\nDATABASE_URL=postgres://localhost/app\n",
    },
    expect: { library: "django.contrib.auth", stack: "django", sessionKind: "db", secretEnv: "DJANGO_SECRET_KEY", signUp: true, repoLogin: ["fixtures"], envHas: ["DJANGO_SECRET_KEY"] },
  },
  "Express with Passport and a DB store": {
    files: {
      "package.json": pkg({ express: "4", passport: "0.7", "passport-local": "1", "express-session": "1.17", "connect-pg-simple": "9", pg: "8" }),
      "server.js": 'const session = require("express-session");\nconst PgStore = require("connect-pg-simple")(session);\napp.use(session({ store: new PgStore(), secret: process.env.SESSION_SECRET, resave: false }));\napp.post("/register", register);\n',
      "db/seeds.rb": "",
      ".env.example": "SESSION_SECRET=dev\nDATABASE_URL=postgres://localhost/app\n",
    },
    expect: { library: "passport", stack: "express", sessionKind: "db", secretEnv: "SESSION_SECRET", signUp: true, envHas: ["SESSION_SECRET"] },
  },
  "express-session MemoryStore": {
    files: {
      "package.json": pkg({ express: "4", "express-session": "1.17" }),
      "app.js": 'const session = require("express-session");\napp.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));\n',
    },
    expect: { library: "express-session", stack: "express", sessionKind: "memory", secretEnv: "SESSION_SECRET", signUp: false },
  },
  "Rails Devise": {
    files: {
      Gemfile: "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\ngem 'devise'\n",
      "config/initializers/session_store.rb": "Rails.application.config.session_store :cookie_store, key: '_app_session'\n",
      "config/routes.rb": "Rails.application.routes.draw do\n  devise_for :users\nend\n",
      "app/models/user.rb": "class User < ApplicationRecord\n  devise :database_authenticatable, :registerable, :recoverable\nend\n",
      "spec/factories/users.rb": "FactoryBot.define { factory :user }\n",
      "db/seeds.rb": "User.create!\n",
      ".env.example": "SECRET_KEY_BASE=\nDATABASE_URL=postgres://localhost/app\n",
    },
    expect: { library: "devise", stack: "rails", sessionKind: "cookie-store", secretEnv: "SECRET_KEY_BASE", signUp: true, repoLogin: ["seed", "factories"], envHas: ["SECRET_KEY_BASE"] },
  },
  "Clerk": {
    files: {
      "package.json": pkg({ next: "14", "@clerk/nextjs": "5" }),
      "app/sign-up/[[...sign-up]]/page.tsx": "export default function Page() { return null }\n",
      "middleware.ts": 'import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();\n',
      "playwright.config.ts": "export default { projects: [{ name: 'setup', testMatch: /.*\\.setup\\.ts/ }] };\n",
      ".env.example": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_xxxx\nCLERK_SECRET_KEY=sk_test_xxxx\n",
    },
    expect: { library: "clerk", stack: "nextjs", sessionKind: "hosted", provider: "clerk", signUp: true, repoLogin: ["playwright_setup"], envHas: ["CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"] },
  },
  "Supabase": {
    files: {
      "package.json": pkg({ next: "14", "@supabase/supabase-js": "2", "@supabase/ssr": "0.4" }),
      "lib/supabase.ts": 'import { createServerClient } from "@supabase/ssr";\nexport const url = process.env.NEXT_PUBLIC_SUPABASE_URL;\nexport const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;\n',
      ".env.example": "NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co\nSUPABASE_SERVICE_ROLE_KEY=\n",
    },
    expect: { library: "supabase", stack: "nextjs", sessionKind: "hosted", provider: "supabase", envHas: ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"] },
  },
  "Firebase": {
    files: {
      "package.json": pkg({ express: "4", "firebase-admin": "12" }),
      "server.js": 'const admin = require("firebase-admin");\nadmin.auth().verifyIdToken(token);\nconst creds = process.env.GOOGLE_APPLICATION_CREDENTIALS;\n',
      ".env.example": "FIREBASE_PROJECT_ID=demo\nFIREBASE_PRIVATE_KEY=\n",
    },
    expect: { library: "firebase", stack: "express", sessionKind: "hosted", provider: "firebase", envHas: ["FIREBASE_PROJECT_ID", "FIREBASE_PRIVATE_KEY", "GOOGLE_APPLICATION_CREDENTIALS"] },
  },
};

describe("auth scan by stack", () => {
  it.each(Object.keys(FIXTURES))("%s", async (name) => {
    const { files, expect: want } = FIXTURES[name]!;
    const auth = await authOf(files);
    expect(auth, name).toBeDefined();
    const { envHas, ...fields } = want;
    expect(auth).toMatchObject(fields);
    for (const env of envHas ?? []) expect(names(auth), `${name} names ${env}`).toContain(env);
    expect(auth!.confirmed).toBe(false);
  });

  it("a hosted provider is recorded as data: provider, hosted session, and its env names; nothing short-circuits it", async () => {
    for (const name of ["Clerk", "Supabase", "Firebase"]) {
      const auth = (await authOf(FIXTURES[name]!.files))!;
      expect(auth.sessionKind).toBe("hosted");
      expect(auth.provider).toBeDefined();
      expect(auth.env.length).toBeGreaterThan(0);
      expect(auth.secretEnv).toBeUndefined();
    }
    // The provider's own keys are the customer's: never made by Rovara.
    expect(kindOf(await authOf(FIXTURES["Clerk"]!.files), "CLERK_SECRET_KEY")).toBe("person");
  });

  it("Auth0 and a Supabase client used only for data are told apart", async () => {
    expect((await authOf({ "package.json": pkg({ express: "4", "express-openid-connect": "2" }) }))).toMatchObject({ library: "auth0", provider: "auth0", sessionKind: "hosted" });
    expect(await authOf({ "package.json": pkg({ express: "4", "@supabase/supabase-js": "2" }), "lib/db.ts": 'const rows = await supabase.from("t").select();\n' })).toBeUndefined();
  });

  it("the signing secret is rovara_makes, wherever it is named", async () => {
    for (const [name, secret] of [["NextAuth JWT", "NEXTAUTH_SECRET"], ["NextAuth with a DB adapter", "AUTH_SECRET"], ["Django", "DJANGO_SECRET_KEY"], ["Express with Passport and a DB store", "SESSION_SECRET"], ["Rails Devise", "SECRET_KEY_BASE"]] as const) {
      expect(kindOf(await authOf(FIXTURES[name]!.files), secret), name).toBe("rovara_makes");
    }
  });

  it("a library's default secret name is recorded when the files do not name it", async () => {
    expect(await authOf({ "package.json": pkg({ next: "14", "next-auth": "4.24.0" }), "auth.ts": 'import NextAuth from "next-auth";\n' })).toMatchObject({ secretEnv: "NEXTAUTH_SECRET", sessionKind: "jwt" });
    expect(await authOf({ "package.json": pkg({ next: "15", "next-auth": "5.0.0-beta.20" }), "auth.ts": 'import NextAuth from "next-auth";\n' })).toMatchObject({ secretEnv: "AUTH_SECRET" });
  });

  it("NextAuth with an adapter and an explicit jwt strategy stays jwt", async () => {
    const auth = await authOf({ "package.json": pkg({ next: "14", "next-auth": "4", "@next-auth/prisma-adapter": "1" }), "auth.ts": 'NextAuth({ adapter: A, session: { strategy: "jwt" } })\n' });
    expect(auth?.sessionKind).toBe("jwt");
  });

  it("Django signed-cookie sessions are cookie-store; cache sessions are memory", async () => {
    const base = { "requirements.txt": "django\n", "manage.py": "" };
    expect((await authOf({ ...base, "app/settings.py": "SESSION_ENGINE = 'django.contrib.sessions.backends.signed_cookies'\n" }))?.sessionKind).toBe("cookie-store");
    expect((await authOf({ ...base, "app/settings.py": "SESSION_ENGINE = 'django.contrib.sessions.backends.cache'\n" }))?.sessionKind).toBe("memory");
    expect((await authOf({ ...base, "app/settings.py": "INSTALLED_APPS = ['allauth']\n" }))).toMatchObject({ library: "django-allauth", signUp: true });
  });

  it("a repository with no sign-in has no auth facts", async () => {
    expect(await authOf({ "package.json": pkg({ express: "4" }), "server.js": "app.listen(3000)\n" })).toBeUndefined();
    expect(await authOf({ "go.mod": "module x\n" })).toBeUndefined();
  });
});

describe("no env value is ever stored", () => {
  const LEAKY: Files = {
    "package.json": pkg({ next: "14", "next-auth": "4.24.5", express: "4", "express-session": "1" }),
    "auth.ts": `export const secret = "${REAL_VALUES[4]}";\nconst k = process.env.NEXTAUTH_SECRET;\n// ${REAL_VALUES[3]}\n`,
    "mysite/settings.py": `SECRET_KEY = "${REAL_VALUES[4]}"\nPASSWORD = "${REAL_VALUES[3]}"\n`,
    "requirements.txt": "django\n",
    ".env.example": `NEXTAUTH_SECRET=${REAL_VALUES[3]}\nSESSION_SECRET=${REAL_VALUES[4]}\nSTRIPE_KEY=${REAL_VALUES[0]}\nGITHUB_TOKEN=${REAL_VALUES[1]}\nAWS_ACCESS_KEY_ID=${REAL_VALUES[2]}\nJWT_SECRET=${REAL_VALUES[3]}\n`,
    // A real `.env` is never read: its name and value are in no example file, so they appear nowhere only if the scan never opened it.
    ".env": `DOTENV_ONLY_SESSION_TOKEN=${REAL_VALUES[5]}\nNEXTAUTH_SECRET=${REAL_VALUES[0]}\n`,
  };
  const evidence: CapabilityEvidence = { runId: "run1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/runs/run1/log" };
  const ok = { ok: true, evidence } as const;

  it("the scan result, the app env, and a whole profile built from a leaky repository carry no value", async () => {
    const r = reader(LEAKY);
    const example = await readAppEnv(r);
    const auth = await readAuth(r, example);
    const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
    const run: UnitRun = { install: ok, build: ok, app: { ...ok, start: "npm start", port: 3000, health: "/", pages: ["/"], authConfirmed: true } };
    const profile = await profileProject({ projectId: "p1", reader: r, scan, runs: { ".": run }, context: { secretsStored: new Set(["STRIPE_KEY", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID"]) }, now: "2026-12-10T10:00:00Z" });
    const text = JSON.stringify({ auth, env: withAuthEnv(example, auth), profile });
    for (const value of REAL_VALUES) expect(text, value).not.toContain(value);
    expect(text).not.toContain("DOTENV_ONLY_SESSION_TOKEN");
    expect(profile.units[0]!.app?.auth).toMatchObject({ library: "next-auth", confirmed: true });
    // Only names, kinds and fixed words are in the facts.
    for (const entry of auth!.env) expect(Object.keys(entry).sort()).toEqual(["kind", "name"]);
  });

  it("a hardcoded signing key in settings.py is not read as an env name or value", async () => {
    const auth = await authOf({ "requirements.txt": "django\n", "app/settings.py": `SECRET_KEY = "${REAL_VALUES[4]}"\n` });
    expect(auth?.secretEnv).toBeUndefined();
    expect(JSON.stringify(auth)).not.toContain(REAL_VALUES[4]);
  });
});

describe("auth facts in the profile", () => {
  const evidence: CapabilityEvidence = { runId: "run1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/runs/run1/log" };
  const ok = { ok: true, evidence } as const;
  const profileOf = async (files: Files, app?: Partial<NonNullable<UnitRun["app"]>>) => {
    const r = reader(files);
    const scan = await scanRepository(r, { repo: "svc", commit: "c".repeat(40) });
    return profileProject({ projectId: "p1", reader: r, scan, runs: { ".": { app: { ...ok, start: "npm start", port: 3000, health: "/", pages: ["/"], ...app } } }, context: { secretsStored: new Set(["GITHUB_ID", "GITHUB_SECRET"]) }, now: "t1" });
  };

  it("the app capability carries auth, unconfirmed unless the run saw the sign-in surface", async () => {
    const files = FIXTURES["Django"]!.files;
    expect((await profileOf(files)).units[0]!.app?.auth).toMatchObject({ library: "django.contrib.auth", confirmed: false });
    expect((await profileOf(files, { authConfirmed: true })).units[0]!.app?.auth?.confirmed).toBe(true);
  });

  it("the profile reads back through its tolerant schema with auth intact, and a bad auth member is left out without losing the app", async () => {
    const profile = await profileOf(FIXTURES["Clerk"]!.files);
    // The Clerk app needs a secret nobody stored, so the app is missing; the sign-in facts are still there (they come from files, not from a run).
    expect(profile.units[0]!.app?.state).toBe("missing");
    expect(profile.units[0]!.app?.auth).toMatchObject({ provider: "clerk" });
    const back = ProjectProfileSchema.parse(JSON.parse(JSON.stringify(profile)));
    expect(back.units[0]!.app?.auth).toMatchObject({ provider: "clerk", sessionKind: "hosted" });
    const broken = JSON.parse(JSON.stringify(profile)) as { units: { app: { auth: unknown } }[] };
    broken.units[0]!.app.auth = { library: 7 };
    const read = ProjectProfileSchema.parse(broken);
    expect(read.units[0]!.app?.auth).toBeUndefined();
    expect(read.units[0]!.app?.state).toBe("missing");
  });

  it("the signing secret is added to the app env as rovara_makes when the library reads it without the example naming it", async () => {
    const profile = await profileOf({ "package.json": pkg({ next: "14", "next-auth": "4" }), "auth.ts": 'import NextAuth from "next-auth";\n' });
    expect(profile.units[0]!.app?.value?.env).toContainEqual({ name: "NEXTAUTH_SECRET", kind: "rovara_makes" });
  });
});
