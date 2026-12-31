// Owner 2026-12-30 (live task W5): the plan check made two points about one check, one of them naming no requirement, and the record joined them into one doubt of the whole check: the types, the claims and one point's words were lost, and the
// reviewer was never shown them. Each point now keeps its own type, scope and full text.
//
// WHERE THE POINTS ARE KEPT  They already are: the plan check's critique, on the same workflow, holds every point whole. The stored doubt (`checkPolicy.doubted`, one per check, a STRICT schema) only says which of them it is made of, as
// `point:<index>` entries in its own `claimIds`. So there is no new stored field, and nothing new a page is sent.
// WHO READS WHAT  A reader of before this (a rollback, an older worker) sees ids no requirement has: a doubt with one scoped point reads exactly as it did (the unknown id is left out), any other as a doubt of the whole check. A doubt stored
// before this has no `point:` entry and reads as it always did (`untrustedDoubtsOf`), joined or not.
// WHEN IN DOUBT  A record whose points cannot be found again, are not about that check, or do not read as the record says, is a doubt of the whole check.
import { redactText, untrustedDoubtsOf, type PlanCritique, type PlanDocument, type UntrustedDoubt, type WorkflowCheckPolicy, type WorkflowDoubtedCheck, type WorkflowSnapshot } from "@agentx/contracts";

export type Point = PlanCritique["points"][number];
/** A point of the plan check with its place in the critique. */
export interface PlacedPoint { point: Point; index: number }

const TEXT_MAX = 500;
/** The most ids a stored doubt holds (`WorkflowDoubtedCheckSchema`). */
const IDS_MAX = 32;
const CHECK_NAMED = /^Check\s+"?([^:"]{1,80}?)"?\s*:/u;
const POINT_REFERENCE = /^point:([0-9]{1,2})$/u;
const sameWords = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();

export const oneLineCut = (value: string, max: number): string => { const flat = Array.from(redactText(value).replace(/\s+/gu, " ").trim()); return flat.length <= max ? flat.join("") : `${flat.slice(0, max - 1).join("")}…`; };

/** The proposed check a point names: by its id (`checkId`), else by the label the point begins with (`Check <label>:`, as older critiques wrote it). None for a point that names no check or one the plan does not have. */
export function namedCheck(point: Point, proposed: ReadonlyArray<{ id: string; label: string }>): { id: string; label: string } | undefined {
  if (point.checkId !== undefined) return proposed.find((check) => check.id === point.checkId);
  const label = CHECK_NAMED.exec(point.text)?.[1];
  return label === undefined ? undefined : proposed.find((check) => sameWords(check.label) === sameWords(label));
}

/** Whether two requirements are the same or one is a part of the other (`1` and `1.2`). */
const partOfEachOther = (left: string, right: string): boolean => left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);

/**
 * The requirements a point is about: a `cannot_prove` point's `claimIds`, and its `claimId` when that is another requirement than those (one above or below them says nothing more). Every other point (untyped, `broken`, or naming none) is
 * about the whole check: undefined.
 */
function namedBy(point: Point): string[] | undefined {
  if (point.doubt !== "cannot_prove") return undefined;
  const ids = point.claimIds ?? [];
  const { claimId } = point;
  const named = claimId === undefined || ids.some((id) => partOfEachOther(id, claimId)) ? [...ids] : [...ids, claimId];
  return named.length === 0 ? undefined : named;
}

/** Whether a stored doubt is made of the critique's point at this place; undefined when it does not say (stored before this). */
export function isMadeOfPoint(entry: Pick<WorkflowDoubtedCheck, "claimIds">, index: number): boolean | undefined {
  const references = (entry.claimIds ?? []).filter((id) => POINT_REFERENCE.test(id));
  return references.length === 0 ? undefined : references.includes(`point:${String(index)}`);
}

/** The fewest characters of a point worth showing: with less room for each, the first ones are shown and the rest are counted. */
const POINT_WORDS_MIN = 60;

/**
 * The words of these points in at most `max` characters, for the people who read them: a person who ticks the check as trusted answers EVERY point, so each is said, whole where they all fit and else cut to its share; where even that is too
 * little room, as many as fit and how many more there are. The proof never reads them where the points can be found again.
 */
function wordsOf(points: readonly PlacedPoint[], max = TEXT_MAX): string {
  const texts = points.map(({ point }) => oneLineCut(point.text, TEXT_MAX)).filter((text) => text !== "").reduce<string[]>((all, text) => (all.some((said) => said.includes(text)) ? all : [...all, text]), []);
  const whole = texts.join(" ");
  if (whole.length <= max) return whole;
  const rest = (shown: number): string => (shown === texts.length ? "" : ` And ${String(texts.length - shown)} more.`);
  const share = (shown: number): number => Math.floor((max - rest(shown).length - (shown - 1)) / shown);
  const most = texts.findLastIndex((_, index) => share(index + 1) >= POINT_WORDS_MIN) + 1;
  const shown = Math.max(1, most);
  return `${texts.slice(0, shown).map((text) => oneLineCut(text, share(shown))).join(" ")}${rest(shown)}`;
}

