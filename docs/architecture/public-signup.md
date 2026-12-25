# GitHub workspace creation

This is an opt-in Code feature. A deployment with the default configuration accepts only the existing operator code path. Neither workspace creation nor GitHub App authorization on its own grants any model or machine budget.

## Deployment and pause

Before enabling, use compatible Cloud, broker, identity, gateway and worker builds. Confirm the registered install-level web client has full access, GitHub sign-in works, and the rollout has been authorized. Check existing company IDs for the reserved prefixes `org_plg1` and `org_inv1` followed by 16 lowercase letters or digits. Resolve any pre-existing collisions before deploying cohort enforcement.

1. The control plane parameter `RovaraPublicSignup` defaults to `off`. Set it to `on` only for an approved rollout. This sets `ROVARA_PUBLIC_SIGNUP=on` on DeveloperIdentity. Operator-code workspaces are unaffected: an operator's invite code always makes an ordinary, full-access company, whether public signup is on, off or paused, or its setting row has ever been written. Only public GitHub signup makes capped `org_plg1` companies.
2. The existing self-service setting must permit creation. The new public-only setting defaults closed. An authorized operator can open it with a direct DeveloperIdentity Lambda invocation using `{"kind":"company-public-signup-set","open":true}`. This event has no browser endpoint.
3. Pause new public workspaces immediately with `{"kind":"company-public-signup-set","open":false}`. Confirm an eligible fresh session has no signup action and that submitting a new request is refused. Closing the existing global self-service setting also stops operator-code creation. The setting row has no effect on operator-code creation.
4. Use separate funding and execution switches for spending. A creation pause leaves existing workspaces and recovery of committed requests available. Maintain cohort enforcement when rolling back. A build predating the cohort markers cannot safely serve these companies.

## Sign-in and replay

A direct GitHub sign-in with a verified primary email records a digest on the authorization grant and session. A cached profile address cannot upgrade an earlier session. A user with an old session must sign in again. The existing identity-link prompt takes priority and must be resolved before public creation. Outstanding requests to join a team, removed memberships, unlinked identities and conflicting membership prevent public signup.

An eligible web session sees `githubSignup: true` on its own access check. The access check performs no write. After name confirmation the web client submits `{"mode":"github","requestId":"<uuid>","name":"Example"}` to `POST /v1/dev/company`. The alternative invitation shape remains `{"name":"Example","inviteCode":"<code>"}`. A blank or invalid code is never a request for public signup. Both modes share the existing five attempts per person per clock hour.

Retry an uncertain result with the original UUID and name. A different name for that UUID conflicts. Refresh the session to adopt the committed company and check current access. There is no need to create a replacement workspace. A successful commit includes the company, owner membership and mirror, the company audit outbox, the sign-in audit row and a permanent per-person creation claim. The claim records policy version 1 and the initial pending funding state. It contains no raw email or GitHub user ID.

Only the original owner can connect the GitHub App for capped workspaces. Public signups also require a direct verified GitHub session and a matching numeric App user ID. A workspace made with an operator code is an ordinary company and connects GitHub like any other; the capped-workspace rules do not apply to it. Existing `org_inv1` workspaces keep the capped rules: their original owner using Slack or OIDC can bind an installation with their own model credentials (BYOK), and that path receives no hosted credit. An organization installation can belong to a different account. Suspended installations are refused. Code rechecks the active binding before returning a connected result. Funding must independently verify eligibility and remain off if the result is uncertain.
