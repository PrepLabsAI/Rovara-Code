// Why a task is Blocked or "Needs a person", as the task read says it (`GET /v1/dev/tasks/{taskId}`, member `blocked`). A client shows these words next to the Blocked pill, so a person never meets "Blocked" with no reason and no button.
// Tolerant like the rest of the task read: every member is optional, an unknown member passes through, and `actions` holds plain strings (a newer Code may name more).
import { z } from "zod";

/**
 * The next moves `blocked.actions` names today: `step.retry` is "Retry this step", `plan.change` is "Change the plan", `secret.add` is "Add the project secret", `task.close` closes the task. A task held back by a review
 * (code 1.39) names `findings.accept` ("Accept these findings": `POST /v1/app/tasks/{taskId}/review-findings`: the task's owner or a co-owner on its People list, on the web page), `task.send_back` ("Send back with a note":
 * `POST /v1/dev/tasks/{taskId}/workflow/send-back`) and `task.close` ("Close the task": `POST /v1/dev/tasks/{taskId}/close`). Code 1.40 adds `keep_going` (answer the decision "Keep going?") and `check_again` (read the task again: Rovara could not
 * read a paused task's limit just now; a client re-reads `GET /v1/dev/tasks/{taskId}`, no write).
 */
export const BLOCKED_ACTION_IDS = ["step.retry", "plan.change", "secret.add", "task.close", "findings.accept", "task.send_back", "keep_going", "check_again"] as const;

/**
 * What kind of stop it is (Code API 1.40): `plan_format` (the plan could not be read), `checks_failed`, `check_disputed` (a check Rovara doubts; reserved), `review_block` (a review found problems), `paused_at_limit` (the task reached its limit: it is
 * paused, not failed), `step_failed`, `setup` (a missing project secret, or the project's setup) and `needs_reapproval` (the plan has to be approved again). A string, read tolerantly: a kind a newer Code adds still reads, and a client then shows `reason`.
 */
export const BLOCKED_KINDS = ["plan_format", "checks_failed", "check_disputed", "review_block", "paused_at_limit", "step_failed", "setup", "needs_reapproval"] as const;

export const TaskBlockedWireSchema = z.object({
  /** What kind of stop it is (`BLOCKED_KINDS`). Absent from a Code before 1.40. */
  kind: z.string().max(40).optional().catch(undefined),
  /** One plain sentence that says why: the failed check's name, "Missing project secret NAME", or the stop's own words. */
  reason: z.string().min(1).max(400).optional(),
  /** The next action in words, for the person who owns the task ("Retry this step, or change the plan."). */
  next: z.string().min(1).max(300).optional(),
  actions: z.array(z.string().max(40)).max(8).optional(),
  /** The id in `actions` to show as the main button, when one move is the usual one (`keep_going` for a task paused at its limit, `step.retry` for most others). */
  primary: z.string().max(40).optional().catch(undefined),
  /** The failed checks, each with the last lines of its output (secrets removed): the same fact as `failedCheck`, as a list a client can show whatever the kind. */
  detail: z.array(z.object({ label: z.string().max(200).optional(), output: z.string().max(2000).optional() }).passthrough()).max(8).optional().catch(undefined),
  /** A task paused at its limit: who answers "Keep going" (`task_owner`: nobody goes past the company's per-task maximum) and the decision card that carries the question. No dollar figure here: the card has them, for a person who may see money. */
  keepGoing: z.object({ answerer: z.string().max(40).optional(), cardId: z.string().max(200).optional() }).passthrough().optional().catch(undefined),
  /** The failed check: its plain name and the last lines of its output (secrets removed). */
  failedCheck: z.object({ name: z.string().max(200).optional(), output: z.string().max(2000).optional() }).passthrough().optional().catch(undefined),
  /**
   * A task held back by a review (code 1.39): the blocking findings, at most 5, each once (a finding that only restates one of the round before is not listed again): a short `title`, the review it came from (`code` or
   * `security`), `risk: true` when it is a risk (a security finding, or a HIGH one; the risks are listed first) and, when the reviewer said where, `file` and `line`. `reason` already lists them in words. Absent for every other block.
   */
  findings: z.array(z.object({ title: z.string().max(200).optional(), role: z.string().max(20).optional(), risk: z.literal(true).optional(), file: z.string().max(300).optional(), line: z.number().int().positive().optional() }).passthrough()).max(5).optional().catch(undefined),
  /** A review block: who can accept the findings, in a sentence (the task's owner or a co-owner on its People list; a security finding only on the task page in the web app). */
  acceptBy: z.string().max(300).optional().catch(undefined),
  /** A review block: how many blocking findings there are besides the ones listed. */
  moreFindings: z.number().int().min(1).max(100).optional().catch(undefined),
  /** The names of project secrets the check or the setup said were missing. Never a value. */
  missingSecrets: z.array(z.string().max(80)).max(8).optional().catch(undefined),
  /**
   * The typed stop of an unplanned failure: a `code` (a string, read tolerantly: a code a newer Code adds still reads), the plain `cause`, who can fix it (`fixer`: `requester`, `admin`, `owner`, `rovara` or `outside`) and the
   * `action` that changes the outcome (`id` and `label`; `allowed: false` with `whyNot` when it is someone else's move), and when there is one the `attempts` Rovara made, an `evidence` reference and, for a last-resort failure, an
   * `incidentRef` support can look up. A client shows the cause and the action; it never works the stop out itself. Absent for a planned gate.
   */
  stop: z.object({
    code: z.string().max(40).optional(), params: z.record(z.string(), z.unknown()).optional().catch(undefined), cause: z.string().max(300).optional(), fixer: z.string().max(20).optional(),
    action: z.object({ id: z.string().max(64).optional(), label: z.string().max(60).optional(), allowed: z.boolean().optional(), whyNot: z.string().max(200).optional() }).passthrough().optional().catch(undefined),
    evidence: z.string().max(2048).optional().catch(undefined), attempts: z.number().int().min(0).optional().catch(undefined), incidentRef: z.string().max(128).optional().catch(undefined),
  }).passthrough().optional().catch(undefined),
}).passthrough();
export type TaskBlockedWire = z.infer<typeof TaskBlockedWireSchema>;
