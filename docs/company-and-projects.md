# Companies and projects

This guide describes company and project actions available through the Rovara Code API and CLI.

Every install has its own company. People who sign in with the install's own Slack workspace or company login join it on their first sign-in. Bring in anyone else with an invite (see [Invite a teammate](#invite-a-teammate)).
<!-- Source: packages/broker/src/developer/install-company.ts; PrepLabsAI/Rovara-Code#1612; PrepLabsAI/Rovara-Code#1614. -->

## Sign in with GitHub

If your Rovara administrator enables GitHub sign-in with `agentx signin enable github`, choose GitHub on the company sign-in page. To join a company with GitHub, use an invite sent to your GitHub account's primary verified email. Signing in with GitHub does not connect a GitHub organization or select repositories; see the GitHub connection steps below.

You can connect a second way to sign in to the same account, so that either one signs you in as the same person, in the same company, with the same role. From the command line:

```
rovara signins                 # the ways you sign in now
rovara signins link github     # or slack: your browser opens the provider's page, then comes back to this computer
```

The first way you signed in can't be removed. A sign-in that is already someone else's, or that your company's own sign-in doesn't allow, can't be connected; Rovara gives one answer for every such case. Your company sign-in can't be added as a second way; only Slack and GitHub can.
<!-- Source: packages/cli/src/signin/commands.ts; packages/broker/src/developer/providers.ts; packages/broker/src/aws/developer-routes.ts; PrepLabsAI/Rovara-Code#831; PrepLabsAI/Rovara-Code#834; PrepLabsAI/Rovara-Code#846. -->

## Create or join a company

If [public workspace creation](architecture/public-signup.md) is enabled, sign in directly with GitHub using a verified primary email. Resolve any pending identity link or team request first. You can belong to one company. Confirm the workspace name in the web app to create your own.

A Rovara administrator can create a single-use company invite code with `agentx admin company-invite create`. Sign in, then use the code with `POST /v1/dev/company` to create a company. After the company is created, refresh your session or sign in again to enter it.
<!-- Source: packages/cli/src/main.ts; packages/broker/src/developer/company-invites.ts; packages/broker/src/aws/developer-routes.ts; PrepLabsAI/Rovara-Code#823. -->

## Invite a teammate

A company owner or admin can invite a teammate by email. The teammate joins as a member. An invite works once, and only for the email it was sent to.

You don't need an invite for people who sign in with the install's own Slack workspace or company login: they join the install's company by themselves. Use an invite for anyone else, for example a contractor who signs in with GitHub.

1. Invite them. The invite lasts a week unless you choose another length, from 1 to 720 hours:

   ```
   rovara company invite dev@example.com
   rovara company invite dev@example.com --expires-in-hours 48
   ```

   Rovara prints a command with the company's ID and the invite. It is shown only once, so copy it then. Send it to your teammate:

   ```
   npx @preplabsai/rovara-code@latest login https://rovara.example.com --company org_... --invite rvlink_...
   ```

2. Your teammate runs the command on their own computer and signs in with the invited email. They can sign in with:

   - **GitHub**, when the invited email is the primary verified email on their GitHub account;
   - **the company login**, when it gives a verified email;
   - **Slack**, only from the install's own Slack workspace. A Slack sign-in from another workspace carries no email Rovara trusts, so it can't redeem an invite.

   Once they've joined, `rovara login <url>` on its own signs them in to the company.

3. See your invites. Rovara keeps only a hash of each invited email, so the list shows that hash; `--email` finds one email's invites:

   ```
   rovara company invites
   rovara company invites --email dev@example.com
   ```

4. Withdraw an invite, so its command no longer works:

   ```
   rovara company invites withdraw dev@example.com
   ```

5. Send someone a new link for a pending invite (the old link stops working, and the invite gets a new expiry):

   ```
   rovara company invites resend dev@example.com [--expires-in-hours 48]
   ```

If the invite doesn't work, your teammate sees one of these:

| Message | What it means |
|---|---|
| `This invite is for another email` | They signed in with an account whose email isn't the invited one. Sign in again with the invited email. |
| `This sign-in has no verified email` | The account they signed in with gives Rovara no verified email, for example Slack from another workspace. Sign in with GitHub or the company login. |
| `this invite did not work: it may have expired, been used already or been withdrawn` | Rovara gives one answer for all three. Ask for a new invite. |

Through the API, `POST /v1/dev/company/preapprovals` makes an invite, `GET /v1/dev/company/preapprovals` lists them, and `DELETE /v1/dev/company/preapprovals/{emailHash}` withdraws one. The `emailHash` is the SHA-256 of the email, trimmed and lower-cased. `POST …/{emailHash}/resend` gives a pending invite a new link and a new expiry; the old link stops working. The Rovara web app and the Rovara CLI's own sign-in can resend; another sign-in client can't. An invite can't make someone an admin.
<!-- Source: packages/cli/src/company/invites.ts; packages/cli/src/developer/login.ts; packages/broker/src/aws/developer-routes.ts; packages/broker/src/aws/company-preapproval-list.ts; packages/broker/src/developer/company-membership.ts; packages/broker/src/developer/providers.ts; PrepLabsAI/Rovara-Code#829; PrepLabsAI/Rovara-Code#1647. -->

## Connect GitHub and create projects

A company owner or admin can normally connect GitHub through the API. For a workspace in the capped beta, the original owner must connect it through the web app. If you created the workspace through GitHub signup, sign in and authorize the App with that same GitHub account. For a GitHub User installation, the person claiming the connection must use the same GitHub account. For a GitHub Organization installation, the person must be an active organization admin.
<!-- Source: packages/broker/src/github-connect-routes.ts; PrepLabsAI/Rovara-Code#830; PrepLabsAI/Rovara-Code#832. -->

