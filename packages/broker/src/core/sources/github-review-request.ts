// ONE-PLAN 1210 (PLAN.md 5.6, 7.9 and Appendix C.7, lane sources): a review comment on Rovara's pull request is a REQUEST on the task, the same as a message typed in the web app, and Rovara answers it in the thread.
//
// What reaches here is a VERIFIED delivery that already mapped to one core task (`aws/github-core-webhooks.ts`: the signature, the installation, the link row, the pinned repository). The delivery names the comment; who wrote it is
// judged HERE, from live reads, never from the delivery's say-so about permission:
//   - a bot or an app, and Rovara's own comments, are never a request;
//   - the commenter must have write access to the repository (the host's own word, `permissionOf`): a person without it is shown to the task's owner by the existing feedback card and is NOT acted on, and gets no reply
//     (Copilot's rule, market 2.2: nothing a stranger writes on a public pull request is answered by the agent);
//   - the commenter must be linked to a Rovara member of this company (`personOf`, the identity port's `resolveExternalAccount` by the host's stable account id); an unlinked person is told once, in a fixed sentence, how to link;
//   - the request is the task's message through the ONE path every channel uses (`postTaskMessage`, channel `github`): the task's owner by the company's owner rule only, saved once per comment id, read by the next step.
//     A teammate who is not the owner is told so in fixed words, and nothing is saved.
//   - the reply is Rovara's own fixed text (at most 200 characters, no mention, no control characters, no comment text), posted in the comment's thread only for an inline review comment (a review summary has no thread).
// The comment's words are information for the next step, never an instruction that decides an approval, a gate or a budget (the message path's own rule). A failure here never fails the delivery's wake: the sweep still reads the
// pull request and the existing feedback round still collects the comment, so a request that could not be saved is not lost, only not answered.
import { agentXError, isRovareReplyComment, type ExternalAccountRef, type Principal } from "@agentx/contracts";
import { developerIdOf } from "../sessions/create.js";
import type { TaskCaller, TaskFlowDeps } from "../task-flow/deps.js";
import { readTask } from "../task-flow/reads.js";
import { messageStandingOf, postTaskMessage, TASK_MESSAGE_WORDS } from "../../core-host/app/task-message.js";

/** What a verified delivery tells about the comment. The author's permission, link and the task's standing are read live below. */
export interface ReviewCommentEvent {
  taskId: string;
  /** `owner/name` and the repository's address, as the delivery named them (the mapping already checked them against the task's pinned repository). */
  repositoryUrl: string;
  number: number;
  /** An inline review comment (has a thread, can be replied to) or a review's own summary text. */
  kind: "review_comment" | "review";
  commentId: string;
  body: string;
  author: { login: string; id: string; type: string };
  path?: string | undefined;
  line?: number | undefined;
}

export type ReviewRequestOutcome = "requested" | "repeated" | "not_a_person" | "no_write_access" | "not_linked" | "not_yours" | "refused" | "empty";

export interface ReviewRequestDeps {
  flow: TaskFlowDeps;
  /** The author's permission on the repository, from the host (`admin`, `write`, `maintain`, `triage`, `read`): undefined when it cannot be read. Never the delivery's own claim. */
  permissionOf(repositoryUrl: string, login: string): Promise<string | undefined>;
  /** The Rovara member a host account is, read live (the identity port's `resolveExternalAccount`). */
  personOf(account: ExternalAccountRef): Promise<Principal | undefined>;
  /** The task's page, when the install has an https address for it. */
  taskUrl?: ((taskId: string) => string | undefined) | undefined;
}

export interface ReviewRequestResult {
  outcome: ReviewRequestOutcome;
  /** The fixed sentence to post in the comment's thread, or undefined (nothing to say, or the comment has no thread). */
  reply?: string | undefined;
}

const WRITERS: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);
/** What a person is told in the thread, fixed words: no comment text, no names, at most 200 characters. */
export const REVIEW_REQUEST_WORDS = {
  workingOn: "Got your comment. I'll work it into this task's next step.",
  notLinked: "I don't know you in Rovara yet, so I haven't acted on this. Link your GitHub account in Rovara, then comment again.",
  notYours: "Only the person this task runs for can ask me for changes. Ask them to comment, or message me in Rovara.",
} as const;

const withLink = (words: string, url: string | undefined): string => {
  const text = url === undefined ? words : `${words} ${url}`;
  return text.length <= 200 ? text : words;
};

const requestText = (event: ReviewCommentEvent): string => {
  const where = event.path === undefined ? "" : ` on ${event.path}${event.line === undefined ? "" : `:${String(event.line)}`}`;
  return `GitHub review comment${where}: ${event.body.trim()}`;
};

/** Whether this commenter may be acted on, in the order the checks cost: not a person, Rovara's own, no write access. */
async function mayAsk(deps: ReviewRequestDeps, event: ReviewCommentEvent): Promise<"yes" | "not_a_person" | "no_write_access"> {
  if (event.author.type !== "User" || isRovareReplyComment(event.body)) return "not_a_person";
  const permission = await deps.permissionOf(event.repositoryUrl, event.author.login);
  return permission !== undefined && WRITERS.has(permission) ? "yes" : "no_write_access";
}

/**
 * One review comment of a Rovara pull request, as a request on its task. Throws only what the stores throw (the caller logs it and goes on: the wake already happened). Nothing returned or logged carries the comment's text.
 */
export async function deliverReviewRequest(deps: ReviewRequestDeps, event: ReviewCommentEvent): Promise<ReviewRequestResult> {
  const may = await mayAsk(deps, event);
  if (may !== "yes") return { outcome: may };
  if (event.body.trim() === "") return { outcome: "empty" };
  const person = await deps.personOf({ provider: "github", tenant: "", accountId: event.author.id });
  if (person === undefined || person.companyId !== deps.flow.companyId) return { outcome: "not_linked", reply: REVIEW_REQUEST_WORDS.notLinked };
  const caller: TaskCaller = { principal: person };
  const task = await readTask(deps.flow, event.taskId);
  const standing = await messageStandingOf(deps.flow, caller, task);
  if (standing?.authority !== "owner") return { outcome: "not_yours", reply: REVIEW_REQUEST_WORDS.notYours };
  const posted = await postTaskMessage(deps.flow, {
    taskId: event.taskId, channel: "github", key: `${event.kind}:${event.commentId}`, replyRef: `${String(event.number)}:${event.commentId}`,
    person: { developerId: developerIdOf(person), name: person.displayName.trim().slice(0, 200) || "Rovara member" }, text: requestText(event), fence: standing.fence,
  });
  if (posted.outcome === "not_allowed") return { outcome: "not_yours", reply: REVIEW_REQUEST_WORDS.notYours };
  if (posted.outcome === "refused") return { outcome: "refused", reply: posted.words.length <= 200 ? posted.words : TASK_MESSAGE_WORDS.notSaved };
  return posted.repeated ? { outcome: "repeated" } : { outcome: "requested", reply: withLink(REVIEW_REQUEST_WORDS.workingOn, deps.taskUrl?.(event.taskId)) };
}

/** A malformed comment id is a bug in the caller, never a request. */
export const reviewCommentIdOf = (raw: unknown): string => {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  throw agentXError("CONFIG_INVALID", "the review comment id is invalid");
};
