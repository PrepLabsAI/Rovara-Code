# PER-REPO-RULES mutants (branch m2/per-repo-project-rules-1203)

STATUS: RUN 2026-12-03 on the layered design (the repository's file AND the rules kept in the app). Each applied singly (packages/code-api and packages/contracts rebuilt with `tsc -b --force` after the change and after the revert, since they are consumed as built output), then the vitest files project-rules-app, project-rules-routes, hosted-how-we-work, hosted-how-we-work-root, core-host-dev-routes and capabilities-matrix, then reverted. 25 of 25 killed. Two first-run results were thrown away and re-run: M4d to M11b ran against a stale build left by M4c, and M3b and M4c and M7b had survived once (an added deployedPlaybook test, and a rebuild, fixed them).

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M1 | core-host/project-rules-routes.ts | serve the route when there is a playbook even without `projectRules` (hosted gate) | project-rules-routes "a laptop's service does not serve the route" | killed |
| M2 | core/playbook/service.ts | `appRules` always true (a laptop is given app rules) | project-rules-app "a laptop reads the file exactly as before" | killed |
| M3 | core-host/standing-instructions.ts | hosted standing seam no longer sets `appRules` | project-rules-app dispatch test | killed |
| M3b | core-host/deployed-decisions.ts | hosted view service no longer sets `appRules` | project-rules-app "the hosted wiring keeps rules in the app" | killed |
| M4 | core-host/project-rules-routes.ts | drop the `project.rules.set` capability check on the PUT | project-rules-routes permission matrix, core-host-dev-routes | killed |
| M4b | core-host/project-rules-routes.ts | drop the web-app-only check on the PUT | project-rules-routes matrix ("through a tool"), core-host-dev-routes | killed |
| M4c | code-api/src/capabilities.ts | a working member (contributor) may set rules | capabilities-matrix, project-rules-routes, core-host-dev-routes | killed |
| M4d | core-host/project-rules-routes.ts | the read needs no project standing | project-rules-routes matrix (not found rows), core-host-dev-routes | killed |
| M5 | core/playbook/app-rules.ts rulesForRepos | return every rule (no scoping) | project-rules-app scoping tests | killed |
| M5b | rulesForRepos | drop the whole-project rules when the work is in a repository | project-rules-app | killed |
| M5c | rulesForRepos | invert the repository test | project-rules-app | killed |
| M5d | core/task-flow/dispatch.ts | do not pass the workspace's repositories to the standing seam | project-rules-app "the dispatch tells a workspace only the rules of the repositories it pinned" | killed |
| M5e | core/task-flow/check-policy.ts | keep a check that names another repository | project-rules-app "a task's optional checks follow the repositories" | killed |
| M5f | core/instructions/step-block.ts | the pinned copy ignores the repositories | project-rules-app block tests | killed |
| M6 | core/playbook/app-rules.ts saveProjectRules | drop the `expectedVersion` check | project-rules-routes "the revision fence" | killed |
| M6b | saveProjectRules | write without the version condition | project-rules-routes fence, project-rules-app, core-host-dev-routes | killed |
| M7 | saveProjectRules | accept a repository the project does not have | project-rules-app, project-rules-routes | killed |
| M7b | contracts/src/project-node.ts checkProjectDefinition | do not refuse an unknown optional-check repo | project-rules-app "a project whose optional check names a repository it does not have" | killed |
| M9 | core/playbook/service.ts layersFor | a step is not told the file's layers when the app keeps rules | project-rules-app "both sources reach the task" | killed |
| M9b | layersFor | a step is not told the app's rules | project-rules-app | killed |
| M9c | core/instructions/step-block.ts pinContent | the task does not pin the app's rules | project-rules-app "the task's pin keeps both" | killed |
| M9d | step-block.ts pinnedProjectLayers | a pinned task drops the file's layers when it has app rules | project-rules-app | killed |
| M9e | step-block.ts pinContent | the pin keeps no file when the app keeps rules | hosted-how-we-work, hosted-how-we-work-root, project-rules-app | killed |
| M10 | core/playbook/view.ts repoRow | the file's rows do not say they are from the repository | project-rules-app view tests | killed |
| M11 | view.ts overlapsOf | the overlap is never flagged | project-rules-app "where both sources give instructions in the same place" | killed |
| M11b | view.ts instructionRowsOf | the app's rules are not shown | project-rules-app view tests | killed |