Project creation is available to a company owner or admin once GitHub is connected. A Rovara administrator (the person who runs your Rovara installation) can create projects too. A project can include several repositories, or you can create one project per repository. Above 8 selected repositories, Rovara preselects separate projects. You can select at most 32 repositories at a time. Company-created project names are unique within that company.
<!-- Source: packages/broker/src/aws/developer-routes.ts; packages/broker/src/repo-choice.ts; PrepLabsAI/Rovara-Code#837; PrepLabsAI/Rovara-Code#847; PrepLabsAI/Rovara-Code#849. -->

## Add Rovara to Slack and link a channel

A company owner or admin adds Rovara to a Slack workspace through the company Slack API. Then an owner, admin, or admin of a project can link that project to a channel in the connected workspace. If Rovara is not in a private channel, invite it there and check the link again. Linking a different channel replaces the project's current channel; unlinking affects new work, while already-running threads continue.
<!-- Source: packages/broker/src/aws/slack-company-install.ts; packages/broker/src/aws/slack-channel-link.ts; PrepLabsAI/Rovara-Code#865; PrepLabsAI/Rovara-Code#866. -->

## Roles and membership

- **Owner:** can make or change owners, manage members, connect GitHub, create projects, change the company AI model and disconnect GitHub when no project still uses it.
- **Admin:** can manage members, connect GitHub, create projects, and change the company AI model. An admin cannot change an owner's role.
- **Member:** can read the company AI model and use projects they have access to.
- **Project admin:** can administer the project they were granted access to, including archiving and restoring it.

Only an owner can make or change an owner's role. Nobody can change their own role, and at least one company owner must remain. Changing a role or removing a member requires a fresh confirmation. A regular project user can preview archive or restore but cannot apply the change.

An owner or admin can do all of this from the command line, on the Rovara website, or both:

```
rovara company members [--all]                       # name, email, role, how they sign in, when they joined (--all adds removed people)
rovara company role maya@example.com admin           # member, admin or owner; shows the change and asks first
rovara company remove max@example.com [--to maya@example.com]   # shows what they lose and who takes over, then asks
```

Name a member by email, by their exact name, or by the person id `company members --json` shows. `--yes` skips the question. When you remove someone, what they own (agents, chains, projects and open tasks) goes to you, or to the member you name with `--to`. These are company roles: the install administrator who signs in with `login --admin` is a separate role and does not need to be a company member.
<!-- Source: packages/broker/src/company-member-routes.ts; PrepLabsAI/Rovara-Code#830; PrepLabsAI/Rovara-Code#832; PrepLabsAI/Rovara-Code#835; PrepLabsAI/Rovara-Code#839. -->

## Archive and restore

Use the project lifecycle API to preview an archive or restore before confirming it. Archiving stops new work and stops a running task at its next round. It deletes nothing. Restore makes the project available for new work again. A company owner or admin, or that project's admin, can apply either action. Archiving is not available yet for a company whose tasks have not moved to Rovara's new task engine.
<!-- Source: packages/broker/src/project-lifecycle-routes.ts; PrepLabsAI/Rovara-Code#839. -->

## Company AI model and spending limits

Any company member can read the company's AI model. An owner or admin can choose a model from the offered list. If the company does not choose one, Rovara uses the default for the installation. If a chosen model is no longer offered, the step runs on the default model instead, and the model screen says the saved model is no longer available. An owner or admin can choose another.
<!-- Source: packages/broker/src/company-engine-model-routes.ts; PrepLabsAI/Rovara-Code#835. -->

Each step of a task (understand, plan, plan check, build, code review, security review, pull request) can also run on its own model. A step with no model of its own follows the company's model. Understand and plan share one setting, and so do code review and security review: changing one changes both.

From the command line:

```
rovara company model                                 # the company's model, where it comes from, and the models offered now
rovara company model set claude-sonnet-5-5           # owner or admin; shows the change and asks first
rovara company model set --default                   # back to the installation's default
rovara company models                                # each step's model, why, and its price
rovara company models set code_review claude-opus-5-5 [--thinking high] [--fallback <model-id>]
rovara company models clear code_review              # the step follows the company's model again
```

A model must be on the list offered to your company now. `--yes` skips the question. If someone else changed the step models after the command read them, nothing changes: run it again.
<!-- Source: packages/cli/src/company/engine-model.ts; packages/cli/src/company/step-models.ts; packages/broker/src/core-host/agent-model-routes.ts; PrepLabsAI/Rovara-Code#1692; PrepLabsAI/Rovara-Code#1696. -->

An owner or admin can also choose the Claude model the company's lessons learn with, from the Claude models offered to the company. If the company does not choose one, Rovara uses the installation's learning model, Claude Haiku 5.5 by default. Lessons never learn with the company's task model. They learn on the company's own Anthropic account, within its limits.
<!-- Source: packages/broker/src/aws/company-learning-model-routes.ts; DEC 254zzz63. -->

Rovara stores a per-task limit on a project when a project admin saves one, but tasks do not use that setting yet. If your company has set a per-task cap, a project limit cannot be higher than it. The Code API does not provide a company monthly spending limit.
<!-- Source: packages/broker/src/aws/project-settings.ts; packages/broker/src/core/cost/limits.ts; PrepLabsAI/Rovara-Code#835. -->
