// ONE-PLAN 1210 (PLAN.md 6.2, Appendix B.1; Code API 1.45): a project's PROFILE as a CLIENT reads it (`GET /v1/dev/projects/{project}/profile`): per unit (a repo, or a unit of a monorepo) the five capabilities Rovara can check
// (read, build, test, app, ci), each `verified`, `missing` (with its reason and the one action that closes it) or `not_needed`, and where the proof came from. Read TOLERANTLY: every member is optional, unknown members pass through, a value a
// newer Code may widen is a plain string, and nothing is transformed. A project Rovara has not checked yet answers `404 NOT_FOUND`: the setup page says "not checked yet", never a failure.
//
// The reader of record is `@agentx/contracts` `ProjectProfileSchema`; this package imports nothing of Code's, so `tests/contract/code-api-project-profile.test.ts` proves a profile Code serves reads with these schemas.
import { z } from "zod";
import { loose } from "./task-read-common.js";

const evidence = loose({ runId: z.string().nullish(), commit: z.string().nullish(), at: z.string().nullish(), logLink: z.string().nullish() });
/** One capability of a unit. `value` is the capability's own facts and differs per capability (a client reads the members it knows). `read.value.canPush` is present only when a check of the host said so: absent means "not checked". */
const capability = loose({
  state: z.string().nullish(), stale: z.boolean().nullish(), value: z.record(z.string(), z.unknown()).nullish(), source: z.string().nullish(), evidence: evidence.nullish(),
  gap: loose({ why: z.string().nullish(), fix: z.record(z.string(), z.unknown()).nullish() }).nullish(),
});

export const ProjectProfileUnitWireSchema = loose({
  path: z.string().nullish(), language: z.array(z.string()).nullish(),
  read: capability.nullish(), build: capability.nullish(), test: capability.nullish(), app: capability.nullish(), ci: capability.nullish(),
  snapshot: loose({ imageRef: z.string().nullish(), commit: z.string().nullish() }).nullish(),
});

/** `GET /v1/dev/projects/{project}/profile`: the project's profile, its units and when it was last profiled. `version` rises on every change. */
export const ProjectProfileReadSchema = loose({ projectId: z.string().nullish(), version: z.number().nullish(), units: z.array(ProjectProfileUnitWireSchema).nullish(), updatedAt: z.string().nullish() });
export type ProjectProfileRead = z.infer<typeof ProjectProfileReadSchema>;

/** The example answer: a project whose Test ran but has no stored baseline (so it is not "Works"), with push access not checked. */
export const PROJECT_PROFILE_EXAMPLE = {
  projectId: "payments", version: 2, updatedAt: "2026-12-10T12:00:00.000Z",
  units: [{
    path: ".", language: ["typescript"],
    read: { state: "verified", source: "repo_rules", value: { rules: ["AGENTS.md"] }, evidence: { runId: "run-1", commit: "a".repeat(40), at: "2026-12-10T12:00:00.000Z", logLink: "" } },
    test: { state: "missing", source: "scan", gap: { why: "The tests ran, but no baseline of the tests that already fail is stored yet, so Rovara cannot tell an old failure from a new one.", fix: { id: "profile.none", label: "Nothing to do", allowed: false } } },
  }],
} as const;
