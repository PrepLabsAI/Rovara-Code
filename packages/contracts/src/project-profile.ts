// ONE-PLAN 1210 (PLAN.md section 6.2, Appendix B.1): capabilities, not levels. A project is profiled per unit (a repo, or a unit of a monorepo) on first touch; each capability is
// verified, missing or not needed, with where it came from and the evidence. A missing capability LOWERS PROOF, it never blocks the task (P7): it carries the reason and one action
// that closes the gap. Read TOLERANTLY (P4): a capability that does not read is left out of its unit, not the whole profile. Pure zod, browser-safe.
import { z } from "zod";
import { TaskViewActionSchema, type TaskViewAction } from "./task-view-action.js";
import { listOf, maybe, shortText } from "./tolerant-read.js";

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

const EvidenceSchema: z.ZodType<CapabilityEvidence, unknown> = z.looseObject({ runId: z.string().max(256), commit: z.string().max(64), at: z.string().max(64), logLink: z.string().max(2048) });
const GapSchema = z.looseObject({ why: shortText(300), fix: TaskViewActionSchema });

/** The tolerant reader of one capability whose value reads with `value`. A value that does not read is left out; the state stays. */
export function capabilitySchema<T>(value: z.ZodType<T, unknown>): z.ZodType<Capability<T>, unknown> {
  return z.looseObject({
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
/** `framework` (N3): the framework the proven start belongs to (`nextjs`, `django`, ...), as the app-start detector named it; a browser recipe may map page files to routes by it. Absent on a profile written before N3. */
export type AppCapability = { start: string; port: number; health: string; pages: string[]; services: string[]; env: { name: string; kind: AppEnvKind }[]; framework?: string | undefined };
export type CiCapability = { required: string[]; statusesReadable: boolean; logsReadable: boolean; medianMinutes?: number | undefined };

const ReadValue: z.ZodType<ReadCapability, unknown> = z.looseObject({ rules: strings(200), canPush: z.boolean() });
const BuildValue: z.ZodType<BuildCapability, unknown> = z.looseObject({
  toolchain: z.record(z.string().max(64), z.string().max(64)).catch({}), install: strings(50), build: strings(50), resources: z.enum(["small", "medium", "large"]).catch("medium"), docker: z.boolean(),
});
const TestValue: z.ZodType<TestCapability, unknown> = z.looseObject({ command: z.string().max(2000), tests: z.number().int().nonnegative(), minutes: z.number().nonnegative(), baselineRef: z.string().max(1024) });
const AppValue: z.ZodType<AppCapability, unknown> = z.looseObject({
  start: z.string().max(2000), port: z.number().int().min(1).max(65_535), health: z.string().max(2048), pages: strings(100), services: strings(50),
  env: listOf(z.looseObject({ name: z.string().min(1).max(256), kind: z.enum(["rovara_makes", "safe_fake", "person"]) }), 200),
  framework: maybe(z.string().max(64)),
});
const CiValue: z.ZodType<CiCapability, unknown> = z.looseObject({ required: strings(100), statusesReadable: z.boolean(), logsReadable: z.boolean(), medianMinutes: maybe(z.number().nonnegative()) });

/** A repo, or a unit of a monorepo, profiled on first touch. A capability that does not read is left out (the page then shows it as not profiled). */
export type UnitProfile = {
  path: string;
  language: string[];
  read?: Capability<ReadCapability> | undefined;
  build?: Capability<BuildCapability> | undefined;
  test?: Capability<TestCapability> | undefined;
  app?: Capability<AppCapability> | undefined;
  ci?: Capability<CiCapability> | undefined;
  /** Start tasks from here. */
  snapshot?: { imageRef: string; commit: string } | undefined;
};
export const UnitProfileSchema: z.ZodType<UnitProfile, unknown> = z.looseObject({
  path: z.string().max(1024),
  language: strings(20),
  read: maybe(capabilitySchema(ReadValue)),
  build: maybe(capabilitySchema(BuildValue)),
  test: maybe(capabilitySchema(TestValue)),
  app: maybe(capabilitySchema(AppValue)),
  ci: maybe(capabilitySchema(CiValue)),
  snapshot: maybe(z.looseObject({ imageRef: z.string().max(1024), commit: z.string().max(64) })),
});

/** A project's profile: its units, and when it was last profiled. `version` rises on every change. */
export type ProjectProfile = { projectId: string; version: number; units: UnitProfile[]; updatedAt: string };
export const ProjectProfileSchema: z.ZodType<ProjectProfile, unknown> = z.looseObject({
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
