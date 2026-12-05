// Hosted doc comments (#1886): who may make a comment stored before kinds were stored (no `kind`) a review. Such a comment is read from its author's access NOW, never trusted as a review: the owner or a
// People member who may comment (role owner or commenter on the task's stored People list, or the task's creator where the task has no list), and not erased from the company. Anyone else (a stored-share
// reader, a Slack channel-share member, a removed, viewer-only, denied or erased person) makes it a note. A People list that does not read names nobody. Read only when a comment has no kind.
import { OrgIdSchema, commentKindOf, orgScoped, type TaskComment } from "@agentx/contracts";

/** One consistent row read, from whichever store the caller has. */
export type CommentRowRead = (key: { pk: string; sk: string }) => Promise<Record<string, unknown> | undefined>;

/** The task fields the reading needs: its id, its creator and its company. */
export interface CommentKindTask { taskId: string; developerId?: unknown; companyId?: unknown }

const nobody = (): boolean => false;
/** A People entry's person id (`task-person-rows.ts` checks the same shape; only the id and the role are read here). */
const PERSON_ID = /^[a-f0-9]{64}$/u;

/** The developer ids that may make a kindless comment a review, of the authors of `comments` that have no kind. */
export async function legacyReviewers(read: CommentRowRead, task: CommentKindTask, comments: readonly TaskComment[]): Promise<(developerId: string) => boolean> {
  const authors = new Set(comments.flatMap((comment) => (comment.kind === undefined && comment.author.kind === "person" ? [comment.author.developerId] : [])));
  if (authors.size === 0) return nobody;
  const candidates = (await mayCommentNow(read, task)).filter((developerId) => authors.has(developerId));
  const reviewers = new Set<string>();
  for (const developerId of candidates) if (!(await erased(read, task.companyId, developerId))) reviewers.add(developerId);
  return (developerId) => reviewers.has(developerId);
}

/** Each comment's kind as `commentKindOf` reads it, with the kindless ones read from their authors' access now. */
export async function commentKindsOf(read: CommentRowRead, task: CommentKindTask, comments: readonly TaskComment[]): Promise<(comment: TaskComment) => "review" | "note"> {
  const mayReview = await legacyReviewers(read, task, comments);
  return (comment) => commentKindOf(comment, mayReview);
}

/** The owner and commenters on the stored People list; the creator alone when the task has none; nobody when the list does not read. */
async function mayCommentNow(read: CommentRowRead, task: CommentKindTask): Promise<string[]> {
  const people = await read({ pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" });
  if (people === undefined) return typeof task.developerId === "string" ? [task.developerId] : [];
  if (!Array.isArray(people["people"])) return [];
  return people["people"].flatMap((value: unknown) => {
    const entry = typeof value === "object" && value !== null ? value as { developerId?: unknown; role?: unknown } : {};
    return typeof entry.developerId === "string" && PERSON_ID.test(entry.developerId) && (entry.role === "owner" || entry.role === "commenter") ? [entry.developerId] : [];
  });
}

/** The person id an erase receipt can name (`core/people/erase.ts`, `isErasablePersonId`; not imported, so this module stays out of the erase walk's imports). */
const ERASABLE_PERSON = /^[A-Za-z0-9_.-]{1,100}$/u;

/** Whether the company erased this person: the erase receipt `personErasedKey` writes (a test pins the two keys equal). A company or person id that cannot name a receipt has none. */
async function erased(read: CommentRowRead, companyId: unknown, personId: string): Promise<boolean> {
  const company = OrgIdSchema.safeParse(companyId);
  if (!company.success || !ERASABLE_PERSON.test(personId)) return false;
  return (await read({ pk: orgScoped(company.data, `PERSON_ERASED#${personId}`), sk: "META" })) !== undefined;
}
