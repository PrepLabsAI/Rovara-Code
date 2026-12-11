// F3 cut 1 (plan 6.4): a digest of the Code API's CONTRACT SURFACE keeps the version number honest. The surface is: the rows that carry a schema or `webAppOnly`, the code list (names, statuses, order)
// and CODE_API_MIN_CLIENT. Rows with only `requires` ride along unversioned (a client does not compile against them), so a new route anywhere else in Code forces nothing and two route changes
// do not fight over a literal. When the surface changes, bump CODE_API_VERSION (packages/code-api/src/version.ts) and ADD a line to DIGESTS for the new version; never edit a line already there.
// This is a Code-internal guard, not a cross-repo drift detector.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentXErrorCodeSchema, CODE_API_MIN_CLIENT, CODE_API_VERSION, ROUTES, errorStatus, type Route } from "@preplabsai/rovara-code-api";

const DIGESTS: Readonly<Record<string, string>> = {
  "1.2": "49913e532fa3c49d0bbe01199b1756de4bfc19265f68a41036c6a18d987e5ad3",
  // 1.3 (R1 + L1 6.2b): the code LINEAR_TEAM_TAKEN, appended (409). The three intake rows that moved from /v1/dev to /v1/app carry no schema and no webAppOnly, so they are not in the digest.
  "1.3": "93e0ed04e8c4a8c2a878027c951ad5c786ea724531b4ebedf9444f45022fc889",
  // 1.4 (F2-B): the row `tasks.read` (GET /v1/dev/tasks/{taskId}) now names itself and carries a tolerant response schema naming `standing` (where the task stands for the person reading it). Code first: older clients ignore the member.
  "1.4": "23d876ecf8aabc9571137f1c00408a6934f4c112f04c3ceb71c861ef843c2bc6",
  // 1.5 (RD-2.0): the task page's reads. The six that were served unlisted (events, plan, people, diff, comments, the proof index) name themselves and carry tolerant response schemas; four new rows (spec, checks, changes, timeline) with schemas and the
  // not-served refusal; the code ROUTE_NOT_SERVED (404), appended; the read rule adds the code TASK_PART_NOT_SHOWN (403), appended, and lists it on the spec, checks and changes rows (digest recomputed: 1.5 is unreleased). Code first: an older client never calls the new rows and ignores a schema it does not read.
  "1.5": "57877feaca923f6f862507a78c1439528eaf78145ef38f0dd3387cf2af4e1fb6",
  // 1.6 (M1 STATUS): the row `tasks.list` (GET /v1/dev/tasks) names itself and carries a tolerant response schema naming each row's `standing` and `statusView` (where the task stands for the reader, and the person-free status line), on `?detail=1` and `?involved=1`.
  // Code first: an older client ignores the members; a client that reads them falls back where a Code without them is live.
  "1.6": "6bf73bb59d5bcb77e7b4ccaf80bd116f7022b0b82789a42a9ea8409aea151fa0",
  // 1.7 (ENVREC): the rows `environment.read` and `environment.save` (a repository's saved Environment: GET the project's repositories, PUT one repository's lines and checks), and the code ENVIRONMENT_UNREADABLE (409), appended; the save row lists ENVIRONMENT_UNREADABLE and PROJECT_NOT_FOUND among its refusals and takes where the session looked for tests as fixed words (the save time is Code's word). Code first: an older client never calls the rows.
  "1.7": "06b2d84cdba503188b5422ca679136bb62d8fb9c9a0e308868e4fb405804b3a3",
  // 1.8 (STOP-SHOW): the row `tasks.read` also names `task.workflow.stop` and each `task.operations[].stopLimit` (the limit a spending stop stopped the task at), both optional and read tolerantly. Code first: an older client ignores them.
  "1.8": "4f34e6f9fde7d6e96e3a7f2e92ebecdab982cf0971acdb75a4db0902487e434b",
  // 1.9 (SCAN): the row `environment.scan` (GET /v1/dev/projects/{project}/environment/scan?repo=: one repository's free scan of its own files and CI as Environment lines with sources, versions, browser downloads and private package source names). Code first: an older client never calls the row.
  "1.9": "9afc866142d19be49a728da76d455298990bc880a9e507c59ba4fc20984ab4f5",
  // 1.10 (SESSION-1): the rows `environment.session.start`, `.read`, `.stop` and `.journal` (the Get ready session: start with {requestId, repos?}, ONE read of a run with its to-dos, per-repository draft and readiness, stop, and the commands it ran), all under /v1/dev/projects/{project}/environment/session; additive.
  "1.10": "7c0d277452d77c08d9b04ea8567aaa786680ecabb553c95b015f7308c4377d89",
  // 1.11 (COMPANY-MOVE part A): the eight rows for the company's own limits, rules, AI choice and lessons switch (`company.limits.read/save`, `company.rules.read/save`, `company.ai_source.read/save`, `company.learning_switch.read/save`; the four saves are `webAppOnly`). No new refusal code.
  "1.11": "00a4dec7c7256479861c4f85bbb7212189f836c247a41c2973a740ee2489cca3",
  // 1.12 (SESSION-2, then WRONG-CHECK readers in the same batch: the task reads and the proof index carry the self-check revisions and per-check criteria, all optional and tolerant; one bump for the whole batch, its line recomputed before release): `environment.session.start` takes `continueOf` and `note` and answers `carried`; the run's read adds `continue`, `cost.earlierAiCents` and, per repository, `baseRevision`, `change` and `carriedFrom`; `startedFrom` gains `draft`. All additive and read tolerantly; an older Code refuses the new request members (the request is strict), so a client never starts a full run it calls Continue.
  "1.12": "9699735c9979c149b70fa7733744b6c7c1af22795a4466158092c7a912ae90f5",
  // 1.13 (NETWORK-B; SAVE, SECRETS and the removal come after PACKAGE-KEY-WIRING as 1.15, 1.16 and 1.17): the rows `addresses.read`, `addresses.add` and `addresses.remove` (a project's allowed addresses: GET the list, POST an exact host or a `*.` pattern with the revision read, POST .../remove; entries and answers carry `pattern` and `international` flags), all under /v1/dev/projects/{project}/addresses. No new refusal code. Code first: an older client never calls the rows.
  "1.13": "57ff0064bb631dbf25af8ee4ca65acf9b9f19850f1fd3f5945e6742929e07abb",
  // 1.14 (PACKAGE-KEY-WIRING round 2, on top of NETWORK-B): `environment.session.start` takes `only` (with `continueOf` and `repos`: Try again runs ONLY the named repositories); the new row `environment.session.skip` (POST {repo, skipped}: the person's "Skip for now" for a repository that waits for a package token, kept); the run's read adds, per repository, `pending` (what it waits for, with `skipped` and Code's words) and declares the ask's `scopes` and `detail` (`missing`, `refused`, `unused`) and the summary's `needsToken`; the Environment read adds `pending` per repository. All additive and read tolerantly; an older Code refuses `only` (the request is strict), so a client never starts a full run it calls Try again.
  "1.14": "e7ab32d30a55fdeb25eb241a49db4ffd491a388642bfe0d0600fda06fa105f1c",
  // 1.15 (SAVE; renumbered from 1.13 to follow NETWORK-B 1.13 and PACKAGE-KEY-WIRING 1.14, shipped in the same batch as 1.16, so no digest line of its own): the rows `environment.revisions`, `environment.restore`, `environment.builds.read` and `environment.builds.start`; `environment.save` takes an optional `draft {taskId}`, an optional `expectedRevision` (derived from the draft) and optional `checks` / `noAutomatedTests` (left out = unchanged), and a check may carry `timeoutSeconds`; the Environment read adds `revision`, `readiness` and `summary`; a revision adds `restoredFrom`, `proved` and `pending`; a check adds `baseline`; a session repo adds `saved` and `review`; the Environment read adds, per repository, `review` (what the AI changed that nobody saved: added / changed / removed items in fixed words, at most 10 and a count of the rest); one bump for the whole slice, its line recomputed before release. All additive and read tolerantly. Code first.
  // 1.16 (SECRETS, one bump after SAVE's 1.15): the rows `secrets.read`, `secrets.save` and `secrets.delete` (a project's secrets: names and status, never a value), the optional install-line member `secrets` (the names a person-written line may be given), the capability row `project.secrets.write` and the audit actions `project_secret.*`, appended. Code first: an older client never calls the rows.
  "1.16": "ee1b9967814febf9bb74b010c3d6ea97fce37a705586c062749f28b5e7f504e3",
  // 1.17 (SETUP-AGENT-REMOVAL; 1.12 is on prod and 1.13 to 1.16 (SAVE, SECRETS, NETWORK-B, PACKAGE-KEY-WIRING) are in the earlier batches): the old setup agent's rows leave and one is added, none of which carries a schema or `webAppOnly`, so the digest is 1.16's, copied. Kept (the address list, NETWORK-B Allow is live on prod): `GET .../setup-agent/journal` and `POST .../setup-agent/host-decide`. Removed (plain `full` rows): `GET/POST .../setup-agent`, `.../setup-agent/stop`, `/confirm`, `/discard`, `/decide`, `/updates`, `/updates/prepare`, `/updates/dismiss`, `/limits` (GET and PUT), `/eval`, `/eval-approve`, `/eval-wrapper`, `/eval-decide`, `/eval-health`, `GET/POST .../setup-check`, `POST .../setup-check/stop` (all under /v1/app/projects/{project}/), and `PUT /v1/dev/client/projects/{project}/setup-status/eval-none`. Added: `POST /v1/app/projects/{project}/ci-eval-check/approve` (plain `full` row; `approve:false` is a preview any full-access client may read, `approve:true` is refused unless the caller is the web app's own client). 15 audit actions leave the closed list (`browser_testing.check/choices/discard/pause/refresh/resume`, `eval.health_requested`, `eval.spend_decision_requested`, `project.setup_eval_none_changed`, `setup.limits_changed`, `setup_check.requested`, `setup_run.confirm_requested/discard_requested/update_dismissed/update_requested`). `CODE_API_MIN_CLIENT` stays 1.2; Cloud stops calling the removed rows first (README "Skew").
  "1.17": "ee1b9967814febf9bb74b010c3d6ea97fce37a705586c062749f28b5e7f504e3",
  // 1.18 (SHARED-SLACK): the code SLACK_CHANNEL_SHARED_CONFIRM (409), appended: a shared Slack channel is linked only with a company owner or admin's `confirmShared: true`. No row carries a schema or `webAppOnly` for it, so only the code list changes. Code first: an older client shows its generic refusal.
  "1.18": "436bdedcb3603932d72edd52b7ab72c4d2ea8553e8e2e19aa3ad7a1f9acf1eb1",
  // 1.19 (SHARED-SLACK follow-up): one audit action joins the closed list, `slack.channel_paused` (a linked Slack channel that becomes shared is paused until an owner or admin confirms it again). It carries no schema or `webAppOnly`, so the digest is 1.18's, copied.
  "1.19": "436bdedcb3603932d72edd52b7ab72c4d2ea8553e8e2e19aa3ad7a1f9acf1eb1",
  // 1.20 (SLACK-NAME; after the SHARED-SLACK follow-up's 1.19): the rows `slack.channels.list` (the picker: about 50 channels, `nextCursor` for More channels) and `slack.channel.read` (a project's linked channel(s), each with an optional `name` and the pause fields `paused`, `pausedReason`, `pausedAt`) now name themselves and carry tolerant response schemas. Code first: an older client ignores the `name`; a client that reads it falls back to `#<id>` where a Code without it is live.
  "1.20": "5760fd3b24b1e2ebf26f41cab6c5c2d8487d1447cb307fac1dd3fe90c9df82ca",
  // 1.21 (QUEUE; the next free number on mainline when this was built: the change that follows it renumbers if it lands first): a new task status state, `queued` ("Queued: starts when one of your tasks finishes (2nd in line)"), the task read's optional members `queue`, `queuedStart` and `queueStopped`, the start answer's `queued`, `position` and `aheadOf`, and three audit actions (`task.queued`, `task.queue_cancelled`, `task.queue_stopped`). Every addition is optional and read tolerantly (the status reader keeps a state it does not know), so no row's schema moved and the digest is the one of 1.20. Code first: an older client reads an unknown state as "Status unavailable".
  "1.21": "5760fd3b24b1e2ebf26f41cab6c5c2d8487d1447cb307fac1dd3fe90c9df82ca",
  // 1.22 (PER-REPO-RULES; after the QUEUE change took 1.21): the rows `project.rules.read` and `project.rules.save` (GET and PUT /v1/app/projects/{project}/rules: a project's own rules, kept in the app: each rule `{ id, text, stage?, repo? }`, `repo` one of the project's repositories; the save is `webAppOnly` and carries `requestId` and `expectedVersion`). The capability row `project.rules.set` and two audit actions (`project.rules_set`, `project.rules_migrated`) join their closed lists, and the project's optional workflow checks and the How we work view's rules and check lines gain an optional `repo`: none of those is in the digest. Code first: an older client never calls the rows and ignores `repo`.
  "1.22": "3ed385f2242a682a03929e9c42628274b18fb56c6665436208827c909048daa0",
  // 1.23 (LIFECYCLE-NOT-ON-ENGINE; after PER-REPO-RULES' 1.22): the code PROJECT_NOT_ON_ENGINE (503), appended: an archive the company's engine would not honour is refused with it instead of the generic RUNTIME_UNAVAILABLE, so a client says "not set up yet" by the code and never by Code's sentence. No row carries a schema or `webAppOnly` for it, so only the code list changes. Code first: an older client shows its generic refusal.
  "1.23": "0d1f7f5da9eb57b4806839edac4b324447c699f7a346ae104982c35cba057f5f",
  // 1.24 (PROOF-TRUTH, G1204-100/109): the proof index (`tasks.evidence.list`, GET /v1/dev/tasks/{taskId}/evidence) also names the optional `requirements` ({ total, proven, results: [{ id, result, basis? }] }), the requirement counts of the pull request description's own table, so the task page shows that count and never counts again with a looser rule. Optional and read tolerantly. Code first: an older client ignores it; a client that reads it says nothing more where a Code without it is live.
  "1.24": "929bcd243b0a669aa451bd0c7e858a7ff1b544bd6dc2273fa244194ef5b52b36",
  // 1.25 (TASK-PEOPLE-READ, G1204-128): the People read (`tasks.people`, GET /v1/dev/tasks/{taskId}/people) also names the optional `view.changesAvailable`: false while people changes are switched off for the deployment (the list is then read-only, and a task with no stored list answers its starter as the one owner, derived and never stored), absent when they are on. Optional and read tolerantly. Code first: an older client ignores it; a client that reads it can say "people changes are off" where a Code without it is live.
  "1.25": "afe6ab3e002f7e37644085409369c4f64bb85a448fb6914a56df8b10dd1134ee",
  // 1.26 (DESIGN-DOC, G1204-186): the plan document the plan read (`tasks.plan`) and the spec read (`tasks.spec`) serve also names the optional `design` member of a design document: { approach, changes: [{ area, change, why }], interfaces?, alternatives?, risks?: [{ risk, mitigation }], covers: [{ requirementId, how }] }, all optional and read tolerantly. Code first: an older client ignores it, and a design written before the member has none.
  "1.26": "f7221616992b553bc7d0f943b2bec76c9a61ac0c7641d060006b49f185a9c0c6",
  // 1.27 (DOC-COMMENTS; renumbered from 1.26, which DESIGN-DOC took first), owner decision 2 of 2026-12-04): comments on the requirements, design and plan on hosted. The rows `tasks.comments.create` (POST /v1/dev/tasks/{taskId}/comments: `requestId`, `document`, `text` up to 2,000 characters, optional `anchor`, `replyTo` and `version`) and `tasks.comments.resolve` (POST .../comments/{commentId}/resolve: optional `resolved`) now name themselves and carry schemas; the comments read (`tasks.comments`) and the two writes answer the optional members `version`, `kind` (`review`: sent to Rovara with Request changes; `note`: written after approval or on an earlier version, never sent) and `handled` ({ outcome: changed | not_changed | not_answered, reason, version }: how Rovara handled it in the version it wrote next), and the read takes the optional `?document=` and `?version=`. All optional and read tolerantly. Code first: an older client ignores the members; Cloud forwards the writes once it has them.
  "1.27": "f35ca9cc07b595877aaef5b5b4ab34fc56ed8859cef1e3d7796c64769bb46131",
  // 1.28 (INBOX-HIDE; renumbered from 1.26, which DESIGN-DOC took first, and 1.27, which DOC-COMMENTS took): two app routes, `POST /v1/app/inbox/hide` ({ requestId, ids, mode: "dismiss" | "snooze", until? } -> { hidden: [{ id, mode, until?, stillBlocking? }] }) and `POST /v1/app/inbox/unhide` ({ requestId, ids } -> { restored }), and `GET /v1/app/inbox?view=hidden`; each inbox item may also carry the optional `hidden` ({ mode, until?, since }) and `stillBlocking`. The package's schemas are unchanged, so the digest is the same as 1.27's; the route table digest (code-api-table.test.ts) pins the two new rows. Code first: an older client ignores the new fields.
  "1.28": "f35ca9cc07b595877aaef5b5b4ab34fc56ed8859cef1e3d7796c64769bb46131",
  // 1.29 (VIEWER-FLAGS; 1.28 is INBOX-HIDE's): the task read (`tasks.read`) also names `canRetryFeedback` and `canAnswerQuestions`, whether the person reading may retry the task's PR feedback (Retry fix, Retry review) and answer its questions, each computed by the function its own route judges with (`feedbackOwner`, `answerStandingOf`) served only where the deployment serves the action, and `false` where the task is closed, has no PR-feedback round, waits for no answers, or the caller is a script token. Both optional and read tolerantly. Code first: an older client ignores them, and the website then follows Code instead of guessing a role.
  "1.29": "d9e8f417e617355e947c3996bd0a573b3df73075d417ab581434670d077a2148",
  // 1.31 (MODEL-NAMES): every model Code returns to the website also carries `displayName` (the provider's own name, else a prettified id; the id stays the key): each entry of the step models page's `offered` list (`GET /v1/app/agent-models`), each choice in its `state.models` and each step's `effective`, and the company AI reads (`GET /v1/dev/company/engine-model` and `/learning-model` name every id they return in `displayNames`). All optional and read tolerantly; none of those rows carries a schema or `webAppOnly`, so the digest is 1.29's. Code first: an older client ignores the member.
  "1.31": "d9e8f417e617355e947c3996bd0a573b3df73075d417ab581434670d077a2148",
  // 1.32 (CONNECTION-GAPS; renumbered from 1.30, which was never released, and 1.31 is the next version's): the three connected-app status reads name themselves and carry tolerant response schemas: `company.github.read` (GET /v1/dev/company/github), `company.slack.read` (GET /v1/dev/company/slack) and `company.linear.read` (GET /v1/dev/company/linear). Each may carry the optional `reapprove` (one plain sentence), `missing` (the permissions it lacks, as a person reads them) and `reapproveUrl`, whenever the connected app lacks a permission Rovara needs; GitHub always gives `reapproveUrl` with `reapprove` (the installation's own GitHub settings page), at the top and on each installation. GitHub's installation ids and operator records, and the permission fields, are given only to a company owner or admin (G1205-203). All optional and read tolerantly. Code first: an older client ignores them.
  "1.32": "556392359ad20025641693fd9d9036f347f9ffba739422df252b25ee609d26a7",
  // 1.34 (G1205 BLOCKED-WHY; 1.33 is another open change's): the task read carries a tolerant `blocked` member (reason, next action, actions, the failed check's name and last output lines with secrets removed, missing project secret names); the session summary may carry `answered` (a task Rovara answered without a code change; `succeeded` is kept for older readers); a plan-check point may carry `details` (the technical sentence behind plain words); the requirements count may be absent until check results exist.
  "1.34": "7d966b8aa8f22c181f9cdeebfbd3dcf8b5c7ab22f1af362ceb21019964cfa8df",
  // 1.35 (SLACK-LINK; renumbered from 1.33, which was never released, and 1.34 is BLOCKED-WHY's, which merged first): eight web-app-only rows. Slack account linking: `GET /v1/dev/me/slack-links` (each link has an opaque `linkId`), `GET /v1/dev/me/slack-links/pending/{token}` and `POST .../pending/{token}/confirm` (a refusal is an answer `{ error }` with one of expired_or_used, wrong_company, no_company, linked_to_other, already_yours, already_have_other, workspace_removed, not_set_up), `DELETE /v1/dev/me/slack-links/{teamId}/{linkId}`, and the company's `GET /v1/dev/company/slack/people` and `DELETE /v1/dev/company/slack/people/{personId}` (owner and admin). The People confirmation in the app: `GET` and `POST /v1/dev/me/people-confirm/{token}` (`<taskId>.<requestId>`). Two audit actions join the closed list: `company.slack_linked` and `company.slack_unlinked`. Code first: the website calls the rows once it has them.
  "1.35": "3d8f3be3fd486b73e432ce67a92906692e37ab937a3c67b76c099fdfa3f489f6",
  // 1.36 (NEVER-REFUSE-TASK; owner 2026-12-06): a task is never refused for want of a saved setup, and a check that could not run or already failed on the unchanged code no longer stops it. The checks read's row may carry `reason` ("couldn't run: pnpm isn't installed", "couldn't run: needs secret NAME", "already failing before this change"); the row states `unverified` and `known_failing` now also come from checks that did not stop the task. Tolerant and additive: an older client ignores `reason`.
  "1.36": "8eaa30a7f0f9ffb6e09ef3bf7460e4149eb6ef8f4829bd9775bd01590e259582",
  // 1.37 (NO-SETUP-2; owner 2026-12-06): the proof index's requirement results may carry `reason` (why a requirement that is not fully tested is not: "its checks only read files; nothing ran the code", "a linked check or scenario did not run", "no check or scenario names it"), so a page never says "no check covered it" beside a check that passed. Tolerant and additive: an older client ignores `reason`. The web app shows it once it has it.
  "1.37": "fa27e2da8f80466833bbfe98808fa06ddb007ff05dd412c7785036db32c995e9",
  // 1.38 (MERGE-APPROVERS, G1205-242): the merge read (`GET /v1/app/tasks/{taskId}/merge`) also names the optional `approvers` ([{ name, role }]: who can approve when the merge waits for another approver). The row carries no schema or `webAppOnly`, so the digest is 1.37's. Code first: an older client ignores it.
  "1.38": "fa27e2da8f80466833bbfe98808fa06ddb007ff05dd412c7785036db32c995e9",
  // 1.39 (REVIEW-BLOCK-FINDINGS, G1206): a task held back by a code or security review names the blocking findings in the task read's `blocked` member: optional `findings` ([{ title, role, file?, line? }], at most 5) and `moreFindings`, with the new `blocked.actions` ids `findings.accept` and `task.send_back` beside `task.close`. Additive and tolerant: an older client ignores them. The digest moves because `blocked` is part of the task read's response schema; the findings carry `risk` and the member names `acceptBy` (who can accept them).
  "1.39": "edbcb98049bcd58d45434fe7dba42639d5027a032dd14004b95158ccb0927c49",
  // 1.40 (C-STOP, G1206-281/284/269): the task read's `blocked` member is the one stop record: optional `kind` (plan_format, checks_failed, check_disputed, review_block, paused_at_limit, step_failed, setup, needs_reapproval), `primary` (the action to offer first), `detail` ([{ label, output }]) and `keepGoing` ({ answerer, cardId }); the action id `keep_going` joins the closed list; the decision card for a task paused at its limit carries the optional `keepGoing` ({ limitUsd?, moreUsd, answerer, companyMaxUsd? }). All optional and read tolerantly. Code first.
  "1.40": "8a98c83a3188c2f3311152f9e6c0fbfd4906799e54a393c925eca3fc416b29c5",
  // 1.41 (JOIN-REQUESTS, auth redesign 1209 item 23): eight web-app-only rows, no schema. A person with no company: `GET /v1/dev/join/found` (the companies their own Slack sign-in lets them ask), `POST /v1/dev/join` ({ companyId }: asks, or joins where the company turned auto-join on, always as a plain member), `GET /v1/dev/join/requests` and `DELETE /v1/dev/join/requests/{companyId}`. A company owner or admin: `GET /v1/dev/company/join`, `PUT /v1/dev/company/join/policy`, `POST /v1/dev/company/join/requests/{personId}/approve` and `.../decline`. Code first: an older client never calls them.
  "1.41": "7718673cd159273ed9d6f9b4dc9145b15124e2193d58f9dc369eea1ee167d5a3",
  // 1.42 (AUTH-P1-FLOW, auth redesign 1209 items 17 and 20): no route row changes (the digest is 1.41's). `POST /v1/dev/access` gains three optional answer fields for the person's own token (`signInMethod`, `signInEmail`,
  // `slackTeamName`: the identity strip), and the invite refusal's redirect to the client gains `signed_in_email` on `invite_error=mismatch`. The token endpoint's refresh grant moves a session with no company into the company its person made or joined.
  "1.42": "7718673cd159273ed9d6f9b4dc9145b15124e2193d58f9dc369eea1ee167d5a3",
  // 1.43 (TE-H1 BROWSER-EVIDENCE): the rows `project.browserEvidence.read`, `.save` and `.delete` (GET, PUT and DELETE /v1/app/projects/{project}/browser-evidence: a project's browser-evidence recipe, kept in the app; company owner or admin only; the save and the delete are the web app's own client only (`webAppOnly`, as `project.rules.save`); the save is fenced by `expectedVersion`), and the audit actions `project.browser_evidence_set` and `project.browser_evidence_cleared`. Code first: nothing existing changes; a client that does not know the rows never calls them. The task read's existing optional `evidence` member now also carries the `browser[]` rows of the TE-H1 pictures on the hosted read (no schema change).
  "1.43": "64256b8a52b4cb19888892fa50238d32c7ea022bcbc0bfcf63a7d15faee30f26",
  // 1.44 (ONE-PLAN 1210 M3): the row `tasks.view` (GET /v1/dev/tasks/{taskId}/view), and `view` on the task read and on every task list row; `href` on an action, `questions` on a wait, `canMessage` and `firstStepStarted` on the view.
  "1.44": "44c1eb7e72dcb9bb6e70d451b1804ef10282d054fcb112e5768b70776ad639d4",
  // 1.45 (ONE-PLAN STOPS): the task read's `blocked` member names `stop` (the typed stop of an unplanned failure: code, params, cause, fixer, action, attempts, evidence, incidentRef), optional and read tolerantly. Code first: an older client ignores it.
  "1.45": "27ed581bcb765460eacf39cc49d06da7cc9049b2ea3b75cd28a6d1f020bbe674",
  // 1.46 (ONE-PLAN 1210 ACTION-DOOR; 1.45 is taken by the project profile change in flight, so the next free number): the row `tasks.action` (POST /v1/dev/tasks/{taskId}/actions/{actionId}: `{ requestId, version?, confirmed?, confirmDigest?, values? }` -> `{ view }`, `{ confirm, confirmDigest }` or `{}`; a stale `version`, or a yes to a confirm that is no longer the one shown, is 409 `TASK_ACTION_STALE` with the current `version` or the new `confirm`), and two general error reasons (`unknown_action`, `link_action`). Code first: Cloud posts a press here and until now got 501.
  "1.46": "bb5d2f3113ba3b87b290e46d8431ffe19ca32bd744ec8b4e54b44b12b68b9a9f",
  // 1.47 (ONE-PLAN 1210 plan card; 1.45 STOPS and 1.46 ACTION-DOOR came first): `card` on the task view, only while the task waits on the approval of its requirements, design or plan (what was asked, what Rovara will do, each requirement with its proof sentence, the rows, the next step, and where this reader stands on it).
  "1.47": "PLACEHOLDER",
};

