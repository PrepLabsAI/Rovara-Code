// The web start box's path suggestion (lead 4 J3; DEC 173): `POST /v1/app/projects/{project}/code/suggest`. The free first look (small talk gets no model call) and then the classifier model, exactly as the Slack
// intake does, for one person who has a role on the project. It starts nothing, stores nothing and returns only the kind, how the classifier went and the path the box should preselect. The model's reason is never
// returned and the person's text is never logged or echoed. Without a classifier (`route` absent) the answer is `unavailable`, and asking costs nothing.
import {
  START_HINTS_PER_PERSON_PER_HOUR, START_SUGGESTS_PER_PERSON_PER_HOUR, START_SUGGEST_TIMEOUT_MS, START_SUGGEST_WORDS, StartSuggestRequestSchema, agentXError, obviousSmallChange, pickOfKind, smallTalkOf,
  type RequestRouteKind, type RequestRouteOutcome, type StartSuggestResponse,
} from "@agentx/contracts";

/** The classifier model's router (the shape of `@agentx/orchestrator`'s `RequestRouter`, so Slack's router is usable as is). Never throws; anything unusable is an `outcome` other than `ok`. */
export type StartRouter = (text: string, signal: AbortSignal) => Promise<{ kind: RequestRouteKind; outcome: RequestRouteOutcome }>;

export interface StartSuggestDependencies {
  /** Whether the person has a role on this project now (read live: any role asks). Throws when it cannot be read; the answer is then a fixed 503. */
  mayAsk(personId: string, project: string): Promise<boolean>;
  /** The classifier. Absent: this install has none, and every suggestion says `unavailable` without asking anything. */
  route?: StartRouter | undefined;
  now: () => number;
  /** Logs a kind and an outcome only; never the text. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** The most classifier calls one person may cause in an hour (default `START_SUGGESTS_PER_PERSON_PER_HOUR`). */
  limit?: number | undefined;
  /** The most typing hints one person may cause in an hour (default `START_HINTS_PER_PERSON_PER_HOUR`); a hint over it is answered "unavailable". */
  hintLimit?: number | undefined;
  timeoutMs?: number | undefined;
}

const HOUR_MS = 3_600_000;

export interface StartSuggest {
  suggest(input: { personId: string; project: string; body: unknown }): Promise<StartSuggestResponse>;
}

/** One counter per person and hour, in this process: only a classifier call takes a place, so it protects the install's own classifier and nothing else. */
export function createStartSuggestLimiter(now: () => number, limit: number): (personId: string) => boolean {
  const taken = new Map<string, number>();
  return (personId) => {
    const window = Math.floor(now() / HOUR_MS);
    for (const key of taken.keys()) if (!key.endsWith(`#${String(window)}`)) taken.delete(key);
    const key = `${personId}#${String(window)}`;
    const count = taken.get(key) ?? 0;
    if (count >= limit) return false;
    taken.set(key, count + 1);
    return true;
  };
}

/** Takes one place for the person (true: there was room). Hosted: a stored counter (async; a fault throws and is no place); the laptop: the in-process one above. */
export type StartSuggestLimiter = (personId: string) => boolean | Promise<boolean>;

/**
 * What a suggestion says when nothing could be worked out (no classifier, a refusal, a failure or a timeout): `unknown`, how it went (`classifier`), and the stand-in pick `answer`. The stand-in is never read: the page
 * reads `classifier`, tells the person the check could not run, and leaves the choice to them (a change it can see in their words is offered as the change, never "Just answer"). The website's strict reader refuses an
 * `unknown` with any other pick (`StartSuggestResponseSchema`), so a fallback never guesses one here: a plain edit is settled earlier, by `obviousSmallChange`, before any model is asked.
 */
function withoutClassifier(classifier: "unavailable" | "failed"): StartSuggestResponse {
  return { kind: "unknown", classifier, pick: "answer" };
}

export function createStartSuggest(deps: StartSuggestDependencies, limiter?: StartSuggestLimiter, hintLimiter?: StartSuggestLimiter): StartSuggest {
  const take = limiter ?? createStartSuggestLimiter(deps.now, deps.limit ?? START_SUGGESTS_PER_PERSON_PER_HOUR);
  // Typing hints never take a place from the press of Start. Hosted, the hint counter is stored too (a service is built per request, so an in-process counter would never fill); on the laptop it is in this process.
  const takeHint = hintLimiter ?? createStartSuggestLimiter(deps.now, deps.hintLimit ?? START_HINTS_PER_PERSON_PER_HOUR);
  return {
    async suggest({ personId, project, body }) {
      // A person with no role, and a project that is not there, read the same; the role is read before the body is.
      let allowed: boolean;
      try { allowed = await deps.mayAsk(personId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", START_SUGGEST_WORDS.unavailable); }
      if (!allowed) throw agentXError("NOT_FOUND", START_SUGGEST_WORDS.projectNotFound);
      const parsed = StartSuggestRequestSchema.safeParse(body);
      if (!parsed.success) throw agentXError("CONFIG_INVALID", START_SUGGEST_WORDS.badRequest);
      const text = parsed.data.text;
      // Smart intake: small talk is a fixed reply, with no model call.
      const talk = smallTalkOf(text);
      if (talk !== undefined) return { kind: "small_talk", classifier: "ok", pick: "answer", smallTalk: talk };
      // Smart intake: a plainly small edit ("Add one line to the end of README.md") is Quick at once, with no model: it needs no classifier, so it holds when the classifier cannot be reached.
      if (obviousSmallChange(text)) {
        deps.log?.({ event: "start_suggest.classified", kind: "small_change", outcome: "rule" });
        return { kind: "small_change", classifier: "ok", pick: "quick" };
      }
      if (deps.route === undefined) return withoutClassifier("unavailable");
      // A counter that cannot be written is no place (fail closed): nothing is asked, and the suggestion says the classifier is unavailable.
      let placed: boolean;
      try { placed = parsed.data.hint === true ? await takeHint(personId) : await take(personId); } catch {
        deps.log?.({ event: "start_suggest.classified", kind: "unknown", outcome: "unavailable" });
        return withoutClassifier("unavailable");
      }
      if (!placed && parsed.data.hint === true) return withoutClassifier("unavailable");
      if (!placed) throw agentXError("TOO_MANY_REQUESTS", START_SUGGEST_WORDS.rate);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? START_SUGGEST_TIMEOUT_MS);
      try {
        const route = await deps.route(text, controller.signal);
        deps.log?.({ event: "start_suggest.classified", kind: route.kind, outcome: route.outcome });
        if (route.outcome === "unavailable") return withoutClassifier("unavailable");
        if (route.outcome !== "ok") return withoutClassifier("failed");
        return { kind: route.kind, classifier: "ok", pick: pickOfKind(route.kind) };
      } catch {
        deps.log?.({ event: "start_suggest.classified", kind: "unknown", outcome: "invalid" });
        return withoutClassifier("failed");
      } finally { clearTimeout(timer); }
    },
  };
}
