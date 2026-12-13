// ONE-PLAN 1210 (PLAN.md section 6.2, Appendix B.1): capabilities, not levels. A project is profiled per unit (a repo, or a unit of a monorepo) on first touch; each capability is
// verified, missing or not needed, with where it came from and the evidence. A missing capability LOWERS PROOF, it never blocks the task (P7): it carries the reason and one action
// that closes the gap. Read TOLERANTLY (P4): a capability that does not read is left out of its unit, not the whole profile. Pure zod, browser-safe.
import { z } from "zod";
import { TaskViewActionSchema, type TaskViewAction } from "./task-view-action.js";
import { listOf, maybe, shortText } from "./tolerant-read.js";
import { ProjectCommandSchema } from "./project.js";
import type { ProjectCommand } from "./project-node.js";
import { TEST_ENV_CANDIDATE_MAX, TestEnvDependencyCandidateSchema, type TestEnvDependencyCandidate } from "./test-environment-wire.js";

export const CAPABILITY_STATES = ["verified", "missing", "not_needed"] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];
export const CAPABILITY_SOURCES = ["repo_rules", "scan", "ci", "compose", "person", "agent"] as const;
export type CapabilitySource = (typeof CAPABILITY_SOURCES)[number];
/** The capabilities of a unit, in the order a setup page lists them. */
export const CAPABILITY_NAMES = ["read", "build", "test", "app", "ci"] as const;
export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

export type CapabilityEvidence = { runId: string; commit: string; at: string; logLink: string };
export type Capability<T> = {
  state: CapabilityState;
  /** A task found drift; a re-run is queued. */
  stale?: boolean | undefined;
  value?: T | undefined;
  source: CapabilitySource;
  evidence?: CapabilityEvidence | undefined;
  /** When missing: why, and the one action that closes the gap. */
  gap?: { why: string; fix: TaskViewAction } | undefined;
};

const EvidenceSchema: z.ZodType<CapabilityEvidence, unknown> = z.object({ runId: z.string().max(256), commit: z.string().max(64), at: z.string().max(64), logLink: z.string().max(2048) });
const GapSchema = z.object({ why: shortText(300), fix: TaskViewActionSchema });

/** The tolerant reader of one capability whose value reads with `value`. A value that does not read is left out; the state stays. */
export function capabilitySchema<T>(value: z.ZodType<T, unknown>): z.ZodType<Capability<T>, unknown> {
  return capabilityWith(value, {});
}
/** A capability's tolerant reader with more members of its own beside `value` (each read as tolerantly as the rest). */
function capabilityWith<T, E extends z.ZodRawShape>(value: z.ZodType<T, unknown>, extra: E) {
  return z.object({
    ...extra,
    state: z.enum(CAPABILITY_STATES),
    stale: maybe(z.boolean()),
    value: maybe(value),
    source: z.enum(CAPABILITY_SOURCES).catch("agent"),
    evidence: maybe(EvidenceSchema),
    gap: maybe(GapSchema),
  });
}

const strings = (max: number) => listOf(z.string().max(2000), max);
export type ReadCapability = { rules: string[]; canPush: boolean };
export type BuildCapability = { toolchain: Record<string, string>; install: string[]; build: string[]; resources: "small" | "medium" | "large"; docker: boolean };
/** `baselineRef` is an object-store key, never the baseline inline. */
export type TestCapability = { command: string; tests: number; minutes: number; baselineRef: string };
export type AppEnvKind = "rovara_makes" | "safe_fake" | "person";
/**
 * RUNG 3, R3-1 (RUNG3-SPIKE-1210.md section 1): what the app's sign-in is made of, read from the repository's own files and, where the run could, confirmed by starting the app. DATA ONLY: it names the library, the stack, the kind of
 * session, the provider of a hosted sign-in, and the env NAMES the sign-in reads (never a value). A hosted provider (Clerk, Auth0, Supabase, Firebase) is recorded like any other; what a later lane does with it is not decided here.
 */