const schemaOf = (schema: z.ZodType | undefined) => (schema === undefined ? null : z.toJSONSchema(schema));

/** The contract surface of a table, a code list and a minimum client, as one string. */
function contractSurface(routes: readonly Route[], codes: readonly string[], status: (code: string) => number, minClient: string): string {
  const rows = routes
    .filter((route) => route.request !== undefined || route.response !== undefined || route.webAppOnly === true)
    .map((route) => ({ id: route.id ?? `${route.method} ${route.path}`, method: route.method, path: route.path, requires: route.requires, webAppOnly: route.webAppOnly === true, request: schemaOf(route.request), response: schemaOf(route.response), errors: route.errors ?? [] }));
  return JSON.stringify({ rows, codes: codes.map((code) => [code, status(code)]), minClient });
}

const digestOf = (surface: string) => createHash("sha256").update(surface).digest("hex");
const surfaceNow = () => contractSurface(ROUTES, AgentXErrorCodeSchema.options, (code) => errorStatus(code as never), CODE_API_MIN_CLIENT);

describe("the Code API version", () => {
  it("is major.minor, and the oldest client served is not newer than it", () => {
    expect(CODE_API_VERSION).toMatch(/^\d+\.\d+$/u);
    expect(CODE_API_MIN_CLIENT).toMatch(/^\d+\.\d+$/u);
    const [major, minor] = CODE_API_VERSION.split(".").map(Number) as [number, number];
    const [minMajor, minMinor] = CODE_API_MIN_CLIENT.split(".").map(Number) as [number, number];
    expect(minMajor).toBe(major);
    expect(minMinor).toBeLessThanOrEqual(minor);
  });

  it("has the digest recorded for this version: changing the contract surface needs a version bump and a new line", () => {
    expect(DIGESTS[CODE_API_VERSION], `no digest recorded for CODE_API_VERSION ${CODE_API_VERSION}; the surface now digests to ${digestOf(surfaceNow())}`).toBeDefined();
    expect(digestOf(surfaceNow())).toBe(DIGESTS[CODE_API_VERSION]);
  });
});

