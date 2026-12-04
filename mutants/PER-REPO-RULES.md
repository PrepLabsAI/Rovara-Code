# PER-REPO-RULES mutants (branch m2/per-repo-project-rules-1203)

STATUS: RUN 2026-12-03. Each applied singly (packages/code-api and packages/contracts rebuilt with `tsc -b` after the change and after the revert, since they are consumed as built output), then the vitest files project-rules-app, project-rules-routes, hosted-how-we-work, hosted-how-we-work-root, core-host-dev-routes and capabilities-matrix, then reverted. 19 of 19 killed (three only after the first run showed a survivor: M3b needed an added deployedPlaybook test; M4c and M7b had not been rebuilt in the first run).

| # | Location | Mutation | Test that fails | Result |
|---|---|---|---|---|
| M1 | core-host/project-rules-routes.ts | serve the route when there is a playbook even without `projectRules` (hosted gate) | project-rules-routes "a laptop's service does not serve the route" | killed |
| M2 | core/playbook/service.ts | `appRules` always true (the laptop reads the item) | project-rules-app "a laptop reads the file exactly as before" | killed |
| M3 | core-host/standing-instructions.ts | hosted standing seam no longer sets `appRules` | hosted-how-we-work, hosted-how-we-work-root, project-rules-app | killed |
| M3b | core-host/deployed-decisions.ts | hosted view service no longer sets `appRules` | project-rules-app "the hosted wiring makes the rules the app's" (added after a first survivor) | killed |
| M4 | core-host/project-rules-routes.ts | drop the `project.rules.set` capability check on the PUT | project-rules-routes permission matrix, core-host-dev-routes | killed |
| M4b | core-host/project-rules-routes.ts | drop the web-app-only check on the PUT | project-rules-routes matrix ("through a tool"), core-host-dev-routes | killed |
| M4c | code-api/src/capabilities.ts | a working member (contributor) may set rules | capabilities-matrix, project-rules-routes, core-host-dev-routes | killed |
| M4d | core-host/project-rules-routes.ts | the read needs no project standing | project-rules-routes matrix (not found rows), core-host-dev-routes | killed |
| M5 | core/playbook/app-rules.ts rulesForRepos | return every rule (no scoping) | project-rules-app scoping tests | killed |
| M5b | rulesForRepos | drop the whole-project rules when the work is in a repository | project-rules-app, hosted-how-we-work | killed |
| M5c | rulesForRepos | invert the repository test | project-rules-app | killed |
| M5d | core/task-flow/dispatch.ts | do not pass the workspace's repositories to the standing seam | project-rules-app "the dispatch tells a workspace only the rules of the repositories it pinned" | killed |
| M5e | core/task-flow/check-policy.ts | keep a check that names another repository | project-rules-app "a task's optional checks follow the repositories" | killed |
| M5f | core/instructions/step-block.ts | the pinned copy ignores the repositories | project-rules-app block tests | killed |
| M6 | core/playbook/app-rules.ts saveProjectRules | drop the `expectedVersion` check | project-rules-routes "the revision fence" | killed |
| M6b | saveProjectRules | write without the version condition | project-rules-routes fence, project-rules-app, core-host-dev-routes | killed |
| M7 | saveProjectRules | accept a repository the project does not have | project-rules-app, project-rules-routes | killed |
| M7b | contracts/src/project-node.ts checkProjectDefinition | do not refuse an unknown optional-check repo | project-rules-app "a project whose optional check names a repository it does not have" | killed |
| M8 | ensureProjectRules | read the file even when the item exists (migrate more than once) | project-rules-app "never read the file again" | killed |
