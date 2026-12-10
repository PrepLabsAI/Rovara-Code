// ONE-PLAN 1210, M6b (PLAN.md 6.5 to 6.6, Appendix B.3 and B.4): the profile CHOOSES THE LOOPS. Which loops a task runs depends on its kind (B.4) and on which capabilities are verified (6.6). A capability that is missing
// lowers proof: the loop that needed it is dropped and one "Not checked" line says so, with the one action that closes the gap. Nothing here ever blocks a task (P7): `loopsFor` always answers, with at least the review and
// human loops. Pure: no clock, no store, no run.
import type { CapabilityName, TaskViewAction, UnitProfile } from "@agentx/contracts";
import { NO_FIX } from "./build-profile.js";

export const TASK_KINDS = ["small_fix", "bug_with_test", "feature", "refactor", "docs_text", "docs_site", "risky", "dependency_upgrade", "write_tests", "question", "vague"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const LOOP_NAMES = ["inner", "app", "ci", "review", "human"] as const;
export type LoopName = (typeof LOOP_NAMES)[number];

/** What a task kind asks of each loop (B.4). `if_page` and `if_see_ci` are decided by the task and the profile; `no` never runs. */
type Want = "yes" | "no" | "if_page" | "if_see_ci" | "if_available";
const WANTS: Readonly<Record<TaskKind, { inner: Want; app: Want; ci: Want; review: boolean }>> = Object.freeze({
  small_fix: { inner: "yes", app: "if_page", ci: "if_see_ci", review: true },
  bug_with_test: { inner: "yes", app: "if_page", ci: "if_see_ci", review: true },
  feature: { inner: "yes", app: "if_page", ci: "if_see_ci", review: true },
  refactor: { inner: "yes", app: "no", ci: "if_see_ci", review: true },
  docs_text: { inner: "no", app: "no", ci: "no", review: true },
  docs_site: { inner: "yes", app: "yes", ci: "if_see_ci", review: true },
  risky: { inner: "yes", app: "if_page", ci: "if_available", review: true },
  dependency_upgrade: { inner: "yes", app: "if_page", ci: "yes", review: true },
  write_tests: { inner: "yes", app: "no", ci: "if_see_ci", review: true },
  question: { inner: "no", app: "no", ci: "no", review: false },
  vague: { inner: "no", app: "no", ci: "no", review: false },
});

export type NotChecked = { capability: CapabilityName | "baseline"; line: string; fix: TaskViewAction };
export type LoopPlan = {
  /** The loops that run, in the plan's order. */
  run: LoopName[];
  /** The loops the task kind asked for that the profile could not give, with the reason (the "Not checked" list). */
  notChecked: NotChecked[];
  /** CI is the gate by default when Test is missing locally (6.6). */
  ciIsGate: boolean;
};

const verified = (unit: UnitProfile, name: CapabilityName): boolean => unit[name]?.state === "verified";
const gapLine = (unit: UnitProfile, name: CapabilityName, fallback: string): NotChecked => {
  const gap = unit[name]?.gap;
  return { capability: name, line: gap?.why ?? fallback, fix: gap?.fix ?? NO_FIX };
};

type Plan = { run: LoopName[]; notChecked: NotChecked[] };

/** The inner loop runs when Build or Test is verified (6.6); each one that is not proven is a "Not checked" line. */
function planInner(unit: UnitProfile, want: Want, run: Plan["run"], notChecked: Plan["notChecked"]): void {
  if (want === "no") return;
  if (verified(unit, "build") || verified(unit, "test")) run.push("inner");
  for (const name of ["build", "test"] as const) {
    if (!verified(unit, name) && unit[name]?.state !== "not_needed") notChecked.push(gapLine(unit, name, name === "test" ? "Not proven by tests: no test command." : "Build not proven."));
  }
}

function planApp(unit: UnitProfile, want: Want, touchesPage: boolean, run: Plan["run"], notChecked: Plan["notChecked"]): void {
  if (!(want === "yes" || (want === "if_page" && touchesPage))) return;
  if (verified(unit, "app")) run.push("app");
  else if (unit.app?.state !== "not_needed") notChecked.push(gapLine(unit, "app", "App not run."));
}

/** Returns whether CI is the gate (Test is not proven locally and CI is seen). */
function planCi(unit: UnitProfile, want: Want, run: Plan["run"], notChecked: Plan["notChecked"]): boolean {
  const ciSeen = verified(unit, "ci");
  const ciIsGate = !verified(unit, "test") && unit.test?.state !== "not_needed" && ciSeen && want !== "no";
  const ciWanted = want === "yes" || want === "if_available" || (want === "if_see_ci" && ciSeen) || ciIsGate;
  if (!ciWanted) return ciIsGate;
  if (ciSeen) run.push("ci");
  else if (want === "yes") notChecked.push(gapLine(unit, "ci", "CI not read."));
  return ciIsGate;
}

/**
 * The loops a task of `kind` runs on this unit, and the "Not checked" lines for the loops it could not run. `touchesPage`: the change affects a page or route (the app loop only runs then). A missing capability that the
 * kind did not ask for adds no line (a question is never "not checked"). An unprofiled unit (`undefined`) runs the review and human loops only and says everything it did not check.
 */
export function loopsFor(unit: UnitProfile | undefined, kind: TaskKind, options: { touchesPage?: boolean } = {}): LoopPlan {
  const want = WANTS[kind];
  const run: LoopName[] = [];
  const notChecked: NotChecked[] = [];
  if (unit === undefined) {
    const line = "This project has not been profiled yet.";
    const fix: TaskViewAction = { id: "profile.run_setup", label: "Run Get ready", allowed: true };
    return { run: want.review ? ["review", "human"] : ["human"], notChecked: want.inner === "no" ? [] : [{ capability: "build", line, fix }], ciIsGate: false };
  }
  planInner(unit, want.inner, run, notChecked);
  planApp(unit, want.app, options.touchesPage === true, run, notChecked);
  const ciIsGate = planCi(unit, want.ci, run, notChecked);
  if (want.review) run.push("review");
  run.push("human");
  return { run, notChecked, ciIsGate };
}

/** Every missing capability of the unit as a "Not checked" line, in page order (what the profile page and a proof panel list, whatever the task). */
export function notCheckedOf(unit: UnitProfile): NotChecked[] {
  return (["read", "build", "test", "app", "ci"] as const).flatMap((name) => (unit[name]?.state === "missing" ? [gapLine(unit, name, `${name} not checked.`)] : []));
}
