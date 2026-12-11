// The matrix's door to Rovara: the same HTTP routes the web app and the CLI call (`packages/code-api/src/routes.ts`), as a bot person with a sign-in client token. Every request refuses redirects (a token must never
// follow a redirect to another host) and goes only to the config's API address, which config.ts has already proved is a beta host. The token is read from an environment variable by the caller and never printed.
import { randomUUID } from "node:crypto";
import type { StartResult } from "./types.js";

export interface ApiDeps { fetch: typeof fetch; sleep?: (milliseconds: number) => Promise<void> }
/** `status` 0 means the request never got an answer (a network error or a refused redirect): a blip to retry, never a verdict on the product. */
export interface Answer { status: number; body: unknown }

/** The starts that may be asked again with the same request id: no answer at all, or a gateway fault. */
const RETRYABLE_START = (status: number): boolean => status === 0 || status === 502 || status === 503 || status === 504;
const START_ATTEMPTS = 3;

/** The starts a customer would see as a refusal (a sentence), not as a broken platform. */
const REFUSED_STARTS = new Set([400, 403, 404, 409]);

export class BetaApi {
  private readonly base: string;
  constructor(base: string, private readonly token: string, private readonly deps: ApiDeps) {
    this.base = base.replace(/\/+$/u, "");
  }

  /** Never throws: a thrown fetch (a dropped connection, a timeout) is an answer with status 0, so the caller's loop can read again instead of ending the trial. */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
    try {
      const response = await this.deps.fetch(`${this.base}${path}`, {
        method, redirect: "error",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", "x-agentx-task-view": "2" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    } catch {
      return { status: 0, body: undefined };
    }
  }

  /** Gives work the way the web app does: `POST /v1/dev/tasks`. */
  async startTask(project: string, instructions: string): Promise<StartResult> {
    // One request id for every attempt: a start whose answer was lost is asked again as the SAME start, so it cannot make two tasks.
    const requestId = randomUUID();
    let answer = await this.call("POST", "/v1/dev/tasks", { requestId, project, instructions });
    for (let attempt = 1; attempt < START_ATTEMPTS && RETRYABLE_START(answer.status); attempt += 1) {
      await (this.deps.sleep ?? ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))))(1000 * attempt);
      answer = await this.call("POST", "/v1/dev/tasks", { requestId, project, instructions });
    }
    const taskId = ((answer.body as { task?: { taskId?: unknown } } | undefined)?.task?.taskId);
    if (answer.status >= 200 && answer.status < 300 && typeof taskId === "string") return { kind: "started", taskId };
    return { kind: REFUSED_STARTS.has(answer.status) ? "refused" : "error", httpStatus: answer.status };
  }

  readTask(taskId: string): Promise<Answer> { return this.call("GET", `/v1/dev/tasks/${encodeURIComponent(taskId)}`); }
  listTasks(): Promise<Answer> { return this.call("GET", "/v1/dev/tasks"); }
  decisions(): Promise<Answer> { return this.call("GET", "/v1/app/decisions"); }
  /**
   * The owner's "more instructions" move on a task that has ended a round: `POST /v1/dev/tasks/{id}/continue` (`packages/broker/src/core/task-flow/continue.ts`). The new words start another round on the same task, workspace and branch,
   * so the open pull request is the one that moves. The caller gives the request id, so an answer that was lost is asked again as the SAME follow-up and cannot start two rounds. A task that is still working answers TASK_BUSY (wait and ask again).
   */
  continueTask(taskId: string, instructions: string, requestId: string): Promise<Answer> {
    return this.call("POST", `/v1/dev/tasks/${encodeURIComponent(taskId)}/continue`, { requestId, instructions });
  }
  /** Presses a button the task view offers: the one action door, `POST /v1/dev/tasks/{id}/actions/{actionId}`, with a request id (so a press whose answer was lost is the same press). */
  pressAction(taskId: string, actionId: string, requestId: string): Promise<Answer> {
    return this.call("POST", `/v1/dev/tasks/${encodeURIComponent(taskId)}/actions/${encodeURIComponent(actionId)}`, { requestId });
  }
  cancelTask(taskId: string): Promise<Answer> { return this.call("POST", `/v1/dev/tasks/${encodeURIComponent(taskId)}/cancel`, { requestId: randomUUID() }); }

  private decisionPath(cardId: string, action: string): string {
    const [kind = "", ...subject] = cardId.split(":");
    return `/v1/app/decisions/${encodeURIComponent(kind)}/${encodeURIComponent(subject.join(":"))}/${action}`;
  }

  /** Marks the card's evidence opened (a card with friction refuses an approval until it is). */
  evidenceOpened(cardId: string, shownDigest: string): Promise<Answer> {
    return this.call("POST", this.decisionPath(cardId, "evidence-opened"), { requestId: randomUUID(), shownDigest });
  }

  approve(cardId: string, body: Record<string, unknown>): Promise<Answer> {
    return this.call("POST", this.decisionPath(cardId, "approve"), { requestId: randomUUID(), ...body });
  }

  /** The repositories the beta GitHub App can see for this company (the pre-flight of Appendix D.5 reads both lists). */
  async visibleRepositories(): Promise<Answer[]> {
    return [await this.call("GET", "/v1/dev/client/repositories"), await this.call("GET", "/v1/dev/client/repositories/available")];
  }
}

/** Every string in a JSON answer (names, full names, urls), lower-cased: what a pre-flight scans for the hidden repo. */
export function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value.toLowerCase());
  else if (Array.isArray(value)) for (const entry of value) stringsIn(entry, out);
  else if (typeof value === "object" && value !== null) for (const entry of Object.values(value)) stringsIn(entry, out);
  return out;
}

/**
 * The hidden repo's pre-flight (Appendix D.5): the run is refused unless BOTH lists of repositories were read AND neither names the hidden repo. A list that could not be read is a refusal, not a pass:
 * the check fails closed, so a bot that cannot read the lists cannot run the matrix against a hidden repo it has not proved out of reach. Returns the problem, or undefined when the repo is out of reach.
 */
export function hiddenRepoProblem(answers: readonly Answer[], hiddenRepo: string): string | undefined {
  if (answers.length === 0 || answers.some((answer) => answer.status < 200 || answer.status >= 300)) return "the beta GitHub App's repository lists could not be read, so the hidden repo cannot be proved out of its reach";
  const full = hiddenRepo.toLowerCase();
  const bare = full.split("/")[1]!;
  const hit = answers.flatMap((answer) => stringsIn(answer.body)).some((entry) => entry === full || entry === bare || entry.endsWith(`/${full}`) || entry.endsWith(`github.com/${full}`));
  return hit ? "the hidden repo appears in the beta GitHub App's repository list: it must live where the app is not installed" : undefined;
}
