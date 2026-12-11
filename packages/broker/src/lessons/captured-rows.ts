// What a finished task's lessons can learn from the people's own words that the Team record already holds, read by the rows' deterministic source ids (the record core's
// source index), never by a scan:
//   - a "remember this" note: the `rovara.remembered` row `task:<task>:note:<note id>` (the words of the comment's author);
//   - a human reviewer's comment or review on one of the task's pull requests: the code-host tap's `github.review_comment` / `github.review` row
//     `<repository>#pr<number>:<review_comment|discussion|review><id>` (the code host's capture writes them; there is no second hook beside it).
// A row that is missing, belongs to another workspace, project or task, is hidden (an erased person's rows are deleted and tombstoned; a comment deleted at its source is tombstoned), has no text
// (retention A), or was written by anyone but a person who was a company member when they wrote it (a bot, an outsider) gives nothing. The caller reads the person's standing and erasure NOW:
// what is written down here is only who the row names and the words. Internal reads: the audience of the lesson is the subject's and the span's, set by the caller.
import type { PullRequestSurface } from "./capture-types.js";


export type { PullRequestSurface };


