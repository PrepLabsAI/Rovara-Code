import { record, whole, type TaskClaims } from "./model-gateway-token.js";
/**
 * `combinedCompanyMonth` (DEC 228c): the company's ONE monthly cap over agent and product spend together, held on the agent
 * meter's company row. Only a meter that combines with the agent meter (the product meter) reads it; it must then be present.
 */
/**
 * `learningMonth` (DEC 226): the company's own cap on learning calls, from its settings (company-caps.ts). Only the learning route reads
 * it (createLearningCaps); absent: the learning default applies. Every other meter ignores it.
 */
/**
 * `taskDefault` (owner decision 2026-12-06): the company's default task limit, from its settings (company-caps.ts). NOT a cap: only the task-cap read answers it, so the broker can start a project's tasks with it. No meter reads it.
 */
/**
 * `upkeepMonth` (L4-E, DEC 254z(2)): the project's monthly cap on AI spend of nightly-upkeep origin, present ONLY on a call of that origin. The meter then adds the
 * project's upkeep row to the call's rows, so the cap folds into the project and company caps (it can only tighten). 0: no upkeep spend.
 */
export interface Caps { task: number; personMonth?: number; projectMonth: number; companyMonth?: number; combinedCompanyMonth?: number; learningMonth?: number; upkeepMonth?: number; taskDefault?: number }
export type CapsScope = Pick<TaskClaims, "iss" | "cid" | "pid" | "tid" | "per">;
export interface CapsSource { capsFor(scope: CapsScope, signal?: AbortSignal): Promise<Caps> }
export class FixedCapsSource implements CapsSource {
  constructor(private readonly caps: Caps) {}
  async capsFor(): Promise<Caps> { return { ...this.caps }; }
}
export function validCaps(value: unknown): value is Caps {
  const c = record(value);
  return c !== undefined && whole(c.task) && whole(c.projectMonth) && (c.personMonth === undefined || whole(c.personMonth)) && (c.companyMonth === undefined || whole(c.companyMonth)) && (c.combinedCompanyMonth === undefined || whole(c.combinedCompanyMonth)) && (c.learningMonth === undefined || whole(c.learningMonth)) && (c.upkeepMonth === undefined || whole(c.upkeepMonth)) && (c.taskDefault === undefined || whole(c.taskDefault)) && Object.keys(c).every((k) => ["task", "personMonth", "projectMonth", "companyMonth", "combinedCompanyMonth", "learningMonth", "upkeepMonth", "taskDefault"].includes(k));
}

/**
 * The caps of a call under its task token's own limit (`tlim`, pricing review PR 12): the task row is held to the LOWER of the company's per-task cap and the limit the task carries, so the number the person is shown
 * is the number the atomic per-call reserve enforces. A token with no limit leaves the caps as they are; a limit can only lower, never raise.
 */
export function withTaskLimit(caps: Caps, claims: Pick<TaskClaims, "tlim">): Caps {
  return claims.tlim === undefined || claims.tlim >= caps.task ? caps : { ...caps, task: claims.tlim };
}
