// BV5: how the plan's measure checks (BV1's `pageMeasures`, flat) join the pictures' run in the worker, as rung 2's page checks do (`browser-evidence-page-checks.ts`): their pages are visited first whether a changed file picked
// them or not, the capture program is sent them with the side it reads them for (only the change's side runs the canary, planting the base side's first reads), and its measure lines are read strictly: after the app's line, for an
// id that was asked for, once, under one policy. A side nobody printed is left out, and the runner reads it "couldn't check" (`not_run`), never a pass.
import { DEFAULT_PAGE_MEASURE_POLICY, browserEvidenceStateKeyOf, type BrowserEvidenceExecutorLine, type BrowserEvidencePick, type PageMeasureAssertion, type PageMeasuredValue } from "@agentx/contracts";
import type { BrowserEvidenceCaptureAnswer, BrowserEvidenceSide } from "@agentx/verifier";
import { pagesWithPageChecks } from "./browser-evidence-page-checks.js";

type MeasureLine = Extract<BrowserEvidenceExecutorLine, { t: "measure" }>;
export type MeasureRow = NonNullable<BrowserEvidenceCaptureAnswer["measures"]>[number];

/** The run's pages with the measure checks' pages joined first (signed-out and signed-in alike: BV2's driver reads a sign-in wall as "needs sign-in"), and the measure assertions on the run's pages. */
export function measuresRun(measures: readonly PageMeasureAssertion[] | undefined, pick: BrowserEvidencePick): { picked: BrowserEvidencePick; measures: readonly PageMeasureAssertion[] } {
  const asked = measures ?? [];
  if (asked.length === 0) return { picked: pick, measures: [] };
  const picked = pagesWithPageChecks(pick, [...new Set(asked.map((measure) => measure.route))]);
  const routes = picked.status === "picked" ? picked.routes : [];
  return { picked, measures: asked.filter((measure) => routes.includes(measure.route)) };
}

/** The executor plan's members for this side's measure checks: the assertions, the side, and (the change's side) the base side's first reads. Nothing when none are asked. */
export function measuresPlanField(measures: readonly PageMeasureAssertion[] | undefined, side: BrowserEvidenceSide = "after", base: ReadonlyMap<string, PageMeasuredValue> = new Map()) {
  if (measures === undefined || measures.length === 0) return {};
  const ids = new Set(measures.map((measure) => measure.id));
  const reads = side === "after" ? [...base].filter(([id]) => ids.has(id)).map(([id, read]) => ({ id, read })) : [];
  return {
    measures: measures.map((measure) => ({ id: measure.id, route: measure.route, ...(measure.viewport === undefined ? {} : { viewport: measure.viewport }), steps: [...measure.steps], expectation: measure.expectation })),
    measureSide: side, ...(reads.length === 0 ? {} : { measureBase: reads }),
  };
}

/** The runner's member for these measure checks, or nothing. */
export const measuresRunField = (measures: readonly PageMeasureAssertion[]): { measures?: readonly PageMeasureAssertion[] } => (measures.length === 0 ? {} : { measures });

/** Whether a measure line is one the program may print here: after the app's line, for an id that was asked for, once, and under the policy of the side's other lines. */
export function takeMeasureLine(line: MeasureLine, state: { appPrinted: boolean; ids: readonly string[] | undefined; seen: Map<string, MeasureLine> }): boolean {
  if (!state.appPrinted || state.ids?.includes(line.id) !== true || state.seen.has(line.id)) return false;
  const other = state.seen.values().next();
  if (other.done !== true && other.value.policyId !== line.policyId) return false;
  state.seen.set(line.id, line);
  return true;
}

/**
 * A page's answer member for its measure checks: the sides the program printed for them, or nothing. Only a side measured under `policyId` (the policy the run is judged under): the run carries one policy id, so a side an
 * executor measured under another policy (an older image's knobs) would otherwise be relabelled as this one's; it is left out and reads "couldn't check" (`not_run`).
 */
export function measuresOnPage(measures: readonly PageMeasureAssertion[] | undefined, route: string, printed: ReadonlyMap<string, MeasureLine>, policyId: string = DEFAULT_PAGE_MEASURE_POLICY.id): { measures?: MeasureRow[] } {
  const rows = (measures ?? []).filter((measure) => measure.route === route && printed.get(measure.id)?.policyId === policyId).map((measure): MeasureRow => {
    const line = printed.get(measure.id)!;
    return { id: line.id, viewport: line.viewport, side: line.side, ...(line.canary === undefined ? {} : { canary: line.canary }) };
  });
  return rows.length === 0 ? {} : { measures: rows };
}

/** The base side's first read of each measure check, from that side's answers: what the change's canary plants first. */
export function firstMeasureReads(answers: ReadonlyMap<string, BrowserEvidenceCaptureAnswer> | undefined): Map<string, PageMeasuredValue> {
  const reads = new Map<string, PageMeasuredValue>();
  for (const answer of answers?.values() ?? []) for (const row of answer.measures ?? []) if (row.side.result !== "could_not_check" && row.side.reads[0] !== undefined) reads.set(row.id, row.side.reads[0]);
  return reads;
}

// ---- PCV: the state pictures (one per measure visit, after its steps)

type StateLine = Extract<BrowserEvidenceExecutorLine, { t: "state" }>;

/** Whether the run asks for state pictures: only beside measure checks, and only when the dispatch said so. */
export const statesAsked = (asked: boolean | undefined, measures: readonly PageMeasureAssertion[] | undefined): boolean => asked === true && (measures?.length ?? 0) > 0;

/** The run's state-picture members: `statePictures` when asked (beside measure checks), and `newOnlyStates` only with it, when the broker said it accepts a state with the new picture alone (FX4 item 1). Nothing otherwise. */
export const statesRunField = (asked: boolean | undefined, measures: readonly PageMeasureAssertion[] | undefined, newOnly: boolean | undefined): { statePictures?: true; newOnlyStates?: true } =>
  (statesAsked(asked, measures) ? { statePictures: true, ...(newOnly === true ? { newOnlyStates: true as const } : {}) } : {});

/** The executor plan's member for the state pictures, or nothing. */
export const statesPlanField = (asked: boolean | undefined, measures: readonly PageMeasureAssertion[] | undefined): { statePictures?: true } => (statesAsked(asked, measures) ? { statePictures: true } : {});

/** Whether a state line is one the program may print here: after the app's line, on a side that asked for them, for a page that was asked for, once per visit (page, checks, screen size). Keeps it when it is. */
export function takeStateLine(line: StateLine, state: { appPrinted: boolean; asked: boolean; routes: readonly string[]; seen: Map<string, StateLine> }): boolean {
  if (!state.appPrinted || !state.asked || !state.routes.includes(line.route)) return false;
  const key = browserEvidenceStateKeyOf({ route: line.route, checks: [...line.checks].sort(), viewport: line.viewport });
  if (state.seen.has(key)) return false;
  state.seen.set(key, line);
  return true;
}

/** A page's answer member for its state pictures: the ones the program printed for it, or nothing. */
export function statesOnPage(route: string, printed: ReadonlyMap<string, StateLine>): { states?: Array<{ checks: string[]; viewport: { width: number; height: number }; bytes: Uint8Array }> } {
  const states = [...printed.values()].filter((line) => line.route === route).map((line) => ({ checks: [...line.checks], viewport: { ...line.viewport }, bytes: new Uint8Array(Buffer.from(line.jpegBase64, "base64")) }));
  return states.length === 0 ? {} : { states };
}