/** What a stored doubt says, in at most `max` characters, with every point it is made of (`wordsOf`); its own words where those are not known. */
export function doubtWords(entry: WorkflowDoubtedCheck, workflow: DoubtedWorkflow, max: number): string {
  const points = pointsOf(entry, workflow);
  return points === undefined || points === "lost" ? entry.text : wordsOf(points, max);
}

/** The stored doubt of one check from the points about it; undefined when no point says anything. */
export function doubtOfPoints(check: { id: string; label: string }, points: readonly PlacedPoint[]): WorkflowDoubtedCheck | undefined {
  const text = wordsOf(points);
  const [first] = points;
  if (first === undefined || text === "") return undefined;
  const references = points.map(({ index }) => `point:${String(index)}`);
  const only = points.length === 1 ? first.point : undefined;
  const named = only === undefined ? undefined : namedBy(only);
  const base = { checkId: check.id, label: oneLineCut(check.label, 80) || check.id, text, ...(first.point.claimId === undefined ? {} : { claimId: first.point.claimId }) };
  if (named !== undefined && named.length + references.length <= IDS_MAX) return { ...base, type: "cannot_prove", claimIds: [...named, ...references] };
  return { ...base, ...(only?.doubt === "broken" ? { type: "broken" as const } : {}), claimIds: references };
}

/** The points a stored doubt says it is made of, found again in the critique it came from; undefined when it says none (stored before this), "lost" when they are not all there as it says. */
function pointsOf(entry: WorkflowDoubtedCheck, workflow: DoubtedWorkflow): PlacedPoint[] | "lost" | undefined {
  const indexes = (entry.claimIds ?? []).flatMap((id) => { const match = POINT_REFERENCE.exec(id); return match === null ? [] : [Number(match[1])]; });
  if (indexes.length === 0) return undefined;
  const said = workflow.critique?.critiques.at(-1)?.points ?? [];
  const points = indexes.flatMap((index): PlacedPoint[] => { const point = said[index]; return point === undefined ? [] : [{ point, index }]; });
  const own = points.length === indexes.length && points.every(({ point }) => namedCheck(point, workflow.checkPolicy?.proposed ?? [])?.id === entry.checkId);
  return own && wordsOf(points) === entry.text ? points : "lost";
}

/** Whether the task runs this check as the plan has it: the same program and arguments, in the same folder. */
function runsAsPlanned(checkId: string, workflow: DoubtedWorkflow, plan: Pick<PlanDocument, "checks"> | undefined): boolean {
  const [run, planned] = [workflow.checkPolicy?.proposed, plan?.checks?.proposed].map((checks) => checks?.find((check) => check.id === checkId)?.command);
  return run !== undefined && planned !== undefined && JSON.stringify([run.cwd, run.executable, run.args]) === JSON.stringify([planned.cwd, planned.executable, planned.args]);
}

type DoubtedWorkflow = Partial<Pick<WorkflowSnapshot, "critique">> & { checkPolicy?: WorkflowCheckPolicy | undefined };

/**
 * The doubts no person trusted, as the proof reads them: one for each point of the plan check, with that point's own requirements (none named: every requirement the check carries) and its full text. `point` marks them: every requirement such
 * a doubt names must be one the check proves, else it is a doubt of the whole check (`doubtInPlan`). `plan`: the approved plan, for a point typed `broken` (`broken`, owner 2026-12-30); without it none is marked, and it waits for a person.
 */
export function untrustedPointDoubtsOf(workflow: DoubtedWorkflow, plan?: Pick<PlanDocument, "checks">): UntrustedDoubt[] {
  const entries = new Map((workflow.checkPolicy?.doubted ?? []).map((entry) => [entry.checkId, entry]));
  return untrustedDoubtsOf(workflow.checkPolicy).flatMap((stored): UntrustedDoubt[] => {
    const points = pointsOf(entries.get(stored.checkId)!, workflow);
    if (points === undefined) return [stored];
    if (points === "lost") return [{ checkId: stored.checkId, text: stored.text, point: true }];
    return points.map(({ point }) => { const named = namedBy(point); return { checkId: stored.checkId, text: oneLineCut(point.text, TEXT_MAX), point: true, ...(named === undefined ? {} : { claimIds: named }), ...(point.doubt === "broken" && runsAsPlanned(stored.checkId, workflow, plan) ? { broken: true } : {}) }; });
  });
}