export const AUTH_SESSION_KINDS = ["jwt", "db", "memory", "cookie-store", "hosted"] as const;
export type AuthSessionKind = (typeof AUTH_SESSION_KINDS)[number];
export const AUTH_PROVIDERS = ["clerk", "auth0", "supabase", "firebase"] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];
/** A way the repository itself signs a test user in: a Playwright setup project, a Cypress login command, a seed script, fixtures, or factories. */
export const AUTH_REPO_LOGINS = ["playwright_setup", "cypress_login", "seed", "fixtures", "factories"] as const;
export type AuthRepoLogin = (typeof AUTH_REPO_LOGINS)[number];
export type AuthFacts = {
  /** The auth library: `next-auth`, `django.contrib.auth`, `django-allauth`, `devise`, `passport`, `express-session`, `cookie-session`, `jsonwebtoken`, `clerk`, `auth0`, `supabase` or `firebase`. */
  library: string;
  /** The web stack it sits in: `nextjs`, `express`, `django`, `rails`, `node`, and so on. */
  stack: string;
  sessionKind: AuthSessionKind;
  /** Set when `sessionKind` is `hosted`. */
  provider?: AuthProvider | undefined;
  /** The env name the app signs sessions with (never its value). Classed `rovara_makes` in `env`. Not set for a hosted provider, which holds its own key. */
  secretEnv?: string | undefined;
  /** The env NAMES the sign-in reads, each sorted like `app.env`. Never a value. */
  env: { name: string; kind: AppEnvKind }[];
  /** A sign-up route, page, or the library's own registration (Devise `:registerable`, allauth). */
  signUp: boolean;
  /** Ways the repository signs a test user in. Empty when it has none. */
  repoLogin: AuthRepoLogin[];
  /** The run started the app and saw its sign-in surface answer as the files say. False when the facts come from files alone. */
  confirmed: boolean;
};
/** `framework` (N3): the framework the proven start belongs to (`nextjs`, `django`, ...), as the app-start detector named it; a browser recipe may map page files to routes by it. Absent on a profile written before N3. */
export type AppCapability = { start: string; port: number; health: string; pages: string[]; services: string[]; env: { name: string; kind: AppEnvKind }[]; framework?: string | undefined };
/** The app capability. `auth` is read from the repository's files, so it is there in every state: an app that did not start (or needs a secret first) still says what its sign-in is made of. */
export type AppCapabilityEntry = Capability<AppCapability> & { auth?: AuthFacts | undefined };
export type CiCapability = { required: string[]; statusesReadable: boolean; logsReadable: boolean; medianMinutes?: number | undefined };

const ReadValue: z.ZodType<ReadCapability, unknown> = z.object({ rules: strings(200), canPush: z.boolean() });
const BuildValue: z.ZodType<BuildCapability, unknown> = z.object({
  toolchain: z.record(z.string().max(64), z.string().max(64)).catch({}), install: strings(50), build: strings(50), resources: z.enum(["small", "medium", "large"]).catch("medium"), docker: z.boolean(),
});
const TestValue: z.ZodType<TestCapability, unknown> = z.object({ command: z.string().max(2000), tests: z.number().int().nonnegative(), minutes: z.number().nonnegative(), baselineRef: z.string().max(1024) });
const AppEnvEntry = z.object({ name: z.string().min(1).max(256), kind: z.enum(["rovara_makes", "safe_fake", "person"]) });
/** The auth facts of a profile. The object drops any key it does not name, so a profile read through it (and so the dispatch built from one) never carries an extra key such as a secret or a token. */
export const AuthFactsSchema: z.ZodType<AuthFacts, unknown> = z.object({
  library: z.string().max(64), stack: z.string().max(64), sessionKind: z.enum(AUTH_SESSION_KINDS), provider: maybe(z.enum(AUTH_PROVIDERS)), secretEnv: maybe(z.string().max(256)),
  env: listOf(AppEnvEntry, 100), signUp: z.boolean().catch(false), repoLogin: listOf(z.enum(AUTH_REPO_LOGINS), 10), confirmed: z.boolean().catch(false),
});
const AppValue: z.ZodType<AppCapability, unknown> = z.object({
  start: z.string().max(2000), port: z.number().int().min(1).max(65_535), health: z.string().max(2048), pages: strings(100), services: strings(50),
  env: listOf(AppEnvEntry, 200),
  framework: maybe(z.string().max(64)),
});
const AppEntrySchema: z.ZodType<AppCapabilityEntry, unknown> = capabilityWith(AppValue, { auth: maybe(AuthFactsSchema) });
const CiValue: z.ZodType<CiCapability, unknown> = z.object({ required: strings(100), statusesReadable: z.boolean(), logsReadable: z.boolean(), medianMinutes: maybe(z.number().nonnegative()) });

