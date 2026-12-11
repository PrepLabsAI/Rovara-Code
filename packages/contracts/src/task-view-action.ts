// ONE-PLAN 1210 (PLAN.md Appendix A.1): the action and the person reference every task view, stop, wait, proof gap and capability gap carries. Display contracts: read TOLERANTLY (P4),
// unknown fields ignored. Pure zod, browser-safe.
import { z } from "zod";
import { maybe, shortText } from "./tolerant-read.js";

/**
 * The id a press sends back through the one action door (`POST /tasks/{id}/actions/{actionId}`). The known task actions are `TASK_ACTION_IDS` (task-actions.ts); stops and gaps add their own
 * (add a secret, reconnect GitHub, ask an admin, keep going, ...), so a reader takes any well-formed id and never refuses one it does not know.
 */
export const TaskViewActionIdSchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/u);
export type TaskViewActionId = z.infer<typeof TaskViewActionIdSchema>;

/** One button: what it is, its label, whether THIS reader may press it (and why not), and the confirm sentence when the press needs one. */
export type TaskViewAction = { id: TaskViewActionId; label: string; allowed: boolean; whyNot?: string | undefined; confirm?: string | undefined; /** A link action opens this address instead of sending a press (reconnect GitHub, open the pull request). */ href?: string | undefined };
export const TaskViewActionSchema: z.ZodType<TaskViewAction, unknown> = z.looseObject({
  id: TaskViewActionIdSchema,
  label: shortText(60),
  allowed: z.boolean(),
  whyNot: maybe(shortText(200)),
  confirm: maybe(shortText(300)),
  href: maybe(z.string().max(2048)),
});

/** A person as a view names them: a stable id and the name to show. */
export type PersonRef = { id: string; name: string };
export const PersonRefSchema: z.ZodType<PersonRef, unknown> = z.looseObject({ id: z.string().min(1).max(256), name: shortText(120) });
