// Why a task is Blocked or "Needs a person", as the task read says it (`GET /v1/dev/tasks/{taskId}`, member `blocked`). A client shows these words next to the Blocked pill, so a person never meets "Blocked" with no reason and no button.
// Tolerant like the rest of the task read: every member is optional, an unknown member passes through, and `actions` holds plain strings (a newer Code may name more).
import { z } from "zod";

/**
 * The next moves `blocked.actions` names today: `step.retry` is "Retry this step", `plan.change` is "Change the plan", `secret.add` is "Add the project secret", `task.close` closes the task. A task held back by a review
 * (code 1.39) names `findings.accept` ("Accept these findings": `POST /v1/app/tasks/{taskId}/review-findings`: the task's owner or a co-owner on its People list, on the web page), `task.send_back` ("Send back with a note":
 * `POST /v1/dev/tasks/{taskId}/workflow/send-back`) and `task.close` ("Close the task": `POST /v1/dev/tasks/{taskId}/close`).
 */
export const BLOCKED_ACTION_IDS = ["step.retry", "plan.change", "secret.add", "task.close", "findings.accept", "task.send_back"] as const;

export const TaskBlockedWireSchema = z.object({
  /** One plain sentence that says why: the failed check's name, "Missing project secret NAME", or the stop's own words. */
  reason: z.string().min(1).max(400).optional(),
  /** The next action in words, for the person who owns the task ("Retry this step, or change the plan."). */
  next: z.string().min(1).max(300).optional(),
  actions: z.array(z.string().max(40)).max(8).optional(),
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
}).passthrough();
export type TaskBlockedWire = z.infer<typeof TaskBlockedWireSchema>;
