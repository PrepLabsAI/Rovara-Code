// Why a task is Blocked or "Needs a person", as the task read says it (`GET /v1/dev/tasks/{taskId}`, member `blocked`). A client shows these words next to the Blocked pill, so a person never meets "Blocked" with no reason and no button.
// Tolerant like the rest of the task read: every member is optional, an unknown member passes through, and `actions` holds plain strings (a newer Code may name more).
import { z } from "zod";

/** The next moves `blocked.actions` names today: `step.retry` is "Retry this step", `plan.change` is "Change the plan", `secret.add` is "Add the project secret", `task.close` closes the task. */
export const BLOCKED_ACTION_IDS = ["step.retry", "plan.change", "secret.add", "task.close"] as const;

export const TaskBlockedWireSchema = z.object({
  /** One plain sentence that says why: the failed check's name, "Missing project secret NAME", or the stop's own words. */
  reason: z.string().min(1).max(400).optional(),
  /** The next action in words, for the person who owns the task ("Retry this step, or change the plan."). */
  next: z.string().min(1).max(300).optional(),
  actions: z.array(z.string().max(40)).max(8).optional(),
  /** The failed check: its plain name and the last lines of its output (secrets removed). */
  failedCheck: z.object({ name: z.string().max(200).optional(), output: z.string().max(2000).optional() }).passthrough().optional().catch(undefined),
  /** The names of project secrets the check or the setup said were missing. Never a value. */
  missingSecrets: z.array(z.string().max(80)).max(8).optional().catch(undefined),
}).passthrough();
export type TaskBlockedWire = z.infer<typeof TaskBlockedWireSchema>;