describe("what the digest covers", () => {
  const codes = ["A_CODE", "B_CODE"];
  const status = () => 409;
  const base: Route[] = [{ method: "GET", path: "/v1/dev/a", requires: "full" }];
  const before = digestOf(contractSurface(base, codes, status, "1.2"));

  it("ignores a row that carries only method, path and scope", () => {
    expect(digestOf(contractSurface([...base, { method: "POST", path: "/v1/dev/b", requires: "tasks:act" }], codes, status, "1.2"))).toBe(before);
  });

  it("changes with a row that carries webAppOnly or a schema, a code, a status, the order of the codes or the minimum client", () => {
    const changed = [
      contractSurface([...base, { method: "POST", path: "/v1/dev/b", requires: "full", webAppOnly: true }], codes, status, "1.2"),
      contractSurface([...base, { method: "POST", path: "/v1/dev/b", requires: "full", response: z.object({ ok: z.boolean() }) }], codes, status, "1.2"),
      contractSurface([...base, { method: "POST", path: "/v1/dev/b", requires: "full", response: z.object({ ok: z.string() }) }], codes, status, "1.2"),
      contractSurface(base, [...codes, "C_CODE"], status, "1.2"),
      contractSurface(base, [...codes].reverse(), status, "1.2"),
      contractSurface(base, codes, (code) => (code === "A_CODE" ? 403 : 409), "1.2"),
      contractSurface(base, codes, status, "1.3"),
    ].map(digestOf);
    expect(new Set([before, ...changed]).size).toBe(changed.length + 1);
  });
});
