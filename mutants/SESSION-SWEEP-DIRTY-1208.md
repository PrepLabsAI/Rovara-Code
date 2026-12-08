# SESSION-SWEEP-DIRTY-1208: the session sweep refreshes a changed session first and skips an unchanged one (2026-12-08)

Every mutant is one change to production code in packages/broker/src, applied singly, then `tsc -b packages/broker`, then tests/unit/session-sweep-stamp.test.ts + session-sweep-resume.test.ts + core-job-services.test.ts (all green on the real tree: 31 + 5 + 23). The source was restored after each run (clean tree). "failed" counts the tests that failed across those three files.

| Mutant | File and change | Result |
|---|---|---|
| M1 | sweep.ts: nothing is skipped (`verdict !== "changed"` never true) | killed (22: every case that expects a skip, the 300-session case, the idle-pass count, the new-session case) |
| M2 | sweep.ts: the age limit is dropped (an unchanged session is never due) | killed (5: the age-limit case, the poisoned-due case, the deployed-defaults cost case) |
| M3 | sweep.ts: a probe that throws marks its sessions fresh instead of changed | killed (2: failed probe falls back to a full refresh; the deployed-defaults case) |
| M4 | summary.ts: the stamp is kept although the after-refresh work failed | killed (1: a thread notice that could not be sent is tried again) |
| M5 | summary.ts: the stamp is kept although a refresh that lost its race both times wrote nothing | killed (1) |
| M6 | summary.ts: every caller of `refreshSessionSummary` keeps the stamp (the projector, a close) | killed (1: only the sweep's own refresh makes a session skippable) |
| M7 | sweep.ts: due sessions are refreshed inline in list order, not after the changed ones | killed (2: changed session at the end of a list of due ones is read first; the poisoned-due case) |
| M8 | sweep.ts: another company's list rows are probed | killed (1: a store that returns foreign rows is not asked about them) |
| M9 | sweep.ts (after merging #1990): the first changed and first due session of a pass are not moved back before their refresh (`refreshListed(..., false)`) | killed (2: the session too large for one pass wedges every later pass; the due one behind a changed one each pass) |
| M9b | sweep.ts (after merging #1990): only the first session of the pass is moved back, not the first due one | killed (1: the due one behind a changed one each pass) |
| M10 | app/facts.ts: the stamp leaves out the workflow revision | killed (1: each field the task flow moves moves the stamp) |
| M11 | app/facts.ts: the batch read trusts another company's task row | killed (1) |
| M12 | core-job-services.ts: the company session pass looks at 100 sessions again | killed (1: 350 stamped sessions, 300 skipped in one pass) |
| M13 | jobs.ts: the sweep runs every 5 minutes again | killed (1) |
| M14 | summary.ts: the stamp write drops `when.present()` but keeps `when.eq("orgId", ...)` | survived as EQUIVALENT: an equality on an attribute of a missing row is false, so the row is still not recreated |
| M14b | summary.ts: the stamp write has no condition (an ended session's row would be recreated) | killed (1: a session that ends in the refresh leaves the list for good) |
| M15 | sweep.ts: a page is probed with no room check (no `hasRoom`/deadline test before the probe) | survived at first (the probe is two operations and the changed-session check follows); killed (1) after adding "a pass with no room left for a probe makes none and goes on at the first session of the page" |
| M16 | app/facts.ts: the batch read of another company answers `undefined` instead of `absent` | killed (1) |
| M17 | summary.ts: the stamp the facts carry is dropped (never kept) | killed (22) |
| M18 | sweep.ts (after merging #1990, which replaced #1987's in-memory `resume` with `sweptAt` on the rows): the probe window does not move on each minute (offset always 0) | killed (1: 450 stamped sessions, cap 300, a changed one at each end of the list is refreshed within two passes) |
| M19 | sweep.ts: skipped sessions are not counted | killed (16) |
| M20 | create.ts: a new session's list row does not name its task | survived as EQUIVALENT: a row with no task is a full refresh, and that refresh writes the task (a legacy row is the same case, tested) |

## After merging #1990 (2026-12-08, reviewer)

#1990 moved the sweep's order into the store (`sweptAt` on each open-list row) and removed #1987's in-memory cursor; this branch's in-memory pieces (`SweepScan.resume`, `passedOver`) went with it. What replaced them: the changed and due sessions are taken in `sweptAt` order (never swept first); the first of each kind is moved back before its refresh, so one too large for a pass cannot wedge its kind; the rows with a stamp are probed from a window that moves on each minute (stateless), so more stamped sessions than the cap are all probed within ceil(N / cap) minutes. M9, M9b and M18 above were run on the merged tree.