/**
 * AUTO-SERVICES: the databases, caches and AWS services a unit's own files say it needs, read by the same dependency detectors the setup draft uses (compose, env files, ORM configs, SDK calls, drivers, test fixtures).
 * These are CANDIDATES, never a backing: a task's checks turn them into pinned, signed-catalog test services only at dispatch (`profile-services.ts`). `notes` are fixed words about what was found and what was not
 * started or not understood; `migrate` is the unit's own migration command, run after the services start and before the checks, only when its files name one plainly.
 */
export type UnitServices = {
  candidates: TestEnvDependencyCandidate[];
  notes: string[];
  migrate?: UnitMigrate | undefined;
};
/** The unit's migration command without a directory (it runs in the unit's own folder; the broker places it in the workspace), and the file that names the tool. */
export type UnitMigrate = { command: Omit<ProjectCommand, "cwd">; file: string };
const MigrateValue: z.ZodType<UnitMigrate, unknown> = z.object({ command: ProjectCommandSchema.omit({ cwd: true }), file: z.string().max(512) });
export const UnitServicesSchema: z.ZodType<UnitServices, unknown> = z.object({
  candidates: listOf(TestEnvDependencyCandidateSchema, TEST_ENV_CANDIDATE_MAX),
  notes: listOf(z.string().max(400), 20),
  migrate: maybe(MigrateValue),
});

/** A repo, or a unit of a monorepo, profiled on first touch. A capability that does not read is left out (the page then shows it as not profiled). */
export type UnitProfile = {
  path: string;
  language: string[];
  read?: Capability<ReadCapability> | undefined;
  build?: Capability<BuildCapability> | undefined;
  test?: Capability<TestCapability> | undefined;
  app?: AppCapabilityEntry | undefined;
  ci?: Capability<CiCapability> | undefined;
  /** Start tasks from here. */
  snapshot?: { imageRef: string; commit: string } | undefined;
  /** What the unit's files say it needs to run its checks (AUTO-SERVICES). Absent on a profile written before it, or when the read was not made. */
  services?: UnitServices | undefined;
};
export const UnitProfileSchema: z.ZodType<UnitProfile, unknown> = z.object({
  path: z.string().max(1024),
  language: strings(20),
  read: maybe(capabilitySchema(ReadValue)),
  build: maybe(capabilitySchema(BuildValue)),
  test: maybe(capabilitySchema(TestValue)),
  app: maybe(AppEntrySchema),
  ci: maybe(capabilitySchema(CiValue)),
  snapshot: maybe(z.object({ imageRef: z.string().max(1024), commit: z.string().max(64) })),
  services: maybe(UnitServicesSchema),
});

/** A project's profile: its units, and when it was last profiled. `version` rises on every change. */
export type ProjectProfile = { projectId: string; version: number; units: UnitProfile[]; updatedAt: string };
export const ProjectProfileSchema: z.ZodType<ProjectProfile, unknown> = z.object({
  projectId: z.string().min(1).max(256),
  version: z.number().int().nonnegative(),
  units: listOf(UnitProfileSchema, 200),
  updatedAt: z.string().max(64),
});

/** The capabilities of a unit that are missing, in page order, each with its gap (what a "Not checked" line and its fix come from). */
export function missingCapabilities(unit: UnitProfile): { name: CapabilityName; gap?: { why: string; fix: TaskViewAction } | undefined }[] {
  return CAPABILITY_NAMES.flatMap((name) => {
    const capability = unit[name];
    return capability?.state === "missing" ? [{ name, gap: capability.gap }] : [];
  });
}
